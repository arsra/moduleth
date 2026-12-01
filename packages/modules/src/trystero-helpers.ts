import type { JoinRoomConfig } from "trystero";
import type {
  RelaySource,
  TrysteroConfig,
  TrysteroLocalSettings,
  TurnServerItem,
} from "./types.ts";

export const MODULETH_TRYSTERO_APP_ID = "moduleth-v1";

export function computeDeterministicRoomId(
  chainId: number,
  appAddress: string
): string {
  return `moduleth:${chainId}:${appAddress.toLowerCase()}`;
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
  fallbackDefaults: readonly string[]
): { relays: string[]; source: RelaySource } {
  const localRelays = normalizeRelayUrls(local.customRelays);
  if (localRelays.length > 0) {
    return { relays: localRelays, source: "local" };
  }
  const ownerRelays = normalizeRelayUrls(config.relays);
  if (ownerRelays.length > 0) {
    return { relays: ownerRelays, source: "on-chain" };
  }
  return { relays: [...fallbackDefaults], source: "default" };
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
