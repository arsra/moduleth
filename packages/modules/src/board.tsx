import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import {
  shortAddress,
  type AppContext,
  type EIP1193Provider,
  type ModuleDefinition,
} from "@moduleth/core";
import {
  decodeAddressResult,
  decodeBoardsResult,
  decodeGetPostsResult,
  decodePostCountResult,
  encodeAppOwner,
  encodeBoards,
  encodeCreatePost,
  encodeGetPosts,
  encodePostCount,
  sortBoardPosts,
  type BoardConfig,
  type BoardPostingPolicy,
  type BoardPostItem,
} from "./board-abi.ts";
import type { RpcService, RpcStatus } from "./types.ts";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const MAX_POST_BYTES = 4096;

function formatPostTimestamp(unixSeconds: number): string {
  if (!unixSeconds) return "";
  try {
    return new Date(unixSeconds * 1000).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function resolveWalletProvider(
  ctx: Pick<AppContext<unknown>, "identity">
): EIP1193Provider | null {
  if (ctx.identity.activeProvider) return ctx.identity.activeProvider;
  const discovered = ctx.identity.discoverWallets();
  return discovered[0]?.provider || null;
}

async function ensureWalletChain(
  provider: EIP1193Provider,
  targetChainId: number
): Promise<void> {
  const curHex = (await provider.request({ method: "eth_chainId" })) as string;
  if (Number.parseInt(curHex, 16) === targetChainId) return;
  await provider.request({
    method: "wallet_switchEthereumChain",
    params: [{ chainId: `0x${targetChainId.toString(16)}` }],
  });
}

function BoardView({
  ctx,
  rpc,
}: {
  ctx: AppContext<BoardConfig>;
  rpc: RpcService;
}) {
  const extensionAddress = ctx.module.extension;
  const pageSize = Math.min(
    100,
    Math.max(5, Number(ctx.config.pageSize) || 25)
  );

  const [posts, setPosts] = useState<BoardPostItem[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [policy, setPolicy] = useState<BoardPostingPolicy>(
    ctx.config.postingPolicy === "anyone" ? "anyone" : "owner-only"
  );
  const [boardInstalled, setBoardInstalled] = useState(true);
  const [appOwner, setAppOwner] = useState<string>(ctx.boot.owner);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [rpcStatus, setRpcStatus] = useState<RpcStatus>(() => rpc.getStatus());

  const [draft, setDraft] = useState("");
  const [pinPost, setPinPost] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [txError, setTxError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [, bumpIdentity] = useState(0);

  async function refreshBoard() {
    if (!extensionAddress || extensionAddress.toLowerCase() === ZERO_ADDRESS) {
      setLoadErr("Board module has no BoardExtension contract address configured.");
      setLoading(false);
      return;
    }

    setLoading(true);
    setLoadErr(null);
    try {
      const [boardsHex, countHex, ownerHex] = await Promise.all([
        rpc.ethCall({
          to: extensionAddress,
          data: encodeBoards(ctx.boot.appAddress),
        }),
        rpc.ethCall({
          to: extensionAddress,
          data: encodePostCount(ctx.boot.appAddress),
        }),
        rpc
          .ethCall({
            to: ctx.boot.appAddress,
            data: encodeAppOwner(),
          })
          .catch(() => ""),
      ]);

      const boardInfo = decodeBoardsResult(boardsHex);
      const count = decodePostCountResult(countHex);
      setBoardInstalled(boardInfo.installed);
      setPolicy(boardInfo.policy);
      setTotalCount(count);
      if (ownerHex) {
        setAppOwner(decodeAddressResult(ownerHex));
      }

      if (count === 0) {
        setPosts([]);
      } else {
        const latestOffset = Math.max(0, count - pageSize);
        const latestHex = await rpc.ethCall({
          to: extensionAddress,
          data: encodeGetPosts(
            ctx.boot.appAddress,
            latestOffset,
            count - latestOffset
          ),
        });
        let fetched = decodeGetPostsResult(latestHex);

        // Also fetch earliest batch if offset skipped pinned genesis announcements
        if (latestOffset > 0) {
          const headLimit = Math.min(latestOffset, 10);
          const headHex = await rpc.ethCall({
            to: extensionAddress,
            data: encodeGetPosts(ctx.boot.appAddress, 0, headLimit),
          });
          const headPinned = decodeGetPostsResult(headHex).filter(
            (p) => p.pinned
          );
          const seen = new Set(fetched.map((p) => p.id));
          for (const hp of headPinned) {
            if (!seen.has(hp.id)) fetched.push(hp);
          }
        }

        setPosts(sortBoardPosts(fetched));
      }
    } catch (err) {
      setLoadErr((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refreshBoard();
    const unsubRpc = rpc.onStatusChange(setRpcStatus);
    const unsubId = ctx.identity.onChange(() => bumpIdentity((n) => n + 1));
    return () => {
      unsubRpc();
      unsubId();
    };
  }, [rpc, ctx.identity, extensionAddress]);

  const linkedWallet = ctx.identity.delegation?.wallet || null;
  const ownerLower = appOwner.toLowerCase();
  const isZeroOwner = ownerLower === ZERO_ADDRESS;
  const isConnectedOwner =
    Boolean(linkedWallet) &&
    !isZeroOwner &&
    linkedWallet!.toLowerCase() === ownerLower;
  const canPostWithLinkedWallet =
    boardInstalled &&
    Boolean(linkedWallet) &&
    (policy === "anyone" || isConnectedOwner);

  async function handleLinkWallet() {
    setTxError(null);
    try {
      await ctx.identity.linkWallet();
    } catch (err) {
      setTxError((err as Error).message);
    }
  }

  async function handleSubmitPost() {
    const trimmed = draft.trim();
    if (!trimmed || submitting) return;
    const byteLen = new TextEncoder().encode(trimmed).byteLength;
    if (byteLen > MAX_POST_BYTES) {
      setTxError(`Post exceeds ${MAX_POST_BYTES} UTF-8 bytes (${byteLen}B).`);
      return;
    }

    const provider = resolveWalletProvider(ctx);
    if (!provider) {
      setTxError("No EIP-1193 wallet extension detected to sign transaction.");
      return;
    }

    setSubmitting(true);
    setTxError(null);
    setTxHash(null);

    try {
      let sender = linkedWallet;
      if (!sender) {
        const accounts = (await provider.request({
          method: "eth_requestAccounts",
        })) as string[];
        sender = accounts?.[0] || null;
      }
      if (!sender) {
        throw new Error("No wallet account authorized.");
      }

      if (policy === "owner-only" && sender.toLowerCase() !== ownerLower) {
        throw new Error(
          `Only app owner ${shortAddress(appOwner)} can post on this board.`
        );
      }

      await ensureWalletChain(provider, ctx.boot.chainId);
      const calldata = encodeCreatePost(
        ctx.boot.appAddress,
        trimmed,
        isConnectedOwner && pinPost
      );

      const hash = (await provider.request({
        method: "eth_sendTransaction",
        params: [{ from: sender, to: extensionAddress, data: calldata }],
      })) as string;
      setTxHash(hash);

      // Poll transaction receipt via official/rpc (with wallet fallback)
      for (let i = 0; i < 60; i++) {
        const receipt = (await rpc
          .request("eth_getTransactionReceipt", [hash])
          .catch(() =>
            provider
              .request({ method: "eth_getTransactionReceipt", params: [hash] })
              .catch(() => null)
          )) as { status?: string } | null;
        if (receipt && receipt.status) {
          if (receipt.status === "0x0" || receipt.status === "0x00") {
            throw new Error(`Post transaction reverted (${hash.slice(0, 10)}…)`);
          }
          break;
        }
        await new Promise((r) => setTimeout(r, 700));
      }

      setDraft("");
      setPinPost(false);
      await refreshBoard();
    } catch (err) {
      setTxError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        maxWidth: "880px",
        margin: "0 auto",
      }}
    >
      {/* Top On-Chain Board Status Bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.6rem",
          padding: "0.65rem 1rem",
          borderBottom: "1px solid var(--border)",
          background: "rgba(255,255,255,0.015)",
          flexWrap: "wrap",
          fontSize: "0.78rem",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "0.5rem",
            flexWrap: "wrap",
          }}
        >
          <span class={`mth-pill ${policy === "anyone" ? "ok" : "warn"}`}>
            {policy === "anyone" ? "Open Board · Anyone" : "Owner-Only Board"}
          </span>
          <span style={{ color: "var(--muted)" }}>
            {totalCount} permanent on-chain{" "}
            {totalCount === 1 ? "post" : "posts"} · Extension{" "}
            <code>{shortAddress(extensionAddress)}</code>
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "0.45rem" }}>
          {rpcStatus.activeEndpoint && (
            <span
              style={{ fontSize: "0.72rem", color: "var(--muted)" }}
              title={`Zero-wallet reads via ${rpcStatus.activeEndpoint}`}
            >
              Read via{" "}
              <code>
                {(() => {
                  try {
                    return new URL(rpcStatus.activeEndpoint).host;
                  } catch {
                    return "RPC";
                  }
                })()}
              </code>
            </span>
          )}
          <button
            type="button"
            class="mth-btn"
            disabled={loading}
            onClick={() => void refreshBoard()}
          >
            {loading ? "Reading…" : "Refresh"}
          </button>
        </div>
      </div>

      {ctx.config.boardDescription && (
        <div
          style={{
            margin: "0.75rem 1rem 0",
            padding: "0.55rem 0.8rem",
            borderRadius: "0.5rem",
            background: "var(--panel)",
            border: "1px solid var(--border)",
            color: "var(--muted)",
            fontSize: "0.82rem",
          }}
        >
          {ctx.config.boardDescription}
        </div>
      )}

      {/* Permanent Posts Feed */}
      <div
        style={{
          flex: 1,
          overflowY: "auto",
          padding: "1rem",
          display: "flex",
          flexDirection: "column",
          gap: "0.75rem",
        }}
      >
        {loadErr ? (
          <div class="mth-err" style={{ margin: 0 }}>
            Failed to read <code>BoardExtension</code> via JSON-RPC: {loadErr}
          </div>
        ) : loading && posts.length === 0 ? (
          <div class="mth-empty">
            Reading permanent posts from <code>BoardExtension</code>…
          </div>
        ) : posts.length === 0 ? (
          <div
            style={{
              margin: "auto",
              textAlign: "center",
              maxWidth: "420px",
              color: "var(--muted)",
              fontSize: "0.85rem",
              lineHeight: 1.5,
            }}
          >
            <div
              style={{
                fontWeight: 600,
                color: "var(--text)",
                marginBottom: "0.3rem",
              }}
            >
              No on-chain posts yet
            </div>
            Posts written to <code>BoardExtension</code> are stored permanently
            on Chain #{ctx.boot.chainId} and readable by guests with zero wallet
            installed.
          </div>
        ) : (
          posts.map((post) => {
            const isAuthorOwner =
              !isZeroOwner && post.author.toLowerCase() === ownerLower;
            return (
              <article
                key={post.id}
                style={{
                  padding: "0.8rem 0.95rem",
                  borderRadius: "0.65rem",
                  background: post.pinned
                    ? "rgba(91, 140, 255, 0.09)"
                    : "var(--panel)",
                  border: post.pinned
                    ? "1px solid rgba(91, 140, 255, 0.42)"
                    : "1px solid var(--border)",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "0.45rem",
                    marginBottom: "0.4rem",
                    fontSize: "0.74rem",
                    flexWrap: "wrap",
                  }}
                >
                  {post.pinned && (
                    <span
                      style={{
                        fontSize: "0.67rem",
                        fontWeight: 650,
                        padding: "0.08rem 0.42rem",
                        borderRadius: "999px",
                        background: "var(--accent)",
                        color: "#fff",
                      }}
                    >
                      Pinned
                    </span>
                  )}
                  <code style={{ color: "#5be39b", fontWeight: 600 }}>
                    {shortAddress(post.author)}
                  </code>
                  {isAuthorOwner && (
                    <span
                      style={{
                        fontSize: "0.67rem",
                        padding: "0.06rem 0.38rem",
                        borderRadius: "999px",
                        background: "rgba(91, 140, 255, 0.2)",
                        color: "#9ec0ff",
                      }}
                    >
                      App Owner
                    </span>
                  )}
                  <span style={{ color: "var(--muted)" }}>#{post.id}</span>
                  <span style={{ color: "var(--muted)", marginLeft: "auto" }}>
                    {formatPostTimestamp(post.createdAt)}
                  </span>
                </div>
                <div
                  style={{
                    fontSize: "0.9rem",
                    lineHeight: 1.5,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                  }}
                >
                  {post.content}
                </div>
              </article>
            );
          })
        )}
      </div>

      {/* Authorized On-Chain Post Composer */}
      <div
        style={{
          borderTop: "1px solid var(--border)",
          background: "var(--panel)",
          padding: "0.8rem 1rem",
        }}
      >
        {txError && (
          <div
            style={{
              color: "#ff9b9b",
              fontSize: "0.76rem",
              marginBottom: "0.45rem",
            }}
          >
            {txError}
          </div>
        )}
        {txHash && !submitting && !txError && (
          <div
            style={{
              color: "#5be39b",
              fontSize: "0.74rem",
              marginBottom: "0.45rem",
            }}
          >
            Published on-chain (<code>{txHash.slice(0, 14)}…</code>)
          </div>
        )}

        {!boardInstalled ? (
          <div style={{ fontSize: "0.78rem", color: "var(--muted)" }}>
            Board extension is not currently enabled on this app instance.
          </div>
        ) : !linkedWallet ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "0.75rem",
              flexWrap: "wrap",
              fontSize: "0.8rem",
            }}
          >
            <span style={{ color: "var(--muted)" }}>
              {policy === "anyone"
                ? "Reading as zero-wallet guest. Link an Ethereum wallet to publish an on-chain post."
                : isZeroOwner
                ? "Owner-only board with renounced owner (0x0) — archive is permanently read-only."
                : `Owner-only board — link owner wallet ${shortAddress(
                    appOwner
                  )} to publish announcements.`}
            </span>
            {!(policy === "owner-only" && isZeroOwner) && (
              <button
                type="button"
                class="mth-btn pri"
                onClick={() => void handleLinkWallet()}
              >
                Link Wallet to Post
              </button>
            )}
          </div>
        ) : !canPostWithLinkedWallet ? (
          <div style={{ fontSize: "0.79rem", color: "var(--muted)" }}>
            Connected as <code>{shortAddress(linkedWallet)}</code> · Only app
            owner <code>{shortAddress(appOwner)}</code> can post while{" "}
            <code>postingPolicy</code> is <strong>owner-only</strong>.
          </div>
        ) : (
          <div style={{ display: "grid", gap: "0.5rem" }}>
            <textarea
              rows={2}
              value={draft}
              disabled={submitting}
              onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
              placeholder={
                isConnectedOwner
                  ? "Write a permanent on-chain announcement…"
                  : `Write a permanent on-chain post as ${shortAddress(
                      linkedWallet
                    )}…`
              }
              style={{
                width: "100%",
                boxSizing: "border-box",
                resize: "vertical",
                padding: "0.55rem 0.7rem",
                borderRadius: "0.48rem",
                border: "1px solid var(--border)",
                background: "var(--bg)",
                color: "var(--text)",
                font: "inherit",
                fontSize: "0.86rem",
              }}
            />
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "0.6rem",
                flexWrap: "wrap",
              }}
            >
              {isConnectedOwner ? (
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "0.4rem",
                    fontSize: "0.76rem",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={pinPost}
                    onChange={(e) =>
                      setPinPost((e.target as HTMLInputElement).checked)
                    }
                  />
                  <span>Pin announcement to top of board</span>
                </label>
              ) : (
                <span style={{ fontSize: "0.73rem", color: "var(--muted)" }}>
                  Posting on-chain as <code>{shortAddress(linkedWallet)}</code>
                </span>
              )}

              <button
                type="button"
                class="mth-btn pri"
                disabled={submitting || !draft.trim()}
                onClick={() => void handleSubmitPost()}
              >
                {submitting ? "Submitting Tx…" : "Publish On-Chain"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

let activeRpc: RpcService | null = null;

const boardModule: ModuleDefinition<BoardConfig> = {
  id: "official/board",
  async setup(ctx) {
    if (!activeRpc) {
      activeRpc = await ctx.services.waitFor<RpcService>("rpc", 10_000);
    }
  },
  slots: {
    tab: {
      label: "Board",
      mount(el, ctx) {
        const rpc = activeRpc || ctx.services.use<RpcService>("rpc");
        if (!rpc) {
          el.innerHTML = `<div class="mth-err">Board requires an active CAP_RPC provider (official/rpc).</div>`;
          return;
        }
        render(<BoardView ctx={ctx} rpc={rpc} />, el);
        return () => render(null, el);
      },
    },
  },
};

export default boardModule;
