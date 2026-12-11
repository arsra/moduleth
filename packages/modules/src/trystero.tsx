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
  CURATED_DEFAULT_RELAYS,
  buildJoinRoomOptions,
  canConnectWithPrivacySettings,
  computeDeterministicRoomId,
  createRelayAttemptGuard,
  fetchRemoteTurnServers,
  normalizeRelayUrls,
  parseRelayText,
  probeTurnServers,
  resolveRelayOnly,
  resolveRelays,
  resolveTransportPillPresentation,
  sanitizeTurnItem,
  shouldAutoConnectOnBoot,
  type TurnProbeResult,
  type WebSocketConstructorLike,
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
      ...(typeof parsed.autoConnect === "boolean"
        ? { autoConnect: parsed.autoConnect }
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

function summarizeConfiguredTurn(
  config: TrysteroConfig,
  local: TrysteroLocalSettings
): { hasConfiguredTurn: boolean; summary: string } {
  const ownerStaticCount = Array.isArray(config.turnServers)
    ? config.turnServers
        .map(sanitizeTurnItem)
        .filter((x): x is TurnServerItem => x !== null).length
    : 0;
  const hasCredUrl = Boolean(
    (local.turnCredentialsUrl || config.turnCredentialsUrl || "").trim()
  );
  const sources: string[] = [];
  if (local.turnServers.length > 0) sources.push("Local BYO TURN");
  if (hasCredUrl) sources.push("TURN Endpoint");
  if (ownerStaticCount > 0) sources.push("App TURN");
  return {
    hasConfiguredTurn: sources.length > 0,
    summary: sources.join(" + ") || "Direct P2P (STUN)",
  };
}

interface InternalTransportService extends TransportService {
  onGateRequest(cb: () => void): CleanupFn;
}

function createTransportService(
  ctx: AppContext<TrysteroConfig>
): InternalTransportService {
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
  const gateListeners = new Set<() => void>();
  const channels = new Map<string, ChannelRecord>();
  const fallbackPool = [...CURATED_DEFAULT_RELAYS, ...defaultRelayUrls];
  let wsGuardInstalled = false;

  const relayGuard = createRelayAttemptGuard({
    maxRetries: ctx.config.maxRelayRetries,
    minRetryMs: ctx.config.minRelayRetryMs,
    onStateChange: () => {
      if (currentStatus.state !== "gated") {
        emitStatus();
      }
    },
  });

  const initRelays = resolveRelays(ctx.config, localSettings, fallbackPool);
  const initTurn = summarizeConfiguredTurn(ctx.config, localSettings);

  let currentStatus: TransportStatus = {
    state: "gated",
    roomId,
    selfPeerId: "",
    peerIds: [],
    relays: initRelays.relays,
    openRelayCount: 0,
    trippedRelayCount: 0,
    relaySource: initRelays.source,
    relayOnly: resolveRelayOnly(ctx.config, localSettings),
    hasTurn: initTurn.hasConfiguredTurn,
    turnSourceSummary: initTurn.summary,
  };

  function emitStatus(patch?: Partial<TransportStatus>) {
    const nextState = patch?.state ?? currentStatus.state;
    currentStatus = {
      ...currentStatus,
      ...patch,
      selfPeerId,
      peerIds: Array.from(peerIds),
      openRelayCount:
        nextState === "gated" ? 0 : countOpenSockets(currentStatus.relays),
      trippedRelayCount:
        nextState === "gated" ? 0 : relayGuard.getTrippedRelays().length,
    };
    for (const cb of statusListeners) {
      try {
        cb(currentStatus);
      } catch {}
    }
  }

  function refreshStaticMetadata() {
    const { relays, source: relaySource } = resolveRelays(
      ctx.config,
      localSettings,
      fallbackPool
    );
    const relayOnly = resolveRelayOnly(ctx.config, localSettings);
    const turnMeta = summarizeConfiguredTurn(ctx.config, localSettings);
    emitStatus({
      relays,
      relaySource,
      relayOnly,
      hasTurn: turnMeta.hasConfiguredTurn,
      turnSourceSummary: turnMeta.summary,
    });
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
    const prevPeers = Array.from(peerIds);
    peerIds.clear();
    selfPeerId = "";
    for (const prevPeerId of prevPeers) {
      for (const cb of leaveListeners) {
        try {
          cb(prevPeerId);
        } catch {}
      }
    }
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
      fallbackPool
    );
    const relayOnly = resolveRelayOnly(ctx.config, localSettings);

    // Assemble dual BYO TURN servers BEFORE opening any Nostr or WebRTC sockets!
    const ownerStaticTurn = Array.isArray(ctx.config.turnServers)
      ? ctx.config.turnServers
          .map(sanitizeTurnItem)
          .filter((x): x is TurnServerItem => x !== null)
      : [];
    const credUrl =
      localSettings.turnCredentialsUrl || ctx.config.turnCredentialsUrl || "";

    // Pre-flight guard: never expose signaling/STUN if user requested Relay Mode with 0 TURN sources
    const preCheck = canConnectWithPrivacySettings({
      relayOnly,
      hasAnyTurnConfigured:
        localSettings.turnServers.length > 0 ||
        ownerStaticTurn.length > 0 ||
        Boolean(credUrl.trim()),
    });
    if (!preCheck.allowed) {
      emitStatus({
        state: "gated",
        relays,
        relaySource,
        relayOnly,
        hasTurn: false,
        turnSourceSummary: "TURN required for Relay Mode",
        lastError: preCheck.reason,
      });
      return;
    }

    emitStatus({
      state: isReconnect ? "reconnecting" : "connecting",
      relays,
      relaySource,
      relayOnly,
      lastError: undefined,
    });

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
    const postFetchCheck = canConnectWithPrivacySettings({
      relayOnly,
      hasAnyTurnConfigured: hasTurn,
    });
    if (!postFetchCheck.allowed) {
      emitStatus({
        state: "gated",
        hasTurn: false,
        turnSourceSummary: "TURN unreachable",
        lastError: turnWarn || postFetchCheck.reason,
      });
      return;
    }

    if (typeof RTCPeerConnection === "undefined" || typeof WebSocket === "undefined") {
      emitStatus({
        state: "error",
        hasTurn,
        turnSourceSummary: turnSources.join(" + ") || "Direct P2P (STUN)",
        lastError: "WebRTC or WebSocket unavailable in this environment",
      });
      return;
    }

    try {
      if (!wsGuardInstalled && typeof globalThis.WebSocket === "function") {
        globalThis.WebSocket = relayGuard.wrapWebSocket(
          globalThis.WebSocket as unknown as WebSocketConstructorLike
        ) as unknown as typeof WebSocket;
        wsGuardInstalled = true;
      }
      relayGuard.resetAll();
      relayGuard.setTrackedRelays(relays, {
        maxRetries: ctx.config.maxRelayRetries,
        minRetryMs: ctx.config.minRelayRetryMs,
      });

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
          for (const cb of joinListeners) {
            try {
              cb(peerId);
            } catch {}
          }
          emitStatus({ state: "ready", lastError: undefined });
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
        turnSourceSummary: turnSources.join(" + ") || "Direct P2P (STUN)",
        lastError: turnWarn,
      });
    } catch (err) {
      emitStatus({
        state: "error",
        hasTurn,
        turnSourceSummary: turnSources.join(" + ") || "Direct P2P (STUN)",
        lastError: (err as Error).message,
      });
    }
  }

  // Keep open relay count fresh while connected
  if (typeof window !== "undefined") {
    const timer = window.setInterval(() => {
      if (currentStatus.state === "gated") return;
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

  // Only auto-connect on boot if the user explicitly opted into `autoConnect` on this origin!
  if (shouldAutoConnectOnBoot(localSettings)) {
    void connectRoom(false);
  }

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
      ...(typeof localSettings.autoConnect === "boolean"
        ? { autoConnect: localSettings.autoConnect }
        : {}),
    }),
    async updateLocalSettings(
      next: Partial<TrysteroLocalSettings>,
      opts?: { connect?: boolean }
    ) {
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
      const shouldConnect =
        opts?.connect !== undefined
          ? opts.connect
          : currentStatus.state !== "gated";
      if (shouldConnect) {
        await connectRoom(currentStatus.state !== "gated");
      } else {
        refreshStaticMetadata();
      }
    },
    async resetLocalSettings() {
      const wasConnected = currentStatus.state !== "gated";
      clearLocalSettings(storageKey);
      localSettings = { customRelays: [], turnServers: [] };
      if (wasConnected) {
        await connectRoom(true);
      } else {
        refreshStaticMetadata();
      }
    },
    async enterRoom() {
      await connectRoom(false);
    },
    async leaveRoom() {
      connectSeq++;
      await teardownCurrentRoom();
      refreshStaticMetadata();
      emitStatus({ state: "gated", lastError: undefined });
    },
    openGateModal() {
      for (const cb of gateListeners) {
        try {
          cb();
        } catch {}
      }
    },
    onGateRequest(cb) {
      gateListeners.add(cb);
      return () => gateListeners.delete(cb);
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

function ConnectivityHeaderAndGate({
  transport,
  config,
}: {
  transport: InternalTransportService;
  config: TrysteroConfig;
}) {
  const [status, setStatus] = useState<TransportStatus>(() =>
    transport.getStatus()
  );
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [gateDismissed, setGateDismissed] = useState(false);
  const [showGateAdvanced, setShowGateAdvanced] = useState(() =>
    resolveRelayOnly(config, transport.getLocalSettings())
  );
  const [busy, setBusy] = useState(false);
  const [testingTurn, setTestingTurn] = useState(false);
  const [turnTestResult, setTurnTestResult] = useState<TurnProbeResult | null>(
    null
  );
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
  const [autoConnect, setAutoConnect] = useState<boolean>(() =>
    Boolean(initialLocal.autoConnect)
  );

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
    setAutoConnect(Boolean(saved.autoConnect));
    setTurnTestResult(null);
  }

  useEffect(() => {
    const unsubStatus = transport.onStatusChange(setStatus);
    const unsubGate = transport.onGateRequest(() => {
      syncDraftFromSaved();
      setGateDismissed(false);
    });
    return () => {
      unsubStatus();
      unsubGate();
    };
  }, [transport]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onDocClick = (ev: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setPopoverOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [popoverOpen]);

  const draftTurnItem = sanitizeTurnItem({
    urls: turnUrl,
    username: turnUsername,
    credential: turnCredential,
  });
  const ownerHasTurn =
    (Array.isArray(config.turnServers) && config.turnServers.length > 0) ||
    Boolean((config.turnCredentialsUrl || "").trim());
  const draftHasAnyTurn =
    Boolean(draftTurnItem) ||
    Boolean(turnCredEndpoint.trim()) ||
    ownerHasTurn;
  const relayBlockedWithoutTurn = relayOnly && !draftHasAnyTurn;

  async function handleTestTurn() {
    setTestingTurn(true);
    setTurnTestResult(null);
    try {
      const serversToTest: TurnServerItem[] = [];
      if (draftTurnItem) {
        serversToTest.push(draftTurnItem);
      }

      const credUrl = (
        turnCredEndpoint.trim() ||
        config.turnCredentialsUrl ||
        ""
      ).trim();
      if (credUrl) {
        try {
          const remote = await fetchRemoteTurnServers(credUrl);
          serversToTest.push(...remote);
        } catch (err) {
          if (serversToTest.length === 0) {
            setTurnTestResult({
              ok: false,
              elapsedMs: 0,
              errors: [],
              summary: `TURN URL failed: ${(err as Error).message}`,
            });
            return;
          }
        }
      }

      if (Array.isArray(config.turnServers)) {
        for (const raw of config.turnServers) {
          const clean = sanitizeTurnItem(raw);
          if (clean) serversToTest.push(clean);
        }
      }

      const result = await probeTurnServers(serversToTest);
      setTurnTestResult(result);
    } finally {
      setTestingTurn(false);
    }
  }

  async function saveDraftAndConnect(connectNow: boolean) {
    setBusy(true);
    try {
      const parsedRelays = parseRelayText(relaysText);
      await transport.updateLocalSettings(
        {
          customRelays: parsedRelays,
          turnServers: draftTurnItem ? [draftTurnItem] : [],
          turnCredentialsUrl: turnCredEndpoint.trim() || undefined,
          relayOnly,
          autoConnect,
        },
        { connect: connectNow }
      );
      if (connectNow) {
        setPopoverOpen(false);
      }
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

  async function handleDisconnect() {
    setBusy(true);
    try {
      await transport.updateLocalSettings({ autoConnect: false }, { connect: false });
      await transport.leaveRoom();
      setAutoConnect(false);
      setPopoverOpen(false);
      setGateDismissed(true);
    } finally {
      setBusy(false);
    }
  }

  const isGated = status.state === "gated";
  const pill = resolveTransportPillPresentation(status);
  const dotColor = pill.dotColor;
  const pillLabel = pill.label;
  const pillHasWarning = pill.tone === "warn" || pill.tone === "error";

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

  function renderSettingsFields() {
    return (
      <div style={{ display: "grid", gap: "0.65rem" }}>
        <label
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: "0.45rem",
            cursor: "pointer",
            fontSize: "0.76rem",
            padding: "0.5rem 0.6rem",
            borderRadius: "0.45rem",
            border: relayOnly
              ? "1px solid rgba(91,140,255,0.55)"
              : "1px solid var(--border)",
            background: relayOnly
              ? "rgba(91,140,255,0.1)"
              : "rgba(255,255,255,0.02)",
          }}
        >
          <input
            type="checkbox"
            checked={relayOnly}
            onChange={(e) => {
              const checked = (e.target as HTMLInputElement).checked;
              setRelayOnly(checked);
              if (checked) setShowGateAdvanced(true);
            }}
            style={{ marginTop: "0.15rem" }}
          />
          <span>
            <strong>IP-Privacy Relay Mode</strong> (
            <code>iceTransportPolicy: "relay"</code> — routes all WebRTC traffic
            through TURN so peers never see your host/STUN IP)
          </span>
        </label>

        <div style={{ display: "grid", gap: "0.4rem" }}>
          <div
            style={{
              fontWeight: 600,
              fontSize: "0.74rem",
              color: "var(--muted)",
            }}
          >
            BYO TURN Credentials (Stored Locally in Browser)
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
            onInput={(e) => {
              setTurnUrl((e.target as HTMLInputElement).value);
              setTurnTestResult(null);
            }}
            placeholder="turns:turn.example.com:5349, turn:turn.example.com:3478"
            style={inputStyle}
          />
          <div style={{ display: "flex", gap: "0.4rem" }}>
            <input
              type="text"
              value={turnUsername}
              onInput={(e) => {
                setTurnUsername((e.target as HTMLInputElement).value);
                setTurnTestResult(null);
              }}
              placeholder="TURN username"
              style={inputStyle}
            />
            <input
              type="password"
              value={turnCredential}
              onInput={(e) => {
                setTurnCredential((e.target as HTMLInputElement).value);
                setTurnTestResult(null);
              }}
              placeholder="TURN credential"
              style={inputStyle}
            />
          </div>
          <input
            type="url"
            value={turnCredEndpoint}
            onInput={(e) => {
              setTurnCredEndpoint((e.target as HTMLInputElement).value);
              setTurnTestResult(null);
            }}
            placeholder="Optional https://... TURN credentials JSON URL"
            style={inputStyle}
          />
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "0.5rem",
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              class="mth-btn"
              disabled={busy || testingTurn || !draftHasAnyTurn}
              onClick={() => void handleTestTurn()}
              style={{ fontSize: "0.73rem", padding: "0.3rem 0.65rem" }}
            >
              {testingTurn ? "Testing TURN…" : "Test TURN"}
            </button>
            {turnTestResult && (
              <span
                style={{
                  fontSize: "0.72rem",
                  color: turnTestResult.ok ? "#4ade80" : "#ff9b9b",
                  flex: "1 1 180px",
                  textAlign: "right",
                  wordBreak: "break-word",
                }}
              >
                {turnTestResult.ok ? "✓ " : "✕ "}
                {turnTestResult.summary}
              </span>
            )}
          </div>
        </div>

        <div>
          <label
            style={{
              display: "flex",
              justifyContent: "space-between",
              marginBottom: "0.25rem",
              color: "var(--muted)",
              fontSize: "0.73rem",
            }}
          >
            <span>Local Nostr Relay Overrides (wss:// or ws://)</span>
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

        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: "0.45rem",
            cursor: "pointer",
            fontSize: "0.74rem",
            color: "var(--muted)",
          }}
        >
          <input
            type="checkbox"
            checked={autoConnect}
            onChange={(e) =>
              setAutoConnect((e.target as HTMLInputElement).checked)
            }
          />
          <span>Remember settings &amp; auto-connect next time on this app</span>
        </label>

        {relayBlockedWithoutTurn && (
          <div
            style={{
              padding: "0.45rem 0.6rem",
              borderRadius: "0.4rem",
              border: "1px solid rgba(255,155,100,0.45)",
              background: "rgba(255,155,100,0.1)",
              color: "#ffc299",
              fontSize: "0.73rem",
            }}
          >
            Enter a TURN server URL (or credentials endpoint) above before
            joining in IP-Privacy Relay Mode.
          </div>
        )}
      </div>
    );
  }

  return (
    <div ref={wrapRef} style={{ position: "relative" }}>
      <button
        type="button"
        class="mth-btn"
        onClick={() => {
          syncDraftFromSaved();
          if (isGated) {
            setGateDismissed(false);
            setPopoverOpen(false);
          } else {
            setPopoverOpen(!popoverOpen);
          }
        }}
        title={
          isGated
            ? "P2P is offline (0 sockets open). Click to review privacy settings and join."
            : `${status.lastError ? `Warning: ${status.lastError} · ` : ""}Room ${
                status.roomId
              } · ${status.openRelayCount}/${status.relays.length} relays open · ${
                status.turnSourceSummary
              }`
        }
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "0.4rem",
          borderRadius: "999px",
          padding: "0.26rem 0.65rem",
          fontSize: "0.75rem",
          ...(pill.tone === "error"
            ? { borderColor: "rgba(255,107,107,0.5)" }
            : pill.tone === "warn" && status.lastError
            ? { borderColor: "rgba(245,158,11,0.5)" }
            : {}),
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
        {!isGated && status.relayOnly && (
          <span
            style={{
              fontSize: "0.68rem",
              padding: "0.05rem 0.35rem",
              borderRadius: "999px",
              background: pillHasWarning
                ? "rgba(245,158,11,0.18)"
                : "rgba(91,140,255,0.18)",
              color: pillHasWarning ? "#fcd34d" : "#9ec0ff",
            }}
          >
            Relay
          </span>
        )}
      </button>

      {/* Pre-Connection Click-to-Enter P2P Privacy Gate (keeps top header uncovered) */}
      {isGated && !gateDismissed && (
        <div
          style={{
            position: "fixed",
            left: 0,
            right: 0,
            bottom: 0,
            top: "3.35rem",
            background: "rgba(8, 10, 16, 0.82)",
            backdropFilter: "blur(4px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "1rem",
            zIndex: 40,
          }}
        >
          <div
            style={{
              width: "min(480px, 95vw)",
              maxHeight: "calc(100vh - 5.5rem)",
              overflowY: "auto",
              background: "var(--panel)",
              border: "1px solid var(--border)",
              borderRadius: "0.75rem",
              boxShadow: "0 18px 48px rgba(0,0,0,0.55)",
              padding: "1.15rem 1.25rem",
              fontSize: "0.82rem",
              display: "grid",
              gap: "0.8rem",
            }}
          >
            <div>
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "0.35rem",
                  fontSize: "0.7rem",
                  padding: "0.18rem 0.5rem",
                  borderRadius: "999px",
                  border: "1px solid rgba(91,140,255,0.35)",
                  background: "rgba(91,140,255,0.1)",
                  color: "#9ec0ff",
                  marginBottom: "0.45rem",
                }}
              >
                Zero Connections Open Yet
              </div>
              <h2 style={{ margin: "0 0 0.35rem", fontSize: "1.06rem" }}>
                Ready to Join P2P Room?
              </h2>
              <p
                style={{
                  margin: 0,
                  color: "var(--muted)",
                  lineHeight: 1.48,
                  fontSize: "0.8rem",
                }}
              >
                This space uses serverless <strong>WebRTC + Nostr</strong>{" "}
                signaling. By default, direct P2P connections allow peers in the
                same room (and signaling relays) to see your network IP —{" "}
                <strong>
                  especially important if you link a <code>0x</code> wallet
                </strong>
                . Use a VPN or configure{" "}
                <strong>IP-Privacy Relay Mode (TURN)</strong> below before
                connecting.
              </p>
            </div>

            {status.lastError && (
              <div
                style={{
                  padding: "0.45rem 0.6rem",
                  borderRadius: "0.4rem",
                  border: "1px solid rgba(255,155,100,0.45)",
                  background: "rgba(255,155,100,0.1)",
                  color: "#ffc299",
                  fontSize: "0.74rem",
                }}
              >
                {status.lastError}
              </div>
            )}

            <div>
              <button
                type="button"
                class="mth-btn"
                onClick={() => setShowGateAdvanced(!showGateAdvanced)}
                style={{ width: "100%", textAlign: "left" }}
              >
                {showGateAdvanced ? "▾" : "▸"} Configure IP-Privacy Relay Mode
                (TURN) &amp; Nostr Relays
              </button>
              {showGateAdvanced && (
                <div style={{ marginTop: "0.65rem" }}>
                  {renderSettingsFields()}
                </div>
              )}
              {!showGateAdvanced && (
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "0.45rem",
                    cursor: "pointer",
                    fontSize: "0.75rem",
                    color: "var(--muted)",
                    marginTop: "0.55rem",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={autoConnect}
                    onChange={(e) =>
                      setAutoConnect((e.target as HTMLInputElement).checked)
                    }
                  />
                  <span>Auto-connect next time on this app origin</span>
                </label>
              )}
            </div>

            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "0.5rem",
                paddingTop: "0.2rem",
              }}
            >
              <button
                type="button"
                class="mth-btn"
                disabled={busy}
                onClick={() => setGateDismissed(true)}
                title="Browse local/on-chain tabs or Manage App without opening any P2P sockets"
              >
                Stay Offline
              </button>
              <button
                type="button"
                class="mth-btn pri"
                disabled={busy || relayBlockedWithoutTurn}
                onClick={() => void saveDraftAndConnect(true)}
                style={{ padding: "0.45rem 1rem" }}
              >
                {busy
                  ? "Connecting…"
                  : relayOnly
                  ? "Enter via TURN Relay →"
                  : "Enter P2P Room →"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Connected Settings & Disconnect Popover */}
      {!isGated && popoverOpen && (
        <div
          style={{
            position: "absolute",
            right: 0,
            top: "calc(100% + 0.45rem)",
            width: "min(390px, 92vw)",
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
              {status.openRelayCount}/{status.relays.length} relays
              {status.trippedRelayCount
                ? ` (${status.trippedRelayCount} paused)`
                : ""}{" "}
              · {status.turnSourceSummary}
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

          {renderSettingsFields()}

          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              gap: "0.4rem",
              marginTop: "0.75rem",
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", gap: "0.35rem" }}>
              <button
                type="button"
                class="mth-btn"
                disabled={busy}
                onClick={() => void handleDisconnect()}
              >
                Disconnect
              </button>
              <button
                type="button"
                class="mth-btn"
                disabled={busy}
                onClick={() => void handleReset()}
              >
                Reset
              </button>
            </div>
            <button
              type="button"
              class="mth-btn pri"
              disabled={busy || relayBlockedWithoutTurn}
              onClick={() => void saveDraftAndConnect(true)}
            >
              {busy ? "Applying…" : "Save & Reconnect"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

let singletonTransport: InternalTransportService | null = null;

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
        (ctx.services.use<TransportService>(
          "transport"
        ) as InternalTransportService) || singletonTransport;
      if (!svc) return;
      render(<ConnectivityHeaderAndGate transport={svc} config={ctx.config} />, el);
      return () => render(null, el);
    },
  },
};

export default trysteroModule;
