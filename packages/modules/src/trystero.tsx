import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  defaultRelayUrls,
  getRelaySockets,
  joinRoom,
  type DataPayload,
  type MessageAction,
  type Room,
} from "trystero/nostr";
import type { AppContext, CleanupFn, ModuleDefinition } from "@moduleth/core";
import {
  buildJoinRoomOptions,
  computeDeterministicRoomId,
  fetchRemoteTurnServers,
  normalizeRelayUrls,
  parseRelayText,
  resolveRelayOnly,
  resolveRelays,
  sanitizeTurnItem,
} from "./trystero-helpers.ts";
import type {
  TransportChannel,
  TransportService,
  TransportStatus,
  TrysteroConfig,
  TrysteroLocalSettings,
  TurnServerItem,
} from "./types.ts";

export { computeDeterministicRoomId } from "./trystero-helpers.ts";

interface ChannelRecord {
  name: string;
  action: MessageAction<DataPayload> | null;
  actionUnsub: CleanupFn | null;
  listeners: Set<(data: DataPayload, peerId: string) => void>;
}

function loadLocalSettings(storageKey: string): TrysteroLocalSettings {
  try {
    const raw =
      typeof localStorage !== "undefined" ? localStorage.getItem(storageKey) : null;
    if (!raw) return { customRelays: [], turnServers: [] };
    const parsed = JSON.parse(raw) as Partial<TrysteroLocalSettings>;
    return {
      customRelays: normalizeRelayUrls(parsed.customRelays),
      turnServers: Array.isArray(parsed.turnServers)
        ? parsed.turnServers
            .map(sanitizeTurnItem)
            .filter((x): x is TurnServerItem => x !== null)
        : [],
      ...(typeof parsed.turnCredentialsUrl === "string"
        ? { turnCredentialsUrl: parsed.turnCredentialsUrl.trim() }
        : {}),
      ...(typeof parsed.relayOnly === "boolean"
        ? { relayOnly: parsed.relayOnly }
        : {}),
    };
  } catch {
    return { customRelays: [], turnServers: [] };
  }
}

function saveLocalSettings(storageKey: string, settings: TrysteroLocalSettings): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(storageKey, JSON.stringify(settings));
    }
  } catch {}
}

function clearLocalSettings(storageKey: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(storageKey);
    }
  } catch {}
}

function countOpenSockets(targetRelays: string[]): number {
  try {
    const sockets = getRelaySockets();
    let open = 0;
    const normalizedSet = new Set(targetRelays.map((u) => u.replace(/\/+$/, "")));
    for (const [url, ws] of Object.entries(sockets)) {
      const clean = url.replace(/\/+$/, "");
      if (
        (normalizedSet.size === 0 || normalizedSet.has(clean)) &&
        ws &&
        ws.readyState === 1
      ) {
        open++;
      }
    }
    return open;
  } catch {
    return 0;
  }
}

function createTransportService(ctx: AppContext<TrysteroConfig>): TransportService {
  const roomId = computeDeterministicRoomId(ctx.boot.chainId, ctx.boot.appAddress);
  const storageKey = `moduleth:trystero:${ctx.boot.chainId}:${ctx.boot.appAddress.toLowerCase()}`;

  let localSettings = loadLocalSettings(storageKey);
  let currentRoom: Room | null = null;
  let roomUnsubs: CleanupFn[] = [];
  let selfPeerId = "";
  let connectSeq = 0;

  const peerIds = new Set<string>();
  const statusListeners = new Set<(st: TransportStatus) => void>();
  const joinListeners = new Set<(peerId: string) => void>();
  const leaveListeners = new Set<(peerId: string) => void>();
  const channels = new Map<string, ChannelRecord>();

  let currentStatus: TransportStatus = {
    state: "connecting",
    roomId,
    selfPeerId: "",
    peerIds: [],
    relays: [],
    openRelayCount: 0,
    relaySource: "default",
    relayOnly: resolveRelayOnly(ctx.config, localSettings),
    hasTurn: false,
    turnSourceSummary: "STUN only",
  };

  function emitStatus(patch?: Partial<TransportStatus>) {
    currentStatus = {
      ...currentStatus,
      ...patch,
      selfPeerId,
      peerIds: Array.from(peerIds),
      openRelayCount: countOpenSockets(currentStatus.relays),
    };
    for (const cb of statusListeners) {
      try {
        cb(currentStatus);
      } catch {}
    }
  }

  function bindChannelToRoom(rec: ChannelRecord, room: Room) {
    rec.actionUnsub?.();
    rec.actionUnsub = null;
    const action = room.makeAction<DataPayload>(rec.name);
    rec.action = action;
    rec.actionUnsub = action.onMessage((data, meta) => {
      for (const listener of rec.listeners) {
        try {
          listener(data, meta.peerId);
        } catch (err) {
          console.error(`[trystero:${rec.name}] handler error:`, err);
        }
      }
    });
  }

  async function teardownCurrentRoom() {
    for (const unsub of roomUnsubs) {
      try {
        unsub();
      } catch {}
    }
    roomUnsubs = [];
    for (const rec of channels.values()) {
      rec.actionUnsub?.();
      rec.actionUnsub = null;
      rec.action = null;
    }
    peerIds.clear();
    const prev = currentRoom;
    currentRoom = null;
    if (prev) {
      try {
        await prev.leave();
      } catch {}
    }
  }

  async function connectRoom(isReconnect: boolean) {
    const seq = ++connectSeq;
    await teardownCurrentRoom();
    if (seq !== connectSeq) return;

    const { relays, source: relaySource } = resolveRelays(
      ctx.config,
      localSettings,
      defaultRelayUrls
    );
    const relayOnly = resolveRelayOnly(ctx.config, localSettings);

    emitStatus({
      state: isReconnect ? "reconnecting" : "connecting",
      relays,
      relaySource,
      relayOnly,
      lastError: undefined,
    });

    // Assemble dual BYO TURN servers: owner static + remote credential endpoint + user localStorage
    const ownerStaticTurn = Array.isArray(ctx.config.turnServers)
      ? ctx.config.turnServers
          .map(sanitizeTurnItem)
          .filter((x): x is TurnServerItem => x !== null)
      : [];
    const credUrl =
      localSettings.turnCredentialsUrl || ctx.config.turnCredentialsUrl || "";
    let remoteTurn: TurnServerItem[] = [];
    let turnWarn: string | undefined;
    if (credUrl) {
      try {
        remoteTurn = await fetchRemoteTurnServers(credUrl);
      } catch (err) {
        turnWarn = `TURN URL failed: ${(err as Error).message}`;
      }
    }
    if (seq !== connectSeq) return;

    const mergedTurn = [
      ...localSettings.turnServers,
      ...remoteTurn,
      ...ownerStaticTurn,
    ];
    const turnSources: string[] = [];
    if (localSettings.turnServers.length > 0) turnSources.push("Local BYO TURN");
    if (remoteTurn.length > 0) turnSources.push("TURN Endpoint");
    if (ownerStaticTurn.length > 0) turnSources.push("App TURN");

    const hasTurn = mergedTurn.length > 0;
    if (relayOnly && !hasTurn) {
      turnWarn =
        "Relay-only IP privacy is enabled, but no TURN server is configured. Add a BYO TURN server to connect to peers.";
    }

    if (typeof RTCPeerConnection === "undefined" || typeof WebSocket === "undefined") {
      emitStatus({
        state: "error",
        hasTurn,
        turnSourceSummary: turnSources.join(" + ") || "STUN only",
        lastError: "WebRTC or WebSocket unavailable in this environment",
      });
      return;
    }

    try {
      const joinOpts = buildJoinRoomOptions({
        relays,
        turnServers: mergedTurn,
        relayOnly,
      });
      const room = joinRoom(joinOpts, roomId);
      currentRoom = room;

      for (const rec of channels.values()) {
        bindChannelToRoom(rec, room);
      }

      roomUnsubs.push(
        room.onPeerJoin(({ peerId }) => {
          peerIds.add(peerId);
          emitStatus({ state: "ready" });
          for (const cb of joinListeners) {
            try {
              cb(peerId);
            } catch {}
          }
        }),
        room.onPeerLeave(({ peerId }) => {
          peerIds.delete(peerId);
          emitStatus();
          for (const cb of leaveListeners) {
            try {
              cb(peerId);
            } catch {}
          }
        }),
        room.onError((err) => {
          emitStatus({ lastError: err.message });
        })
      );

      void room
        .getSelf()
        .then((info) => {
          if (seq === connectSeq) {
            selfPeerId = info.peerId;
            emitStatus();
          }
        })
        .catch(() => {});

      void room.ready
        .then(() => {
          if (seq === connectSeq) {
            emitStatus({ state: "ready" });
          }
        })
        .catch((err) => {
          if (seq === connectSeq) {
            emitStatus({
              state: "error",
              lastError: (err as Error)?.message || "Signaling failed",
            });
          }
        });

      emitStatus({
        state: "ready",
        hasTurn,
        turnSourceSummary: turnSources.join(" + ") || "STUN only",
        lastError: turnWarn,
      });
    } catch (err) {
      emitStatus({
        state: "error",
        hasTurn,
        turnSourceSummary: turnSources.join(" + ") || "STUN only",
        lastError: (err as Error).message,
      });
    }
  }

  // Keep open relay count fresh in header pill
  if (typeof window !== "undefined") {
    const timer = window.setInterval(() => {
      const openNow = countOpenSockets(currentStatus.relays);
      if (openNow !== currentStatus.openRelayCount) {
        emitStatus();
      }
    }, 3000);
    window.addEventListener("beforeunload", () => {
      window.clearInterval(timer);
      void teardownCurrentRoom();
    });
  }

  void connectRoom(false);

  return {
    roomId,
    getSelfPeerId: () => selfPeerId,
    getPeers: () => Array.from(peerIds),
    getStatus: () => currentStatus,
    getRoom: () => currentRoom,
    getLocalSettings: () => ({
      customRelays: [...localSettings.customRelays],
      turnServers: localSettings.turnServers.map((t) => ({ ...t })),
      ...(localSettings.turnCredentialsUrl
        ? { turnCredentialsUrl: localSettings.turnCredentialsUrl }
        : {}),
      ...(typeof localSettings.relayOnly === "boolean"
        ? { relayOnly: localSettings.relayOnly }
        : {}),
    }),
    async updateLocalSettings(next: Partial<TrysteroLocalSettings>) {
      localSettings = {
        ...localSettings,
        ...next,
        customRelays:
          next.customRelays !== undefined
            ? normalizeRelayUrls(next.customRelays)
            : localSettings.customRelays,
        turnServers:
          next.turnServers !== undefined
            ? next.turnServers
                .map(sanitizeTurnItem)
                .filter((x): x is TurnServerItem => x !== null)
            : localSettings.turnServers,
      };
      saveLocalSettings(storageKey, localSettings);
      await connectRoom(true);
    },
    async resetLocalSettings() {
      clearLocalSettings(storageKey);
      localSettings = { customRelays: [], turnServers: [] };
      await connectRoom(true);
    },
    async reconnect() {
      await connectRoom(true);
    },
    onStatusChange(cb) {
      statusListeners.add(cb);
      cb(currentStatus);
      return () => statusListeners.delete(cb);
    },
    onPeerJoin(cb) {
      joinListeners.add(cb);
      return () => joinListeners.delete(cb);
    },
    onPeerLeave(cb) {
      leaveListeners.add(cb);
      return () => leaveListeners.delete(cb);
    },
    createChannel<T extends DataPayload = DataPayload>(
      name: string
    ): TransportChannel<T> {
      const cleanName = name.slice(0, 12);
      let rec = channels.get(cleanName);
      if (!rec) {
        rec = {
          name: cleanName,
          action: null,
          actionUnsub: null,
          listeners: new Set(),
        };
        channels.set(cleanName, rec);
        if (currentRoom) {
          bindChannelToRoom(rec, currentRoom);
        }
      }
      return {
        name: cleanName,
        async send(data: T, targetPeers?: string | string[]) {
          if (!rec!.action) return;
          if (targetPeers) {
            await rec!.action.send(data, { target: targetPeers });
          } else {
            await rec!.action.send(data);
          }
        },
        onReceive(handler: (data: T, peerId: string) => void): CleanupFn {
          const wrapped = (d: DataPayload, peerId: string) =>
            handler(d as T, peerId);
          rec!.listeners.add(wrapped);
          return () => rec!.listeners.delete(wrapped);
        },
      };
    },
  };
}

function ConnectivityHeaderWidget({
  transport,
  config,
}: {
  transport: TransportService;
  config: TrysteroConfig;
}) {
  const [status, setStatus] = useState<TransportStatus>(() =>
    transport.getStatus()
  );
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const initialLocal = transport.getLocalSettings();
  const [relaysText, setRelaysText] = useState(() =>
    initialLocal.customRelays.join("\n")
  );
  const [turnUrl, setTurnUrl] = useState(() => {
    const u = initialLocal.turnServers[0]?.urls;
    return Array.isArray(u) ? u.join(", ") : u || "";
  });
  const [turnUsername, setTurnUsername] = useState(
    () => initialLocal.turnServers[0]?.username || ""
  );
  const [turnCredential, setTurnCredential] = useState(
    () => initialLocal.turnServers[0]?.credential || ""
  );
  const [turnCredEndpoint, setTurnCredEndpoint] = useState(
    () => initialLocal.turnCredentialsUrl || ""
  );
  const [relayOnly, setRelayOnly] = useState<boolean>(() =>
    resolveRelayOnly(config, initialLocal)
  );

  useEffect(() => transport.onStatusChange(setStatus), [transport]);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (ev: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function syncDraftFromSaved() {
    const saved = transport.getLocalSettings();
    setRelaysText(saved.customRelays.join("\n"));
    const firstTurn = saved.turnServers[0];
    setTurnUrl(
      firstTurn
        ? Array.isArray(firstTurn.urls)
          ? firstTurn.urls.join(", ")
          : firstTurn.urls
        : ""
    );
    setTurnUsername(firstTurn?.username || "");
    setTurnCredential(firstTurn?.credential || "");
    setTurnCredEndpoint(saved.turnCredentialsUrl || "");
    setRelayOnly(resolveRelayOnly(config, saved));
  }

  async function handleApply() {
    setBusy(true);
    try {
      const parsedRelays = parseRelayText(relaysText);
      const turnEntry = sanitizeTurnItem({
        urls: turnUrl,
        username: turnUsername,
        credential: turnCredential,
      });
      await transport.updateLocalSettings({
        customRelays: parsedRelays,
        turnServers: turnEntry ? [turnEntry] : [],
        turnCredentialsUrl: turnCredEndpoint.trim() || undefined,
        relayOnly,
      });
      setOpen(false);
    } finally {
      setBusy(false);
    }
  }

  async function handleReset() {
    setBusy(true);
    try {
      await transport.resetLocalSettings();
      syncDraftFromSaved();
    } finally {
      setBusy(false);
    }
  }

  const peerCount = status.peerIds.length;
  const dotColor =
    status.state === "error"
      ? "#ff6b6b"
      : peerCount > 0
      ? "#4ade80"
      : status.openRelayCount > 0
      ? "#60a5fa"
      : "#f59e0b";

  const pillLabel =
    status.state === "reconnecting"
      ? "Reconnecting…"
      : peerCount === 1
      ? "1 Peer"
      : `${peerCount} Peers`;

  const inputStyle = {
    width: "100%",
    boxSizing: "border-box" as const,
    padding: "0.38rem 0.55rem",
    borderRadius: "0.4rem",
    border: "1px solid var(--border)",
    background: "var(--bg)",
    color: "var(--text)",
    font: "inherit",
    fontSize: "0.78rem",
  };

  return (
    <div ref={wrapRef} style={{ position: "relative" }}>
      <button
        type="button"
        class="mth-btn"
        onClick={() => {
          if (!open) syncDraftFromSaved();
          setOpen(!open);
        }}
        title={`Room ${status.roomId} · ${status.openRelayCount}/${status.relays.length} relays open`}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "0.4rem",
          borderRadius: "999px",
          padding: "0.26rem 0.65rem",
          fontSize: "0.75rem",
        }}
      >
        <span
          style={{
            width: "7px",
            height: "7px",
            borderRadius: "50%",
            background: dotColor,
            display: "inline-block",
          }}
        />
        <span>{pillLabel}</span>
        {status.relayOnly && (
          <span
            style={{
              fontSize: "0.68rem",
              padding: "0.05rem 0.35rem",
              borderRadius: "999px",
              background: "rgba(91,140,255,0.18)",
              color: "#9ec0ff",
            }}
          >
            Relay
          </span>
        )}
      </button>

      {open && (
        <div
          style={{
            position: "absolute",
            right: 0,
            top: "calc(100% + 0.45rem)",
            width: "min(380px, 92vw)",
            background: "var(--panel)",
            border: "1px solid var(--border)",
            borderRadius: "0.65rem",
            boxShadow: "0 14px 36px rgba(0,0,0,0.48)",
            padding: "0.9rem",
            zIndex: 60,
            fontSize: "0.78rem",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "0.6rem",
            }}
          >
            <strong style={{ fontSize: "0.86rem" }}>
              P2P Connectivity &amp; Privacy
            </strong>
            <span style={{ color: "var(--muted)", fontSize: "0.72rem" }}>
              {status.openRelayCount}/{status.relays.length} relays ·{" "}
              {status.turnSourceSummary}
            </span>
          </div>

          <div
            style={{
              padding: "0.5rem 0.6rem",
              borderRadius: "0.45rem",
              background: "var(--bg)",
              border: "1px solid var(--border)",
              marginBottom: "0.7rem",
              display: "grid",
              gap: "0.22rem",
            }}
          >
            <div style={{ color: "var(--muted)", fontSize: "0.7rem" }}>
              Deterministic Room ID
            </div>
            <code style={{ fontSize: "0.72rem", wordBreak: "break-all" }}>
              {status.roomId}
            </code>
            {status.selfPeerId && (
              <div style={{ color: "var(--muted)", fontSize: "0.7rem" }}>
                Self Peer: <code>{status.selfPeerId.slice(0, 12)}…</code>
              </div>
            )}
          </div>

          {status.lastError && (
            <div
              style={{
                padding: "0.45rem 0.6rem",
                borderRadius: "0.4rem",
                border: "1px solid rgba(255,155,100,0.4)",
                background: "rgba(255,155,100,0.1)",
                color: "#ffc299",
                fontSize: "0.73rem",
                marginBottom: "0.7rem",
              }}
            >
              {status.lastError}
            </div>
          )}

          <div style={{ marginBottom: "0.7rem" }}>
            <label
              style={{
                display: "flex",
                justifyContent: "space-between",
                marginBottom: "0.25rem",
                color: "var(--muted)",
                fontSize: "0.73rem",
              }}
            >
              <span>Local Nostr Relay Overrides (wss://)</span>
              <span>
                Active:{" "}
                {status.relaySource === "local"
                  ? "Local"
                  : status.relaySource === "on-chain"
                  ? "Owner On-Chain"
                  : "Default"}
              </span>
            </label>
            <textarea
              rows={2}
              value={relaysText}
              onInput={(e) =>
                setRelaysText((e.target as HTMLTextAreaElement).value)
              }
              placeholder={status.relays.slice(0, 2).join("\n")}
              style={{ ...inputStyle, resize: "vertical" }}
            />
          </div>

          <div
            style={{
              borderTop: "1px solid var(--border)",
              paddingTop: "0.65rem",
              marginBottom: "0.7rem",
              display: "grid",
              gap: "0.42rem",
            }}
          >
            <div style={{ fontWeight: 600, fontSize: "0.76rem" }}>
              BYO TURN &amp; IP Privacy (Stored Locally)
            </div>
            {config.turnCredentialsUrl && (
              <div style={{ fontSize: "0.71rem", color: "var(--muted)" }}>
                App TURN Endpoint:{" "}
                <code>{config.turnCredentialsUrl.slice(0, 42)}</code>
              </div>
            )}
            <input
              type="text"
              value={turnUrl}
              onInput={(e) => setTurnUrl((e.target as HTMLInputElement).value)}
              placeholder="turns:turn.example.com:5349"
              style={inputStyle}
            />
            <div style={{ display: "flex", gap: "0.4rem" }}>
              <input
                type="text"
                value={turnUsername}
                onInput={(e) =>
                  setTurnUsername((e.target as HTMLInputElement).value)
                }
                placeholder="TURN username"
                style={inputStyle}
              />
              <input
                type="password"
                value={turnCredential}
                onInput={(e) =>
                  setTurnCredential((e.target as HTMLInputElement).value)
                }
                placeholder="TURN credential"
                style={inputStyle}
              />
            </div>
            <input
              type="url"
              value={turnCredEndpoint}
              onInput={(e) =>
                setTurnCredEndpoint((e.target as HTMLInputElement).value)
              }
              placeholder="Optional https://... TURN credentials JSON URL"
              style={inputStyle}
            />
            <label
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "0.45rem",
                marginTop: "0.2rem",
                cursor: "pointer",
                fontSize: "0.75rem",
              }}
            >
              <input
                type="checkbox"
                checked={relayOnly}
                onChange={(e) =>
                  setRelayOnly((e.target as HTMLInputElement).checked)
                }
                style={{ marginTop: "0.15rem" }}
              />
              <span>
                <strong>IP-Privacy Relay Mode</strong> (
                <code>iceTransportPolicy: "relay"</code> — hides host/STUN IPs
                via TURN)
              </span>
            </label>
          </div>

          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              gap: "0.5rem",
            }}
          >
            <button
              type="button"
              class="mth-btn"
              disabled={busy}
              onClick={handleReset}
            >
              Reset Local
            </button>
            <div style={{ display: "flex", gap: "0.4rem" }}>
              <button
                type="button"
                class="mth-btn"
                disabled={busy}
                onClick={() => setOpen(false)}
              >
                Close
              </button>
              <button
                type="button"
                class="mth-btn pri"
                disabled={busy}
                onClick={handleApply}
              >
                {busy ? "Applying…" : "Save & Reconnect"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

let singletonTransport: TransportService | null = null;

const trysteroModule: ModuleDefinition<TrysteroConfig> = {
  id: "official/trystero",
  setup(ctx) {
    if (!singletonTransport) {
      singletonTransport = createTransportService(ctx);
      ctx.services.provide("transport", singletonTransport);
    }
  },
  slots: {
    header(el, ctx) {
      const svc =
        ctx.services.use<TransportService>("transport") || singletonTransport;
      if (!svc) return;
      render(<ConnectivityHeaderWidget transport={svc} config={ctx.config} />, el);
      return () => render(null, el);
    },
  },
};

export default trysteroModule;
