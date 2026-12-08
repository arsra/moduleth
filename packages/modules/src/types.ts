import type { CleanupFn } from "@moduleth/core";
import type { DataPayload, Room } from "trystero";

export interface TurnServerItem {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface TrysteroConfig {
  /** Owner-configured Nostr signaling relay URLs (wss:// or ws://) */
  relays?: string[];
  /** Maximum number of default Nostr relays to connect to concurrently (default 3) */
  maxRelays?: number;
  /** Maximum consecutive failed attempts per relay before pausing retries (default 3) */
  maxRelayRetries?: number;
  /** Minimum cooldown in milliseconds between connection attempts to the same relay (default 15000) */
  minRelayRetryMs?: number;
  /** Optional HTTPS endpoint returning short-lived TURN credentials ({ iceServers } or TurnServerItem) */
  turnCredentialsUrl?: string;
  /** Optional static public TURN servers configured on-chain */
  turnServers?: TurnServerItem[];
  /** Default WebRTC iceTransportPolicy="relay" IP-privacy toggle when TURN is configured */
  defaultRelayOnly?: boolean;
}

export interface TrysteroLocalSettings {
  /** Per-user localStorage Nostr relay overrides (wss:// or ws://) */
  customRelays: string[];
  /** Per-user localStorage BYO TURN servers (never sent on-chain) */
  turnServers: TurnServerItem[];
  /** Optional per-user TURN credentials endpoint override */
  turnCredentialsUrl?: string;
  /** Strict WebRTC relay-only mode (iceTransportPolicy: "relay") to hide host/STUN IPs from peers */
  relayOnly?: boolean;
  /** Per-origin user opt-in to auto-connect on future visits without showing the gate */
  autoConnect?: boolean;
}

export type RelaySource = "local" | "on-chain" | "default";

export interface TransportStatus {
  state: "gated" | "connecting" | "ready" | "reconnecting" | "error";
  roomId: string;
  selfPeerId: string;
  peerIds: string[];
  relays: string[];
  openRelayCount: number;
  trippedRelayCount?: number;
  relaySource: RelaySource;
  relayOnly: boolean;
  hasTurn: boolean;
  turnSourceSummary: string;
  lastError?: string;
}

export interface TransportChannel<T extends DataPayload = DataPayload> {
  readonly name: string;
  send(data: T, targetPeers?: string | string[]): Promise<void>;
  onReceive(handler: (data: T, peerId: string) => void): CleanupFn;
}

export interface TransportService {
  readonly roomId: string;
  getSelfPeerId(): string;
  getPeers(): string[];
  getStatus(): TransportStatus;
  getRoom(): Room | null;
  getLocalSettings(): TrysteroLocalSettings;
  updateLocalSettings(
    next: Partial<TrysteroLocalSettings>,
    opts?: { connect?: boolean }
  ): Promise<void>;
  resetLocalSettings(): Promise<void>;
  enterRoom(): Promise<void>;
  leaveRoom(): Promise<void>;
  openGateModal(): void;
  reconnect(): Promise<void>;
  onStatusChange(cb: (status: TransportStatus) => void): CleanupFn;
  onPeerJoin(cb: (peerId: string) => void): CleanupFn;
  onPeerLeave(cb: (peerId: string) => void): CleanupFn;
  createChannel<T extends DataPayload = DataPayload>(name: string): TransportChannel<T>;
}

export type CrdtChangeSource = "local" | "remote" | "storage" | "tab";

export type CrdtWritePolicy = "anyone" | "wallet-required" | "owner-only";

export interface CrdtStoredChunk {
  key: string;
  kind: "snapshot" | "incremental";
  binary: Uint8Array;
}

export interface CrdtPersistenceAdapter {
  load(docId: string): Promise<Uint8Array | null>;
  save(docId: string, binary: Uint8Array): Promise<void>;
  clear(docId: string): Promise<void>;
  loadChunks?(docId: string): Promise<CrdtStoredChunk[]>;
  saveIncrementalChunk?(
    docId: string,
    chunkKey: string,
    binary: Uint8Array
  ): Promise<void>;
  compactChunks?(
    docId: string,
    snapshotKey: string,
    snapshotBinary: Uint8Array,
    replacedKeys: readonly string[]
  ): Promise<void>;
  loadMeta?(key: string): Promise<string | null>;
  saveMeta?(key: string, value: string): Promise<void>;
  clearMeta?(key: string): Promise<void>;
}

export interface CrdtDocSyncStatus {
  docId: string;
  peerCount: number;
  syncedPeerIds: string[];
  persistedBytes: number;
  lastUpdatedAt: number | null;
  writePolicy: CrdtWritePolicy;
}

export interface OpenCrdtDocumentOptions<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  /**
   * Pre-serialized initial Automerge document bytes (Automerge Cookbook shared-ancestry pattern).
   * Required whenever offline peers collaborate on nested maps, lists, or collaborative text.
   */
  genesisBytes?: Uint8Array;
  /**
   * Optional deterministic pre-serialized Automerge change arrays applied idempotently after genesis/load
   * (Automerge Cookbook schema migration pattern so mixed v1/v2 peers preserve shared root ancestry).
   */
  migrations?: readonly Uint8Array[];
  /**
   * Optional single-peer fallback initializer run only when no persisted snapshot or `genesisBytes` exists.
   */
  init?: (draft: T) => void;
  /**
   * Optional structural validator run before accepting remote sync mutations.
   */
  validator?: (doc: T) => boolean;
  /**
   * Wire-level P2P write authorization policy enforced on inbound sync mutations (default: "anyone").
   */
  writePolicy?: CrdtWritePolicy;
  persistence?: "indexeddb" | "memory";
}

export interface CrdtDocHandle<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly docId: string;
  getDoc(): T;
  getHeads(): string[];
  change(mutator: (draft: T) => void, message?: string): T;
  subscribe(
    listener: (doc: T, meta: { source: CrdtChangeSource }) => void
  ): CleanupFn;
  getSyncStatus(): CrdtDocSyncStatus;
  syncNow(targetPeerId?: string): Promise<void>;
  flushPersistence(): Promise<void>;
  clearLocalSnapshot(): Promise<void>;
  destroy(): void;
}

export interface AutomergeConfig {
  persistence?: "indexeddb" | "memory";
}

export interface CrdtServiceStatus {
  wasmReady: boolean;
  openDocIds: string[];
  connectedPeers: number;
  persistenceMode: "indexeddb" | "memory";
  lastError?: string;
}

export interface CrdtService {
  ensureReady(): Promise<void>;
  openDocument<T extends Record<string, unknown> = Record<string, unknown>>(
    docId: string,
    opts?: OpenCrdtDocumentOptions<T>
  ): Promise<CrdtDocHandle<T>>;
  getStatus(): CrdtServiceStatus;
  onStatusChange(cb: (status: CrdtServiceStatus) => void): CleanupFn;
  destroy(): void;
}

export interface RpcConfig {
  rpcUrls?: string[];
  timeoutMs?: number;
  showHeaderWidget?: boolean;
}

export interface RpcStatus {
  chainId: number;
  endpoints: string[];
  activeEndpoint: string | null;
  customRpcUrl: string;
  strictCustomOnly: boolean;
  source: "local" | "on-chain" | "default";
  healthy: boolean;
  latencyMs?: number;
  lastError?: string;
}

export interface RpcService {
  readonly chainId: number;
  request<T = unknown>(
    method: string,
    params?: unknown[],
    opts?: { chainId?: number }
  ): Promise<T>;
  ethCall(
    call: { to: string; data: string; from?: string },
    blockTag?: string,
    chainId?: number
  ): Promise<string>;
  getBlockNumber(chainId?: number): Promise<bigint>;
  getStatus(): RpcStatus;
  setCustomRpc(url: string, strictCustomOnly?: boolean): Promise<void>;
  clearCustomRpc(): Promise<void>;
  probe(): Promise<RpcStatus>;
  onStatusChange(cb: (status: RpcStatus) => void): CleanupFn;
}

export interface ConfigPropertySchema {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  title?: string;
  description?: string;
  enum?: Array<string | number | boolean>;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  items?: { type?: string };
}

export interface ModuleManifest {
  id: string;
  version: number;
  label: string;
  description?: string;
  configSchema?: {
    type: "object";
    properties?: Record<string, ConfigPropertySchema>;
    required?: string[];
  };
}
