import type { CleanupFn } from "@moduleth/core";
import type { RpcConfig, RpcService, RpcStatus } from "./types.ts";

export const DEFAULT_PUBLIC_RPC_POOLS: Record<number, string[]> = {
  31337: ["http://127.0.0.1:8545"],
  8453: [
    "https://base-rpc.publicnode.com",
    "https://base.drpc.org",
    "https://1rpc.io/base",
    "https://mainnet.base.org",
  ],
  84532: [
    "https://base-sepolia-rpc.publicnode.com",
    "https://base-sepolia.drpc.org",
    "https://sepolia.base.org",
  ],
  1: [
    "https://ethereum-rpc.publicnode.com",
    "https://eth.drpc.org",
    "https://1rpc.io/eth",
  ],
  11155111: [
    "https://ethereum-sepolia-rpc.publicnode.com",
    "https://sepolia.drpc.org",
  ],
};

export interface RpcStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class RpcExecutionError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(message: string, code: number, data?: unknown) {
    super(message);
    this.name = "RpcExecutionError";
    this.code = code;
    this.data = data;
  }
}

export function normalizeRpcUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isHttps = parsed.protocol === "https:";
    const isLocalHttp =
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
    if (!isHttps && !isLocalHttp) return null;
    return trimmed.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function normalizeRpcUrlList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = normalizeRpcUrl(item);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function resolveRpcEndpointPool(opts: {
  chainId: number;
  customRpcUrl?: string | null;
  strictCustomOnly?: boolean;
  ownerRpcUrls?: unknown;
  defaultPools?: Record<number, string[]>;
}): { endpoints: string[]; source: "local" | "on-chain" | "default" } {
  const custom = normalizeRpcUrl(opts.customRpcUrl);
  const ownerList = normalizeRpcUrlList(opts.ownerRpcUrls);
  const defaults = (opts.defaultPools ?? DEFAULT_PUBLIC_RPC_POOLS)[opts.chainId] ?? [];

  if (custom && opts.strictCustomOnly) {
    return { endpoints: [custom], source: "local" };
  }

  const seen = new Set<string>();
  const merged: string[] = [];
  for (const u of [
    ...(custom ? [custom] : []),
    ...ownerList,
    ...defaults,
  ]) {
    const clean = normalizeRpcUrl(u);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      merged.push(clean);
    }
  }

  const source: "local" | "on-chain" | "default" = custom
    ? "local"
    : ownerList.length > 0
    ? "on-chain"
    : "default";

  return { endpoints: merged, source };
}

function isDeterministicExecutionRevert(errObj: {
  code?: number;
  message?: string;
}): boolean {
  if (errObj.code === 3) return true;
  const msg = (errObj.message || "").toLowerCase();
  return (
    msg.includes("execution reverted") ||
    msg.includes("vm exception") ||
    msg.includes("custom error")
  );
}

interface SavedRpcPrefs {
  customRpcUrl: string;
  strictCustomOnly: boolean;
}

function settingsKey(chainId: number): string {
  return `moduleth:rpc-settings:${chainId}`;
}

/** Shared key also read/written by ModulethRenderer's standalone ERC-8244 inline loader */
function legacyRpcKey(chainId: number): string {
  return `moduleth:rpc:${chainId}`;
}

function loadSavedPrefs(
  chainId: number,
  storage?: RpcStorageLike | null,
  queryRpc?: string | null
): SavedRpcPrefs {
  const fromQuery = normalizeRpcUrl(queryRpc);
  try {
    const rawSettings = storage?.getItem(settingsKey(chainId));
    if (rawSettings) {
      const parsed = JSON.parse(rawSettings) as Partial<SavedRpcPrefs>;
      const custom = normalizeRpcUrl(parsed.customRpcUrl) || fromQuery || "";
      return {
        customRpcUrl: custom,
        strictCustomOnly: Boolean(parsed.strictCustomOnly),
      };
    }
    const legacy = normalizeRpcUrl(storage?.getItem(legacyRpcKey(chainId)));
    return {
      customRpcUrl: fromQuery || legacy || "",
      strictCustomOnly: false,
    };
  } catch {
    return {
      customRpcUrl: fromQuery || "",
      strictCustomOnly: false,
    };
  }
}

function savePrefs(
  chainId: number,
  prefs: SavedRpcPrefs,
  storage?: RpcStorageLike | null
): void {
  if (!storage) return;
  try {
    if (!prefs.customRpcUrl && !prefs.strictCustomOnly) {
      storage.removeItem(settingsKey(chainId));
      storage.removeItem(legacyRpcKey(chainId));
      return;
    }
    storage.setItem(settingsKey(chainId), JSON.stringify(prefs));
    if (prefs.customRpcUrl) {
      storage.setItem(legacyRpcKey(chainId), prefs.customRpcUrl);
    } else {
      storage.removeItem(legacyRpcKey(chainId));
    }
  } catch {}
}

export function createRpcService(opts: {
  chainId: number;
  config?: RpcConfig;
  fetchImpl?: typeof fetch;
  storage?: RpcStorageLike | null;
  queryRpc?: string | null;
  defaultPools?: Record<number, string[]>;
}): RpcService {
  const fetchFn =
    opts.fetchImpl ??
    (typeof fetch !== "undefined" ? fetch.bind(globalThis) : undefined);
  const storage =
    opts.storage !== undefined
      ? opts.storage
      : typeof localStorage !== "undefined"
      ? localStorage
      : null;
  const queryRpc =
    opts.queryRpc !== undefined
      ? opts.queryRpc
      : typeof location !== "undefined"
      ? new URLSearchParams(location.search).get("rpc")
      : null;

  const timeoutMs = Math.min(
    30_000,
    Math.max(1_000, Number(opts.config?.timeoutMs) || 6_000)
  );

  let prefs = loadSavedPrefs(opts.chainId, storage, queryRpc);
  let rrCursor = 0;
  let rpcReqId = 1;
  let activeEndpoint: string | null = null;
  let healthy = false;
  let latencyMs: number | undefined;
  let lastError: string | undefined;
  const listeners = new Set<(st: RpcStatus) => void>();

  function computePool(targetChainId: number) {
    const isHomeChain = targetChainId === opts.chainId;
    return resolveRpcEndpointPool({
      chainId: targetChainId,
      customRpcUrl: isHomeChain ? prefs.customRpcUrl : null,
      strictCustomOnly: isHomeChain ? prefs.strictCustomOnly : false,
      ownerRpcUrls: isHomeChain ? opts.config?.rpcUrls : undefined,
      defaultPools: opts.defaultPools,
    });
  }

  function getStatus(): RpcStatus {
    const { endpoints, source } = computePool(opts.chainId);
    return {
      chainId: opts.chainId,
      endpoints,
      activeEndpoint,
      customRpcUrl: prefs.customRpcUrl,
      strictCustomOnly: prefs.strictCustomOnly,
      source,
      healthy,
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(lastError ? { lastError } : {}),
    };
  }

  function emitStatus() {
    const st = getStatus();
    for (const cb of listeners) {
      try {
        cb(st);
      } catch {}
    }
  }

  async function callSingleEndpoint<T>(
    url: string,
    method: string,
    params: unknown[]
  ): Promise<{ result: T; elapsedMs: number }> {
    if (!fetchFn) {
      throw new Error("Global fetch unavailable for JSON-RPC");
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const t0 = Date.now();
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: rpcReqId++,
          method,
          params,
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${url}`);
      }
      const json = (await res.json()) as {
        result?: T;
        error?: { code?: number; message?: string; data?: unknown };
      };
      if (json.error) {
        if (isDeterministicExecutionRevert(json.error)) {
          throw new RpcExecutionError(
            json.error.message || "Execution reverted",
            json.error.code ?? 3,
            json.error.data
          );
        }
        throw new Error(json.error.message || `RPC error from ${url}`);
      }
      if (!("result" in json)) {
        throw new Error(`Malformed JSON-RPC response from ${url}`);
      }
      return { result: json.result as T, elapsedMs: Date.now() - t0 };
    } finally {
      clearTimeout(timer);
    }
  }

  async function request<T = unknown>(
    method: string,
    params: unknown[] = [],
    reqOpts?: { chainId?: number }
  ): Promise<T> {
    const targetChain = reqOpts?.chainId ?? opts.chainId;
    const { endpoints } = computePool(targetChain);
    if (endpoints.length === 0) {
      const err = `No JSON-RPC endpoints configured for chain #${targetChain}`;
      if (targetChain === opts.chainId) {
        healthy = false;
        lastError = err;
        emitStatus();
      }
      throw new Error(err);
    }

    // If user pinned a custom RPC URL on home chain, try it first; otherwise rotate round-robin
    const hasPinnedFirst =
      targetChain === opts.chainId && Boolean(prefs.customRpcUrl);
    const startIdx = hasPinnedFirst ? 0 : rrCursor++ % endpoints.length;

    let lastFailure: Error | null = null;
    for (let i = 0; i < endpoints.length; i++) {
      const idx = (startIdx + i) % endpoints.length;
      const candidate = endpoints[idx];
      try {
        const { result, elapsedMs } = await callSingleEndpoint<T>(
          candidate,
          method,
          params
        );
        if (targetChain === opts.chainId) {
          activeEndpoint = candidate;
          healthy = true;
          latencyMs = elapsedMs;
          lastError = undefined;
          emitStatus();
        }
        return result;
      } catch (err) {
        if (err instanceof RpcExecutionError) {
          throw err;
        }
        lastFailure = err as Error;
        // Advance round-robin cursor past the failing node
        if (!hasPinnedFirst) {
          rrCursor = idx + 1;
        }
      }
    }

    const finalMsg =
      lastFailure?.message || `All JSON-RPC endpoints failed for #${targetChain}`;
    if (targetChain === opts.chainId) {
      healthy = false;
      lastError = finalMsg;
      emitStatus();
    }
    throw new Error(finalMsg);
  }

  return {
    chainId: opts.chainId,
    request,
    async ethCall(call, blockTag = "latest", chainId) {
      return request<string>("eth_call", [call, blockTag], { chainId });
    },
    async getBlockNumber(chainId) {
      const hex = await request<string>("eth_blockNumber", [], { chainId });
      return BigInt(hex);
    },
    getStatus,
    async setCustomRpc(url: string, strictCustomOnly = false) {
      const trimmed = url.trim();
      if (!trimmed) {
        await this.clearCustomRpc();
        return;
      }
      const normalized = normalizeRpcUrl(trimmed);
      if (!normalized) {
        throw new Error(
          "Invalid RPC URL (must be https:// or http://127.0.0.1 / http://localhost)"
        );
      }

      // Verify target chainId matches app chainId before persisting
      const { result: chainHex, elapsedMs } = await callSingleEndpoint<string>(
        normalized,
        "eth_chainId",
        []
      );
      const remoteChainId = Number.parseInt(chainHex, 16);
      if (remoteChainId !== opts.chainId) {
        throw new Error(
          `RPC chainId mismatch: expected #${opts.chainId}, got #${remoteChainId}`
        );
      }

      prefs = {
        customRpcUrl: normalized,
        strictCustomOnly: Boolean(strictCustomOnly),
      };
      savePrefs(opts.chainId, prefs, storage);
      activeEndpoint = normalized;
      healthy = true;
      latencyMs = elapsedMs;
      lastError = undefined;
      emitStatus();
    },
    async clearCustomRpc() {
      prefs = { customRpcUrl: "", strictCustomOnly: false };
      savePrefs(opts.chainId, prefs, storage);
      activeEndpoint = null;
      lastError = undefined;
      emitStatus();
      void this.probe();
    },
    async probe() {
      try {
        const chainHex = await request<string>("eth_chainId", []);
        const remoteId = Number.parseInt(chainHex, 16);
        if (remoteId !== opts.chainId) {
          healthy = false;
          lastError = `Unexpected chainId #${remoteId}`;
          emitStatus();
        }
      } catch {}
      return getStatus();
    },
    onStatusChange(cb): CleanupFn {
      listeners.add(cb);
      cb(getStatus());
      return () => listeners.delete(cb);
    },
  };
}
