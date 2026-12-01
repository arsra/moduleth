import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { AppContext, ModuleDefinition } from "@moduleth/core";
import {
  createChatStore,
  type ChatConfig,
  type ChatStore,
  type VerifiedChatItem,
} from "./chat-store.ts";
import type { TransportService, TransportStatus } from "./types.ts";

function formatClockTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

function ChatView({
  ctx,
  store,
  transport,
}: {
  ctx: AppContext<ChatConfig>;
  store: ChatStore;
  transport: TransportService;
}) {
  const [messages, setMessages] = useState<VerifiedChatItem[]>(() =>
    store.getMessages()
  );
  const [status, setStatus] = useState<TransportStatus>(() =>
    transport.getStatus()
  );
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [, bumpIdentity] = useState(0);
  const feedEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const unsubStore = store.subscribe(() => {
      setMessages([...store.getMessages()]);
    });
    const unsubTransport = transport.onStatusChange(setStatus);
    const unsubIdentity = ctx.identity.onChange(() =>
      bumpIdentity((n) => n + 1)
    );
    void store.ready.then(() => setMessages([...store.getMessages()]));
    return () => {
      unsubStore();
      unsubTransport();
      unsubIdentity();
    };
  }, [store, transport, ctx.identity]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView?.({ behavior: "smooth" });
  }, [messages.length]);

  async function handleSend() {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    setErrMsg(null);
    try {
      await store.sendMessage(text);
      setDraft("");
    } catch (err) {
      setErrMsg((err as Error).message);
    } finally {
      setSending(false);
    }
  }

  const isEphemeral = store.historyMode === "ephemeral";
  const isGated = status.state === "gated";
  const ownerLower = ctx.boot.owner.toLowerCase();
  const myPubKey = ctx.identity.sessionPubKey;
  const hasLinkedWallet = Boolean(ctx.identity.delegation);

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        maxWidth: "920px",
        margin: "0 auto",
      }}
    >
      {/* Top Room Mode & Sync Toolbar */}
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
          <span
            class={`mth-pill ${isEphemeral ? "warn" : "ok"}`}
            title={
              isEphemeral
                ? "Zero persistence: messages live strictly in RAM and are never written to IndexedDB or synced to late joiners."
                : `Persisted in isolated origin IndexedDB (bounded to ${store.maxMessages} verified envelopes) with P2P catch-up sync.`
            }
          >
            {isEphemeral
              ? "Ephemeral · Zero Persistence"
              : `P2P Sync · Max ${store.maxMessages}`}
          </span>
          <span style={{ color: "var(--muted)" }}>
            {isGated
              ? "Offline · Zero P2P connections open"
              : status.peerIds.length === 0
              ? "Waiting for peers on Nostr relays…"
              : `${status.peerIds.length} WebRTC ${
                  status.peerIds.length === 1 ? "peer" : "peers"
                } connected`}
          </span>
        </div>

        <div style={{ display: "flex", gap: "0.4rem" }}>
          {isGated && (
            <button
              type="button"
              class="mth-btn pri"
              onClick={() => transport.openGateModal()}
            >
              Join P2P Room
            </button>
          )}
          {!isEphemeral && !isGated && (
            <button
              type="button"
              class="mth-btn"
              onClick={() => void store.requestSync()}
              disabled={status.peerIds.length === 0}
              title="Request bounded missing envelopes from connected peers"
            >
              Sync Peers
            </button>
          )}
          {!isEphemeral && messages.length > 0 && (
            <button
              type="button"
              class="mth-btn"
              onClick={() => void store.clearHistory()}
              title="Clear local IndexedDB history in this browser"
            >
              Clear Local
            </button>
          )}
        </div>
      </div>

      {ctx.config.welcomeBanner && (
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
          {ctx.config.welcomeBanner}
        </div>
      )}

      {/* Verified Message Stream */}
      <div
        style={{
          flex: 1,
          overflowY: "auto",
          padding: "1rem",
          display: "flex",
          flexDirection: "column",
          gap: "0.65rem",
        }}
      >
        {messages.length === 0 ? (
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
                marginBottom: "0.35rem",
              }}
            >
              No messages yet
            </div>
            Every message is cryptographically signed in WebCrypto (0 RPC calls).
            Link an Ethereum wallet above to attach a zero-popup EIP-712{" "}
            <code>0x</code> delegation proof.
          </div>
        ) : (
          messages.map((item) => {
            const isMine = item.envelope.sessionPubKey === myPubKey;
            const walletLower = item.sender.verifiedWallet?.toLowerCase();
            const isAppOwner =
              Boolean(walletLower) &&
              walletLower !== "0x0000000000000000000000000000000000000000" &&
              walletLower === ownerLower;

            return (
              <div
                key={item.key}
                style={{
                  alignSelf: isMine ? "flex-end" : "flex-start",
                  maxWidth: "min(680px, 88%)",
                  background: isMine
                    ? "rgba(91, 140, 255, 0.14)"
                    : "var(--panel)",
                  border: isMine
                    ? "1px solid rgba(91, 140, 255, 0.38)"
                    : "1px solid var(--border)",
                  borderRadius: "0.65rem",
                  padding: "0.55rem 0.8rem",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "0.4rem",
                    marginBottom: "0.28rem",
                    fontSize: "0.73rem",
                    flexWrap: "wrap",
                  }}
                >
                  <strong
                    style={{
                      color: item.sender.verifiedWallet
                        ? "#5be39b"
                        : "var(--text)",
                    }}
                  >
                    {item.sender.displayName}
                  </strong>
                  <span
                    style={{
                      fontSize: "0.66rem",
                      padding: "0.05rem 0.36rem",
                      borderRadius: "999px",
                      border: "1px solid var(--border)",
                      color: item.sender.verifiedWallet
                        ? "#5be39b"
                        : "var(--muted)",
                    }}
                  >
                    {item.sender.verifiedWallet ? "EIP-712 0x" : "P-256 Guest"}
                  </span>
                  {isAppOwner && (
                    <span
                      style={{
                        fontSize: "0.66rem",
                        padding: "0.05rem 0.36rem",
                        borderRadius: "999px",
                        background: "rgba(91, 140, 255, 0.22)",
                        color: "#9ec0ff",
                      }}
                    >
                      App Owner
                    </span>
                  )}
                  <span style={{ color: "var(--muted)", marginLeft: "auto" }}>
                    {formatClockTime(item.envelope.timestamp)}
                  </span>
                </div>
                <div
                  style={{
                    fontSize: "0.88rem",
                    lineHeight: 1.45,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                  }}
                >
                  {item.envelope.payload.text}
                </div>
              </div>
            );
          })
        )}
        <div ref={feedEndRef} />
      </div>

      {/* Composer */}
      <div
        style={{
          borderTop: "1px solid var(--border)",
          background: "var(--panel)",
          padding: "0.75rem 1rem",
        }}
      >
        {!isGated && hasLinkedWallet && !status.relayOnly && (
          <div
            style={{
              color: "var(--muted)",
              fontSize: "0.72rem",
              marginBottom: "0.45rem",
            }}
          >
            Note: <code>0x</code> wallet linked over Direct P2P — room peers can
            see your network IP unless a VPN or{" "}
            <strong>IP-Privacy Relay Mode</strong> is enabled.
          </div>
        )}
        {errMsg && (
          <div
            style={{
              color: "#ff9b9b",
              fontSize: "0.76rem",
              marginBottom: "0.4rem",
            }}
          >
            {errMsg}
          </div>
        )}
        <div
          style={{
            display: "flex",
            gap: "0.5rem",
            alignItems: "flex-end",
          }}
        >
          <textarea
            rows={1}
            disabled={isGated}
            value={draft}
            onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={
              isGated
                ? "Join the P2P room first to send messages…"
                : `Message as ${ctx.identity.getDisplayName()}…`
            }
            style={{
              flex: 1,
              resize: "none",
              padding: "0.52rem 0.7rem",
              borderRadius: "0.48rem",
              border: "1px solid var(--border)",
              background: "var(--bg)",
              color: "var(--text)",
              font: "inherit",
              fontSize: "0.86rem",
              minHeight: "2.25rem",
              maxHeight: "7rem",
              opacity: isGated ? 0.6 : 1,
            }}
          />
          {isGated ? (
            <button
              type="button"
              class="mth-btn pri"
              onClick={() => transport.openGateModal()}
              style={{ padding: "0.52rem 0.95rem" }}
            >
              Join P2P
            </button>
          ) : (
            <button
              type="button"
              class="mth-btn pri"
              disabled={sending || !draft.trim()}
              onClick={() => void handleSend()}
              style={{ padding: "0.52rem 0.95rem" }}
            >
              {sending ? "Signing…" : "Send"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

let activeChatStore: ChatStore | null = null;
let activeTransport: TransportService | null = null;

const chatModule: ModuleDefinition<ChatConfig> = {
  id: "official/chat",
  async setup(ctx) {
    if (!activeChatStore) {
      const transport = await ctx.services.waitFor<TransportService>(
        "transport",
        10_000
      );
      activeTransport = transport;
      activeChatStore = createChatStore({
        identity: ctx.identity,
        transport,
        config: ctx.config,
        dbKey: `moduleth-chat:${ctx.boot.chainId}:${ctx.boot.appAddress.toLowerCase()}`,
      });
    }
  },
  slots: {
    tab: {
      label: "Chat",
      mount(el, ctx) {
        const transport =
          activeTransport || ctx.services.use<TransportService>("transport");
        if (!activeChatStore || !transport) {
          el.innerHTML = `<div class="mth-err">Chat requires an active CAP_TRANSPORT provider (official/trystero).</div>`;
          return;
        }
        render(
          <ChatView ctx={ctx} store={activeChatStore} transport={transport} />,
          el
        );
        return () => render(null, el);
      },
    },
  },
};

export default chatModule;
