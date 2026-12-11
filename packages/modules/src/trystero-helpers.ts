import type { JoinRoomConfig } from "trystero";
import type {
  RelaySource,
  TrysteroConfig,
  TrysteroLocalSettings,
  TurnServerItem,
} from "./types.ts";

export const MODULETH_TRYSTERO_APP_ID = "moduleth-v1";
export const DEFAULT_MAX_RELAYS = 3;
export const DEFAULT_MAX_RELAY_RETRIES = 3;
export const DEFAULT_MIN_RELAY_RETRY_MS = 15_000;
export const STABLE_RELAY_OPEN_MS = 5_000;

/**
 * Small curated subset of reliable public Nostr relays (all present in Trystero's catalog)
 * so default rooms open 3 deterministic sockets instead of dialing 30 relays at once.
 */
export const CURATED_DEFAULT_RELAYS: readonly string[] = [
  "wss://relay.primal.net",
  "wss://relay.snort.social",
  "wss://nostr-pub.wellorder.net",
  "wss://relay.nostr.net",
  "wss://no.str.cr",
];

export function computeDeterministicRoomId(
  chainId: number,
  appAddress: string
): string {
  return `moduleth:${chainId}:${appAddress.toLowerCase()}`;
}

export function resolveMaxRelays(raw: unknown): number {
  const n = typeof raw === "number" ? Math.floor(raw) : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MAX_RELAYS;
  return Math.min(10, Math.max(1, n));
}

export function resolveMaxRelayRetries(raw: unknown): number {
  const n = typeof raw === "number" ? Math.floor(raw) : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MAX_RELAY_RETRIES;
  return Math.min(10, Math.max(1, n));
}

export function resolveMinRelayRetryMs(raw: unknown): number {
  const n = typeof raw === "number" ? Math.floor(raw) : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MIN_RELAY_RETRY_MS;
  return Math.min(120_000, Math.max(1_000, n));
}

export function normalizeRelayUrls(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!/^wss?:\/\/.+/i.test(trimmed)) continue;
    const normalized = trimmed.replace(/\/+$/, "");
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function parseRelayText(text: string): string[] {
  return normalizeRelayUrls(text.split(/[\n,\s]+/g));
}

export function resolveRelays(
  config: TrysteroConfig,
  local: TrysteroLocalSettings,
  fallbackDefaults: readonly string[] = CURATED_DEFAULT_RELAYS
): { relays: string[]; source: RelaySource } {
  const localRelays = normalizeRelayUrls(local.customRelays);
  if (localRelays.length > 0) {
    return { relays: localRelays, source: "local" };
  }
  const ownerRelays = normalizeRelayUrls(config.relays);
  if (ownerRelays.length > 0) {
    return { relays: ownerRelays, source: "on-chain" };
  }
  const maxDefault = resolveMaxRelays(config.maxRelays);
  const normalizedDefaults = normalizeRelayUrls([...fallbackDefaults]);
  return {
    relays: normalizedDefaults.slice(0, maxDefault),
    source: "default",
  };
}

export interface MinimalWebSocketLike {
  url: string;
  readyState: number;
  onopen: ((ev?: unknown) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror?: ((ev?: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketConstructorLike = new (
  url: string,
  protocols?: string | string[]
) => MinimalWebSocketLike;

interface RelayAttemptEntry {
  consecutiveFailures: number;
  lastDialAt: number;
  tripped: boolean;
}

export interface RelayAttemptGuard {
  setTrackedRelays(urls: string[], opts?: { maxRetries?: number; minRetryMs?: number }): void;
  resetAll(): void;
  getTrippedRelays(): string[];
  getAttemptCount(url: string): number;
  wrapWebSocket(NativeWS: WebSocketConstructorLike): WebSocketConstructorLike;
}

/**
 * Rate-limits and caps consecutive failed WebSocket handshakes per Nostr relay URL
 * so dead relays or `visibilitychange` tab switches never hammer public relays.
 */
export function createRelayAttemptGuard(opts?: {
  maxRetries?: number;
  minRetryMs?: number;
  stableOpenMs?: number;
  now?: () => number;
  onStateChange?: () => void;
}): RelayAttemptGuard {
  let maxRetries = resolveMaxRelayRetries(opts?.maxRetries);
  let minRetryMs = resolveMinRelayRetryMs(opts?.minRetryMs);
  const stableOpenMs = opts?.stableOpenMs ?? STABLE_RELAY_OPEN_MS;
  const nowFn = opts?.now ?? (() => Date.now());

  const tracked = new Set<string>();
  const states = new Map<string, RelayAttemptEntry>();

  function cleanKey(url: string): string {
    return url.trim().replace(/\/+$/, "");
  }

  function getEntry(key: string): RelayAttemptEntry {
    let e = states.get(key);
    if (!e) {
      e = { consecutiveFailures: 0, lastDialAt: 0, tripped: false };
      states.set(key, e);
    }
    return e;
  }

  return {
    setTrackedRelays(urls, nextOpts) {
      tracked.clear();
      for (const u of urls) {
        tracked.add(cleanKey(u));
      }
      if (nextOpts?.maxRetries !== undefined) {
        maxRetries = resolveMaxRelayRetries(nextOpts.maxRetries);
      }
      if (nextOpts?.minRetryMs !== undefined) {
        minRetryMs = resolveMinRelayRetryMs(nextOpts.minRetryMs);
      }
    },
    resetAll() {
      states.clear();
      opts?.onStateChange?.();
    },
    getTrippedRelays() {
      const out: string[] = [];
      for (const [url, st] of states.entries()) {
        if (tracked.has(url) && st.tripped) out.push(url);
      }
      return out;
    },
    getAttemptCount(url: string) {
      return states.get(cleanKey(url))?.consecutiveFailures ?? 0;
    },
    wrapWebSocket(NativeWS: WebSocketConstructorLike): WebSocketConstructorLike {
      const GuardedWS = function (
        this: unknown,
        url: string,
        protocols?: string | string[]
      ): MinimalWebSocketLike {
        const key = cleanKey(String(url));
        if (protocols !== undefined || !tracked.has(key)) {
          return new NativeWS(url, protocols);
        }

        const entry = getEntry(key);
        if (entry.consecutiveFailures >= maxRetries) {
          if (!entry.tripped) {
            entry.tripped = true;
            opts?.onStateChange?.();
          }
          // Return an inert parked socket so Trystero stops scheduling retry timers with 0 network traffic
          return {
            url,
            readyState: 3, // CLOSED
            onopen: null,
            onclose: null,
            onmessage: null,
            onerror: null,
            send() {},
            close() {},
          };
        }

        let inner: MinimalWebSocketLike | null = null;
        let delayTimer: ReturnType<typeof setTimeout> | null = null;
        let closedByCaller = false;
        let openedAt = 0;

        const wrapper: MinimalWebSocketLike = {
          url,
          readyState: 0, // CONNECTING
          onopen: null,
          onclose: null,
          onmessage: null,
          onerror: null,
          send(data: string) {
            if (inner && inner.readyState === 1) {
              inner.send(data);
            }
          },
          close(code?: number, reason?: string) {
            closedByCaller = true;
            wrapper.readyState = 3;
            if (delayTimer !== null) {
              clearTimeout(delayTimer);
              delayTimer = null;
            }
            if (inner) {
              const ref = inner;
              inner = null;
              ref.onopen = null;
              ref.onclose = null;
              ref.onmessage = null;
              ref.close(code, reason);
            }
          },
        };

        const dialNow = () => {
          delayTimer = null;
          if (closedByCaller) return;
          if (entry.consecutiveFailures >= maxRetries) {
            entry.tripped = true;
            wrapper.readyState = 3;
            opts?.onStateChange?.();
            return;
          }

          entry.lastDialAt = nowFn();
          let sock: MinimalWebSocketLike;
          try {
            sock = new NativeWS(url);
          } catch {
            entry.consecutiveFailures++;
            if (entry.consecutiveFailures >= maxRetries) {
              entry.tripped = true;
              opts?.onStateChange?.();
            }
            wrapper.readyState = 3;
            queueMicrotask(() => wrapper.onclose?.());
            return;
          }

          inner = sock;
          wrapper.url = sock.url || url;
          sock.onopen = (ev) => {
            if (closedByCaller) return;
            openedAt = nowFn();
            wrapper.readyState = 1;
            wrapper.onopen?.(ev);
          };
          sock.onmessage = (ev) => {
            if (!closedByCaller) {
              wrapper.onmessage?.(ev);
            }
          };
          sock.onerror = (ev) => {
            if (!closedByCaller) {
              wrapper.onerror?.(ev);
            }
          };
          sock.onclose = (ev) => {
            wrapper.readyState = 3;
            if (!closedByCaller) {
              const stayedOpenLongEnough =
                openedAt > 0 && nowFn() - openedAt >= stableOpenMs;
              if (stayedOpenLongEnough) {
                entry.consecutiveFailures = 0;
                entry.tripped = false;
              } else {
                entry.consecutiveFailures++;
                if (entry.consecutiveFailures >= maxRetries) {
                  entry.tripped = true;
                  opts?.onStateChange?.();
                }
              }
              wrapper.onclose?.(ev);
            }
          };
        };

        const elapsed = entry.lastDialAt > 0 ? nowFn() - entry.lastDialAt : minRetryMs;
        if (elapsed < minRetryMs) {
          delayTimer = setTimeout(dialNow, minRetryMs - elapsed);
        } else {
          dialNow();
        }

        return wrapper;
      } as unknown as WebSocketConstructorLike;

      Object.assign(GuardedWS, {
        CONNECTING: 0,
        OPEN: 1,
        CLOSING: 2,
        CLOSED: 3,
      });
      return GuardedWS;
    },
  };
}

function isValidIceUrl(u: string): boolean {
  return /^(turns?|stuns?):[^\s]+/i.test(u.trim());
}

export function sanitizeTurnItem(raw: unknown): TurnServerItem | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawUrls = obj.urls ?? obj.url;
  let urls: string | string[];
  if (typeof rawUrls === "string") {
    const clean = rawUrls
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(isValidIceUrl);
    if (clean.length === 0) return null;
    urls = clean.length === 1 ? clean[0] : clean;
  } else if (Array.isArray(rawUrls)) {
    const clean = rawUrls
      .filter((s): s is string => typeof s === "string")
      .map((s) => s.trim())
      .filter(isValidIceUrl);
    if (clean.length === 0) return null;
    urls = clean.length === 1 ? clean[0] : clean;
  } else {
    return null;
  }

  const entry: TurnServerItem = { urls };
  if (typeof obj.username === "string" && obj.username.trim()) {
    entry.username = obj.username.trim();
  }
  if (typeof obj.credential === "string" && obj.credential.length > 0) {
    entry.credential = obj.credential;
  }
  return entry;
}

export function parseTurnCredentialsPayload(payload: unknown): TurnServerItem[] {
  if (!payload) return [];
  if (Array.isArray(payload)) {
    return payload.map(sanitizeTurnItem).filter((x): x is TurnServerItem => x !== null);
  }
  if (typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.iceServers)) {
      return obj.iceServers
        .map(sanitizeTurnItem)
        .filter((x): x is TurnServerItem => x !== null);
    }
    const single = sanitizeTurnItem(obj);
    if (single) return [single];
  }
  return [];
}

export function hasTurnRelayUrl(servers: readonly TurnServerItem[]): boolean {
  for (const item of servers) {
    const list = Array.isArray(item.urls) ? item.urls : [item.urls];
    for (const u of list) {
      if (/^turns?:/i.test(u.trim())) return true;
    }
  }
  return false;
}

export interface TurnProbeError {
  url: string;
  errorCode: number;
  errorText: string;
}

export interface TurnProbeResult {
  ok: boolean;
  elapsedMs: number;
  relayCandidate?: string;
  relayUrl?: string;
  errors: TurnProbeError[];
  summary: string;
}

export interface MinimalRTCPeerConnection {
  iceGatheringState: string;
  onicecandidate:
    | ((ev: {
        candidate?: {
          candidate?: string;
          type?: string | null;
          url?: string | null;
        } | null;
      }) => void)
    | null;
  onicecandidateerror:
    | ((ev: {
        url?: string;
        errorCode?: number;
        errorText?: string;
      }) => void)
    | null;
  onicegatheringstatechange: (() => void) | null;
  createDataChannel(label: string): unknown;
  createOffer(): Promise<unknown>;
  setLocalDescription(desc: unknown): Promise<void>;
  close(): void;
}

export type RTCPeerConnectionCtorLike = new (config: {
  iceServers: TurnServerItem[];
  iceTransportPolicy: "relay";
}) => MinimalRTCPeerConnection;

function formatTurnProbeError(err: TurnProbeError): string {
  const codePart = err.errorCode ? String(err.errorCode) : "error";
  const textPart = err.errorText?.trim()
    ? err.errorText.trim()
    : err.errorCode === 401
    ? "Unauthorized"
    : err.errorCode === 701
    ? "Server unreachable or timed out"
    : "ICE error";
  const urlPart = err.url ? ` (${err.url})` : "";
  return `${codePart} ${textPart}${urlPart}`;
}

/**
 * Probes configured TURN servers by opening an isolated `RTCPeerConnection` with
 * `iceTransportPolicy: "relay"` and waiting for a `relay` ICE candidate (or `onicecandidateerror` / timeout).
 */
export async function probeTurnServers(
  servers: readonly TurnServerItem[],
  opts?: {
    timeoutMs?: number;
    PeerConnectionCtor?: RTCPeerConnectionCtorLike;
  }
): Promise<TurnProbeResult> {
  const startedAt = Date.now();
  if (!servers || servers.length === 0 || !hasTurnRelayUrl(servers)) {
    return {
      ok: false,
      elapsedMs: 0,
      errors: [],
      summary: "No turn:/turns: server URLs configured to check.",
    };
  }

  const Ctor =
    opts?.PeerConnectionCtor ??
    (typeof RTCPeerConnection !== "undefined"
      ? (RTCPeerConnection as unknown as RTCPeerConnectionCtorLike)
      : undefined);

  if (!Ctor) {
    return {
      ok: false,
      elapsedMs: 0,
      errors: [],
      summary: "WebRTC RTCPeerConnection is unavailable in this browser.",
    };
  }

  const timeoutMs = Math.max(500, opts?.timeoutMs ?? 6_000);
  const errors: TurnProbeError[] = [];
  let pc: MinimalRTCPeerConnection;
  try {
    pc = new Ctor({
      iceServers: servers.map((s) => ({ ...s })),
      iceTransportPolicy: "relay",
    });
  } catch (err) {
    return {
      ok: false,
      elapsedMs: Date.now() - startedAt,
      errors: [],
      summary: `Invalid ICE config: ${(err as Error).message}`,
    };
  }

  return await new Promise<TurnProbeResult>((resolve) => {
    let settled = false;
    const finish = (result: TurnProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.onicecandidate = null;
      pc.onicecandidateerror = null;
      pc.onicegatheringstatechange = null;
      try {
        pc.close();
      } catch {}
      resolve(result);
    };

    const failWithErrors = (fallbackMsg: string) => {
      const elapsedMs = Date.now() - startedAt;
      const summary =
        errors.length > 0
          ? `TURN failed: ${formatTurnProbeError(errors[0])}`
          : fallbackMsg;
      finish({
        ok: false,
        elapsedMs,
        errors: [...errors],
        summary,
      });
    };

    const timer = setTimeout(() => {
      failWithErrors(
        `Timed out after ${(timeoutMs / 1000).toFixed(1)}s waiting for a TURN relay candidate.`
      );
    }, timeoutMs);

    pc.onicecandidateerror = (ev) => {
      errors.push({
        url: ev.url || "",
        errorCode: Number(ev.errorCode) || 0,
        errorText: ev.errorText || "",
      });
    };

    pc.onicecandidate = (ev) => {
      const cand = ev.candidate;
      if (!cand) {
        if (!settled) {
          failWithErrors(
            "No TURN relay candidate gathered (check credentials, port, or firewall)."
          );
        }
        return;
      }
      const line = cand.candidate || "";
      const isRelay = cand.type === "relay" || /\btyp\s+relay\b/i.test(line);
      if (isRelay) {
        const elapsedMs = Date.now() - startedAt;
        const relayUrl = cand.url || undefined;
        finish({
          ok: true,
          elapsedMs,
          relayCandidate: line,
          relayUrl,
          errors: [...errors],
          summary: `TURN relay reachable (${elapsedMs} ms)${
            relayUrl ? ` via ${relayUrl}` : ""
          }`,
        });
      }
    };

    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === "complete" && !settled) {
        failWithErrors(
          "No TURN relay candidate gathered (check credentials, port, or firewall)."
        );
      }
    };

    void (async () => {
      try {
        pc.createDataChannel("moduleth-turn-probe");
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
      } catch (err) {
        finish({
          ok: false,
          elapsedMs: Date.now() - startedAt,
          errors: [...errors],
          summary: `TURN probe error: ${(err as Error).message}`,
        });
      }
    })();
  });
}

export async function fetchRemoteTurnServers(
  url: string | undefined,
  timeoutMs = 4000
): Promise<TurnServerItem[]> {
  const trimmed = (url || "").trim();
  if (!trimmed || !/^https?:\/\/.+/i.test(trimmed)) return [];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(trimmed, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      throw new Error(`TURN credentials HTTP ${res.status}`);
    }
    const data = await res.json();
    return parseTurnCredentialsPayload(data);
  } finally {
    clearTimeout(timer);
  }
}

export function resolveRelayOnly(
  config: TrysteroConfig,
  local: TrysteroLocalSettings
): boolean {
  if (typeof local.relayOnly === "boolean") {
    return local.relayOnly;
  }
  return Boolean(config.defaultRelayOnly);
}

export function shouldAutoConnectOnBoot(local: TrysteroLocalSettings): boolean {
  return local.autoConnect === true;
}

export function canConnectWithPrivacySettings(params: {
  relayOnly: boolean;
  hasAnyTurnConfigured: boolean;
}): { allowed: boolean; reason?: string } {
  if (params.relayOnly && !params.hasAnyTurnConfigured) {
    return {
      allowed: false,
      reason:
        "IP-Privacy Relay Mode requires a TURN server. Add a BYO TURN server or credentials URL before connecting so your IP is never exposed.",
    };
  }
  return { allowed: true };
}

export function buildJoinRoomOptions(params: {
  relays: string[];
  turnServers: TurnServerItem[];
  relayOnly: boolean;
}): JoinRoomConfig {
  const { relays, turnServers, relayOnly } = params;
  const cfg: JoinRoomConfig = {
    appId: MODULETH_TRYSTERO_APP_ID,
    identity: "none",
    relayConfig: {
      urls: relays,
      warnOnRelayFailure: false,
    },
  };
  if (turnServers.length > 0) {
    cfg.turnConfig = turnServers;
  }
  if (relayOnly) {
    cfg.rtcConfig = {
      iceTransportPolicy: "relay",
      iceServers: [],
    };
  }
  return cfg;
}

export type TransportPillTone = "offline" | "waiting" | "ok" | "warn" | "error";

export interface TransportPillPresentation {
  tone: TransportPillTone;
  dotColor: string;
  label: string;
}

export function resolveTransportPillPresentation(status: {
  state: string;
  peerIds: readonly string[];
  openRelayCount: number;
  lastError?: string;
}): TransportPillPresentation {
  const isGated = status.state === "gated";
  const peerCount = status.peerIds.length;
  const hasError = Boolean(status.lastError && status.lastError.trim());

  const label = isGated
    ? "Offline · Join P2P"
    : status.state === "reconnecting"
    ? "Reconnecting…"
    : peerCount === 1
    ? "1 Peer"
    : `${peerCount} Peers`;

  if (isGated) {
    return { tone: "offline", dotColor: "#8b95ab", label };
  }
  if (status.state === "error") {
    return { tone: "error", dotColor: "#ff6b6b", label };
  }
  if (peerCount > 0) {
    return { tone: "ok", dotColor: "#4ade80", label };
  }
  if (hasError || status.openRelayCount === 0) {
    return { tone: "warn", dotColor: "#f59e0b", label };
  }
  return { tone: "waiting", dotColor: "#60a5fa", label };
}
