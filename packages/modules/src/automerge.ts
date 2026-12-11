import * as Automerge from "@automerge/automerge/slim";
import type {
  AppContext,
  CleanupFn,
  IdentityService,
  ModuleDefinition,
  SignedEnvelope,
} from "@moduleth/core";
import type {
  AutomergeConfig,
  CrdtChangeSource,
  CrdtDocHandle,
  CrdtDocSyncStatus,
  CrdtPersistenceAdapter,
  CrdtService,
  CrdtServiceStatus,
  CrdtStoredChunk,
  CrdtWritePolicy,
  OpenCrdtDocumentOptions,
  TransportService,
} from "./types.ts";

export const AUTOMERGE_WASM_ROUTE = "vendor/automerge@3.wasm";
export const AUTOMERGE_WASM_GATEWAY_URL = `./${AUTOMERGE_WASM_ROUTE}`;
export const AUTOMERGE_WASM_VERSION = "3.5.0";
export const AUTOMERGE_WASM_SHA256 =
  "2a613b3ba557689889eadd66a54732223859be0f9a45b933d1512d8f2686367a";
export const AUTOMERGE_WASM_CDN_URLS: readonly string[] = [
  `https://cdn.jsdelivr.net/npm/@automerge/automerge@${AUTOMERGE_WASM_VERSION}/dist/automerge.wasm`,
  `https://unpkg.com/@automerge/automerge@${AUTOMERGE_WASM_VERSION}/dist/automerge.wasm`,
];

export const MAX_CRDT_FRAME_BYTES = 4 * 1024 * 1024;
const COMPACT_INCREMENTAL_THRESHOLD = 24;
const MAX_PENDING_UNAUTHED_FRAMES = 4;
const MAX_OWNER_STAGE_ROUNDS = 8;

const SYNC_CHANNEL_NAME = "am-sync";
const OP_SYNC = 0x01;
const OP_HELLO = 0x02;
const OP_AUTH = 0x03;
const OP_ATTEST = 0x04;
const MAX_SYNC_STALL_RECOVERIES = 3;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface ModulethBlobWindow {
  __MODULETH_BLOB_ASSETS__?: Record<string, string>;
}

export interface PeerAuthPayload {
  kind: "crdt-peer-auth";
  roomId: string;
  peerId: string;
}

export interface OwnerHeadsAttestationPayload {
  kind: "crdt-owner-heads";
  docId: string;
  heads: string[];
}

export interface BroadcastChannelLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onmessage: ((ev: any) => unknown) | null;
  postMessage(message: unknown): void;
  close(): void;
}

interface TabBroadcastMessage {
  tabId: string;
  type: "delta" | "hello" | "snapshot";
  docId: string;
  bytes?: Uint8Array;
}

/**
 * Resolves the ordered list of Automerge WASM URLs to try:
 * 1. Standalone ERC-8244 `html()` with on-chain WASM: `blob:` URL first, then pinned CDN mirrors.
 * 2. Standalone ERC-8244 `html()` in CDN-WASM mode (no WASM in blob map): pinned CDN mirrors directly.
 * 3. ERC-5219 Gateway mode: relative `./vendor/automerge@3.wasm` first, falling back to pinned CDN mirrors on 404.
 */
export function resolveAutomergeWasmCandidates(
  win?: ModulethBlobWindow,
  cdnUrls: readonly string[] = AUTOMERGE_WASM_CDN_URLS
): string[] {
  const target =
    win ??
    (typeof window !== "undefined"
      ? (window as unknown as ModulethBlobWindow)
      : undefined);
  const blobMap = target?.__MODULETH_BLOB_ASSETS__;
  if (blobMap && typeof blobMap === "object") {
    const blobUrl = blobMap[AUTOMERGE_WASM_ROUTE];
    if (typeof blobUrl === "string" && blobUrl.length > 0) {
      return [blobUrl, ...cdnUrls];
    }
    return [...cdnUrls];
  }
  return [AUTOMERGE_WASM_GATEWAY_URL, ...cdnUrls];
}

export function resolveAutomergeWasmUrl(win?: ModulethBlobWindow): string {
  return resolveAutomergeWasmCandidates(win)[0];
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  const view = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < view.length; i++) {
    out += view[i].toString(16).padStart(2, "0");
  }
  return out;
}

export async function fetchVerifiedAutomergeWasmBytes(opts?: {
  win?: ModulethBlobWindow;
  fetchImpl?: typeof fetch;
  cdnUrls?: readonly string[];
  expectedSha256?: string;
}): Promise<{ bytes: Uint8Array; url: string }> {
  const fetchFn =
    opts?.fetchImpl ??
    (typeof fetch !== "undefined" ? fetch.bind(globalThis) : undefined);
  if (!fetchFn) {
    throw new Error("Global fetch unavailable to load Automerge WASM");
  }
  const expected = (opts?.expectedSha256 ?? AUTOMERGE_WASM_SHA256).toLowerCase();
  const candidates = resolveAutomergeWasmCandidates(opts?.win, opts?.cdnUrls);
  let lastErr: Error | null = null;

  for (const url of candidates) {
    try {
      const res = await fetchFn(url);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${url}`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (
        bytes.byteLength < 8 ||
        bytes[0] !== 0x00 ||
        bytes[1] !== 0x61 ||
        bytes[2] !== 0x73 ||
        bytes[3] !== 0x6d
      ) {
        throw new Error(`Invalid WASM magic header from ${url}`);
      }
      const actualSha = await computeSha256Hex(bytes);
      if (actualSha !== expected) {
        throw new Error(
          `Automerge WASM SHA-256 mismatch from ${url} (expected ${expected.slice(
            0,
            12
          )}…, got ${actualSha.slice(0, 12)}…)`
        );
      }
      return { bytes, url };
    } catch (err) {
      lastErr = err as Error;
    }
  }

  throw lastErr ?? new Error("All Automerge WASM sources failed");
}

let wasmInitPromise: Promise<void> | null = null;

export async function ensureAutomergeWasm(
  wasmInput?: string | Uint8Array
): Promise<void> {
  if (Automerge.isWasmInitialized()) return;
  if (!wasmInitPromise) {
    wasmInitPromise = (async () => {
      if (wasmInput !== undefined) {
        await Automerge.initializeWasm(wasmInput);
        return;
      }
      const { bytes } = await fetchVerifiedAutomergeWasmBytes();
      await Automerge.initializeWasm(bytes);
    })().catch((err) => {
      wasmInitPromise = null;
      throw err;
    });
  }
  await wasmInitPromise;
}

export type DecodedCrdtFrame =
  | { type: "sync"; docId: string; payload: Uint8Array }
  | { type: "hello"; docId: string }
  | { type: "auth"; envelope: SignedEnvelope<PeerAuthPayload> }
  | {
      type: "attest";
      docId: string;
      envelope: SignedEnvelope<OwnerHeadsAttestationPayload>;
    };

export function normalizeBinaryPayload(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

export function encodeCrdtSyncFrame(
  docId: string,
  syncMessage: Uint8Array
): Uint8Array {
  const idBytes = textEncoder.encode(docId);
  if (idBytes.length === 0 || idBytes.length > 200) {
    throw new Error(`Invalid CRDT docId length: ${docId}`);
  }
  const out = new Uint8Array(2 + idBytes.length + syncMessage.byteLength);
  out[0] = OP_SYNC;
  out[1] = idBytes.length;
  out.set(idBytes, 2);
  out.set(syncMessage, 2 + idBytes.length);
  return out;
}

export function encodeCrdtHelloFrame(docId: string): Uint8Array {
  const idBytes = textEncoder.encode(docId);
  if (idBytes.length === 0 || idBytes.length > 200) {
    throw new Error(`Invalid CRDT docId length: ${docId}`);
  }
  const out = new Uint8Array(2 + idBytes.length);
  out[0] = OP_HELLO;
  out[1] = idBytes.length;
  out.set(idBytes, 2);
  return out;
}

export function encodeCrdtAuthFrame(
  envelope: SignedEnvelope<PeerAuthPayload>
): Uint8Array {
  const jsonBytes = textEncoder.encode(JSON.stringify(envelope));
  const out = new Uint8Array(1 + jsonBytes.byteLength);
  out[0] = OP_AUTH;
  out.set(jsonBytes, 1);
  return out;
}

export function encodeCrdtAttestFrame(
  docId: string,
  envelope: SignedEnvelope<OwnerHeadsAttestationPayload>
): Uint8Array {
  const idBytes = textEncoder.encode(docId);
  if (idBytes.length === 0 || idBytes.length > 200) {
    throw new Error(`Invalid CRDT docId length: ${docId}`);
  }
  const jsonBytes = textEncoder.encode(JSON.stringify(envelope));
  const out = new Uint8Array(2 + idBytes.length + jsonBytes.byteLength);
  out[0] = OP_ATTEST;
  out[1] = idBytes.length;
  out.set(idBytes, 2);
  out.set(jsonBytes, 2 + idBytes.length);
  return out;
}

export function decodeCrdtFrame(raw: unknown): DecodedCrdtFrame | null {
  const bytes = normalizeBinaryPayload(raw);
  if (!bytes || bytes.byteLength < 3 || bytes.byteLength > MAX_CRDT_FRAME_BYTES) {
    return null;
  }
  const op = bytes[0];
  if (op === OP_AUTH) {
    try {
      const json = textDecoder.decode(bytes.subarray(1));
      const envelope = JSON.parse(json) as SignedEnvelope<PeerAuthPayload>;
      if (!envelope || typeof envelope !== "object" || !envelope.payload) {
        return null;
      }
      return { type: "auth", envelope };
    } catch {
      return null;
    }
  }

  const idLen = bytes[1];
  if (idLen === 0 || bytes.byteLength < 2 + idLen) return null;
  const docId = textDecoder.decode(bytes.subarray(2, 2 + idLen));
  if (op === OP_HELLO) {
    return { type: "hello", docId };
  }
  if (op === OP_SYNC) {
    const payload = bytes.subarray(2 + idLen);
    if (payload.byteLength === 0) return null;
    return { type: "sync", docId, payload };
  }
  if (op === OP_ATTEST) {
    const payload = bytes.subarray(2 + idLen);
    if (payload.byteLength === 0) return null;
    try {
      const envelope = JSON.parse(
        textDecoder.decode(payload)
      ) as SignedEnvelope<OwnerHeadsAttestationPayload>;
      if (!envelope || typeof envelope !== "object" || !envelope.payload) {
        return null;
      }
      return { type: "attest", docId, envelope };
    } catch {
      return null;
    }
  }
  return null;
}

function randomHexId(byteLen = 6): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function createMemoryCrdtPersistence(): CrdtPersistenceAdapter {
  const legacyMap = new Map<string, Uint8Array>();
  const chunkStore = new Map<
    string,
    { docId: string; kind: "snapshot" | "incremental"; binary: Uint8Array }
  >();
  const metaStore = new Map<string, string>();

  return {
    async load(docId) {
      const found = legacyMap.get(docId);
      if (found) return new Uint8Array(found);
      for (const row of chunkStore.values()) {
        if (row.docId === docId) {
          return new Uint8Array(row.binary);
        }
      }
      return null;
    },
    async save(docId, binary) {
      legacyMap.set(docId, new Uint8Array(binary));
    },
    async clear(docId) {
      legacyMap.delete(docId);
      for (const [k, row] of Array.from(chunkStore.entries())) {
        if (row.docId === docId) {
          chunkStore.delete(k);
        }
      }
      metaStore.delete(`attest:${docId}`);
    },
    async loadChunks(docId) {
      const out: CrdtStoredChunk[] = [];
      const legacy = legacyMap.get(docId);
      if (legacy) {
        out.push({
          key: `${docId}:legacy`,
          kind: "snapshot",
          binary: new Uint8Array(legacy),
        });
      }
      for (const [key, row] of chunkStore.entries()) {
        if (row.docId === docId) {
          out.push({
            key,
            kind: row.kind,
            binary: new Uint8Array(row.binary),
          });
        }
      }
      return out;
    },
    async saveIncrementalChunk(docId, chunkKey, binary) {
      chunkStore.set(chunkKey, {
        docId,
        kind: "incremental",
        binary: new Uint8Array(binary),
      });
    },
    async compactChunks(docId, snapshotKey, snapshotBinary, replacedKeys) {
      chunkStore.set(snapshotKey, {
        docId,
        kind: "snapshot",
        binary: new Uint8Array(snapshotBinary),
      });
      legacyMap.delete(docId);
      for (const oldKey of replacedKeys) {
        if (oldKey !== snapshotKey) {
          chunkStore.delete(oldKey);
        }
      }
    },
    async loadMeta(key) {
      return metaStore.get(key) ?? null;
    },
    async saveMeta(key, value) {
      metaStore.set(key, value);
    },
    async clearMeta(key) {
      metaStore.delete(key);
    },
  };
}

/**
 * Multi-tab-safe IndexedDB CRDT storage modeled after Automerge's chunked storage engine:
 * - Caches a single `IDBDatabase` handle per instance instead of opening/closing per operation.
 * - Appends incremental Automerge changes under unique chunk keys (`[docId, heads, nonce]`)
 *   so two concurrent offline tabs never overwrite each other's edits.
 * - Periodically compacts into a head-keyed snapshot while deleting *only* the exact chunk keys
 *   already merged into that snapshot.
 */
export function createIndexedDbCrdtPersistence(
  dbName: string
): CrdtPersistenceAdapter {
  const chunkStoreName = "chunks";
  const metaStoreName = "meta";
  let dbPromise: Promise<IDBDatabase | null> | null = null;

  function getDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    if (!dbPromise) {
      dbPromise = new Promise((resolve) => {
        try {
          const req = indexedDB.open(dbName, 2);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (db.objectStoreNames.contains("snapshots")) {
              db.deleteObjectStore("snapshots");
            }
            if (!db.objectStoreNames.contains(chunkStoreName)) {
              const store = db.createObjectStore(chunkStoreName, {
                keyPath: "key",
              });
              store.createIndex("byDocId", "docId", { unique: false });
            }
            if (!db.objectStoreNames.contains(metaStoreName)) {
              db.createObjectStore(metaStoreName, { keyPath: "key" });
            }
          };
          req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => {
              db.close();
              dbPromise = null;
            };
            resolve(db);
          };
          req.onerror = () => {
            dbPromise = null;
            resolve(null);
          };
        } catch {
          dbPromise = null;
          resolve(null);
        }
      });
    }
    return dbPromise;
  }

  interface StoredChunkRow {
    key: string;
    docId: string;
    kind: "snapshot" | "incremental";
    binary: Uint8Array | ArrayBuffer;
    updatedAt: number;
  }

  async function readChunksForDoc(docId: string): Promise<CrdtStoredChunk[]> {
    const db = await getDb();
    if (!db) return [];
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(chunkStoreName, "readonly");
        const idx = tx.objectStore(chunkStoreName).index("byDocId");
        const req = idx.getAll(IDBKeyRange.only(docId));
        req.onsuccess = () => {
          const rows = (req.result as StoredChunkRow[] | undefined) ?? [];
          const out: CrdtStoredChunk[] = [];
          for (const row of rows) {
            const bin = normalizeBinaryPayload(row.binary);
            if (bin && bin.byteLength > 0) {
              out.push({
                key: row.key,
                kind: row.kind === "snapshot" ? "snapshot" : "incremental",
                binary: bin,
              });
            }
          }
          resolve(out);
        };
        req.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    });
  }

  return {
    async load(docId) {
      const chunks = await readChunksForDoc(docId);
      return chunks[0]?.binary ?? null;
    },
    async save(docId, binary) {
      const db = await getDb();
      if (!db) return;
      const copy = new Uint8Array(binary);
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(chunkStoreName, "readwrite");
          tx.objectStore(chunkStoreName).put({
            key: `${docId}:s:${randomHexId(6)}`,
            docId,
            kind: "snapshot",
            binary: copy,
            updatedAt: Date.now(),
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    },
    async clear(docId) {
      const db = await getDb();
      if (!db) return;
      const existing = await readChunksForDoc(docId);
      return new Promise((resolve) => {
        try {
          const stores = db.objectStoreNames.contains(metaStoreName)
            ? [chunkStoreName, metaStoreName]
            : [chunkStoreName];
          const tx = db.transaction(stores, "readwrite");
          const cStore = tx.objectStore(chunkStoreName);
          for (const ch of existing) {
            cStore.delete(ch.key);
          }
          if (stores.includes(metaStoreName)) {
            tx.objectStore(metaStoreName).delete(`attest:${docId}`);
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    },
    loadChunks: readChunksForDoc,
    async saveIncrementalChunk(docId, chunkKey, binary) {
      const db = await getDb();
      if (!db) return;
      const copy = new Uint8Array(binary);
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(chunkStoreName, "readwrite");
          tx.objectStore(chunkStoreName).put({
            key: chunkKey,
            docId,
            kind: "incremental",
            binary: copy,
            updatedAt: Date.now(),
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    },
    async compactChunks(docId, snapshotKey, snapshotBinary, replacedKeys) {
      const db = await getDb();
      if (!db) return;
      const copy = new Uint8Array(snapshotBinary);
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(chunkStoreName, "readwrite");
          const store = tx.objectStore(chunkStoreName);
          store.put({
            key: snapshotKey,
            docId,
            kind: "snapshot",
            binary: copy,
            updatedAt: Date.now(),
          });
          for (const oldKey of replacedKeys) {
            if (oldKey !== snapshotKey) {
              store.delete(oldKey);
            }
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    },
    async loadMeta(key) {
      const db = await getDb();
      if (!db || !db.objectStoreNames.contains(metaStoreName)) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(metaStoreName, "readonly");
          const req = tx.objectStore(metaStoreName).get(key);
          req.onsuccess = () => {
            const row = req.result as { key: string; value: string } | undefined;
            resolve(typeof row?.value === "string" ? row.value : null);
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    },
    async saveMeta(key, value) {
      const db = await getDb();
      if (!db || !db.objectStoreNames.contains(metaStoreName)) return;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(metaStoreName, "readwrite");
          tx.objectStore(metaStoreName).put({ key, value });
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    },
    async clearMeta(key) {
      const db = await getDb();
      if (!db || !db.objectStoreNames.contains(metaStoreName)) return;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(metaStoreName, "readwrite");
          tx.objectStore(metaStoreName).delete(key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    },
  };
}

function headsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function headsSignature(heads: readonly string[]): string {
  return [...heads].sort().join(",");
}

interface InternalDocRecord {
  docId: string;
  handle: CrdtDocHandle<Record<string, unknown>>;
  onSyncFrame: (payload: Uint8Array, peerId: string) => Promise<void>;
  onHelloFrame: (peerId: string) => Promise<void>;
  onAttestFrame: (
    envelope: SignedEnvelope<OwnerHeadsAttestationPayload>,
    peerId: string
  ) => Promise<void>;
  onPeerAuthenticated: (peerId: string, wallet: string) => Promise<void>;
  onTabBroadcast: (msg: TabBroadcastMessage) => void;
  onPeerJoin: (peerId: string) => Promise<void>;
  onPeerLeave: (peerId: string) => void;
  onTransportReady: () => Promise<void>;
  onLocalIdentityChanged: () => Promise<void>;
  destroyInternal: () => void;
}

export const DEFAULT_PERSIST_DEBOUNCE_MS = 300;
export const DEFAULT_SYNC_THROTTLE_MS = 50;

export function createCrdtService(opts: {
  transport: TransportService;
  config?: AutomergeConfig;
  persistence?: CrdtPersistenceAdapter;
  dbKey?: string;
  wasmInput?: string | Uint8Array;
  persistDebounceMs?: number;
  syncThrottleMs?: number;
  identity?: IdentityService;
  appOwner?: string;
  enableBroadcastChannel?: boolean;
  broadcastChannelFactory?: (name: string) => BroadcastChannelLike;
}): CrdtService {
  const persistenceMode: "indexeddb" | "memory" =
    opts.config?.persistence === "memory" ? "memory" : "indexeddb";

  const resolvedDbKey =
    opts.dbKey || `moduleth-crdt:${opts.transport.roomId}`;

  const defaultPersistence: CrdtPersistenceAdapter =
    opts.persistence ??
    (persistenceMode === "memory"
      ? createMemoryCrdtPersistence()
      : createIndexedDbCrdtPersistence(resolvedDbKey));

  const normalizedAppOwner =
    opts.appOwner && opts.appOwner.toLowerCase() !== ZERO_ADDRESS
      ? opts.appOwner.toLowerCase()
      : null;

  const localTabId = randomHexId(8);
  const shouldOpenBroadcast =
    opts.enableBroadcastChannel ??
    (!opts.persistence &&
      persistenceMode === "indexeddb" &&
      typeof window !== "undefined" &&
      typeof BroadcastChannel !== "undefined");

  let tabChannel: BroadcastChannelLike | null = null;
  if (shouldOpenBroadcast) {
    try {
      const factory =
        opts.broadcastChannelFactory ??
        ((name: string) => new BroadcastChannel(name));
      tabChannel = factory(`moduleth-crdt-tab:${resolvedDbKey}`);
    } catch {
      tabChannel = null;
    }
  }

  const openDocs = new Map<string, InternalDocRecord>();
  const pendingDocs = new Map<
    string,
    Promise<CrdtDocHandle<Record<string, unknown>>>
  >();
  const verifiedPeerWallets = new Map<string, string>();
  const statusListeners = new Set<(st: CrdtServiceStatus) => void>();
  const cleanups: CleanupFn[] = [];
  let wasmReady = Automerge.isWasmInitialized();
  let lastError: string | undefined;

  if (tabChannel) {
    tabChannel.onmessage = (ev: { data?: unknown }) => {
      const msg = ev?.data as TabBroadcastMessage | undefined;
      if (!msg || typeof msg !== "object" || msg.tabId === localTabId) return;
      if (typeof msg.docId !== "string") return;
      const rec = openDocs.get(msg.docId);
      rec?.onTabBroadcast(msg);
    };
    cleanups.push(() => {
      try {
        tabChannel?.close();
      } catch {}
      tabChannel = null;
    });
  }

  function buildStatus(): CrdtServiceStatus {
    return {
      wasmReady,
      openDocIds: Array.from(openDocs.keys()),
      connectedPeers: opts.transport.getPeers().length,
      persistenceMode,
      ...(lastError ? { lastError } : {}),
    };
  }

  function emitStatus() {
    const st = buildStatus();
    for (const cb of statusListeners) {
      try {
        cb(st);
      } catch {}
    }
  }

  const syncChannel = opts.transport.createChannel<Uint8Array>(SYNC_CHANNEL_NAME);

  async function sendLocalPeerAuth(targetPeerId?: string): Promise<void> {
    if (!opts.identity?.delegation) return;
    const selfPeerId = opts.transport.getSelfPeerId();
    if (!selfPeerId) return;
    try {
      const env = await opts.identity.signEnvelope<PeerAuthPayload>({
        kind: "crdt-peer-auth",
        roomId: opts.transport.roomId,
        peerId: selfPeerId,
      });
      const frame = encodeCrdtAuthFrame(env);
      if (targetPeerId) {
        await syncChannel.send(frame, targetPeerId);
      } else if (opts.transport.getPeers().length > 0) {
        await syncChannel.send(frame);
      }
    } catch {}
  }

  async function handleIncomingAuth(
    envelope: SignedEnvelope<PeerAuthPayload>,
    peerId: string
  ): Promise<void> {
    if (!opts.identity) return;
    if (
      envelope.payload?.kind !== "crdt-peer-auth" ||
      envelope.payload.peerId !== peerId ||
      envelope.payload.roomId !== opts.transport.roomId
    ) {
      return;
    }
    const verified = await opts.identity.verifyEnvelope(envelope);
    if (!verified.valid || !verified.verifiedWallet) return;
    const walletLower = verified.verifiedWallet.toLowerCase();
    verifiedPeerWallets.set(peerId, walletLower);
    for (const rec of openDocs.values()) {
      await rec.onPeerAuthenticated(peerId, walletLower);
    }
  }

  cleanups.push(
    syncChannel.onReceive((rawFrame, peerId) => {
      const frame = decodeCrdtFrame(rawFrame);
      if (!frame) return;
      if (frame.type === "auth") {
        void handleIncomingAuth(frame.envelope, peerId);
        return;
      }
      const rec = openDocs.get(frame.docId);
      if (!rec) return;
      if (frame.type === "hello") {
        void rec.onHelloFrame(peerId);
      } else if (frame.type === "attest") {
        void rec.onAttestFrame(frame.envelope, peerId);
      } else {
        void rec.onSyncFrame(frame.payload, peerId);
      }
    }),
    opts.transport.onPeerJoin((peerId) => {
      emitStatus();
      void sendLocalPeerAuth(peerId);
      for (const rec of openDocs.values()) {
        void rec.onPeerJoin(peerId);
      }
    }),
    opts.transport.onPeerLeave((peerId) => {
      verifiedPeerWallets.delete(peerId);
      emitStatus();
      for (const rec of openDocs.values()) {
        rec.onPeerLeave(peerId);
      }
    }),
    opts.transport.onStatusChange((st) => {
      emitStatus();
      if (st.state === "ready") {
        void sendLocalPeerAuth();
        for (const rec of openDocs.values()) {
          void rec.onTransportReady();
        }
      }
    })
  );

  if (opts.identity) {
    cleanups.push(
      opts.identity.onChange(() => {
        void sendLocalPeerAuth();
        for (const rec of openDocs.values()) {
          void rec.onLocalIdentityChanged();
        }
      })
    );
  }

  async function ensureReady(): Promise<void> {
    try {
      await ensureAutomergeWasm(opts.wasmInput);
      wasmReady = true;
      lastError = undefined;
      emitStatus();
    } catch (err) {
      lastError = (err as Error).message;
      emitStatus();
      throw err;
    }
  }

  function isLocalWritePermitted(writePolicy: CrdtWritePolicy): boolean {
    if (writePolicy === "anyone") return true;
    const wallet = opts.identity?.delegation?.wallet.toLowerCase();
    if (writePolicy === "wallet-required") {
      return Boolean(wallet);
    }
    return Boolean(wallet && normalizedAppOwner && wallet === normalizedAppOwner);
  }

  async function createDocRecord<T extends Record<string, unknown>>(
    docId: string,
    docOpts?: OpenCrdtDocumentOptions<T>
  ): Promise<CrdtDocHandle<T>> {
    await ensureReady();

    const writePolicy: CrdtWritePolicy = docOpts?.writePolicy ?? "anyone";
    const validator = docOpts?.validator;

    const docPersistence =
      docOpts?.persistence === "memory"
        ? createMemoryCrdtPersistence()
        : defaultPersistence;

    const supportsChunks =
      typeof docPersistence.loadChunks === "function" &&
      typeof docPersistence.saveIncrementalChunk === "function" &&
      typeof docPersistence.compactChunks === "function";

    const knownChunkKeys = new Set<string>();
    let incrementalChunksSinceCompact = 0;
    let persistedBytes = 0;
    let lastUpdatedAt: number | null = null;

    // 1. Load persisted chunks (multi-tab-safe incremental + snapshots) or legacy single snapshot,
    //    using `hasHeads` fast-path so reloads never re-extract & re-apply full history into `genesisDoc`.
    let doc: Automerge.Doc<T>;
    const hasGenesis =
      Boolean(docOpts?.genesisBytes) && docOpts!.genesisBytes!.byteLength > 0;

    let ranFreshFallbackInit = false;

    if (supportsChunks) {
      const storedChunks = await docPersistence.loadChunks!(docId);
      if (hasGenesis) {
        doc = Automerge.load<T>(docOpts!.genesisBytes!);
        for (const ch of storedChunks) {
          try {
            doc = Automerge.loadIncremental(doc, ch.binary);
            knownChunkKeys.add(ch.key);
            persistedBytes += ch.binary.byteLength;
            if (ch.kind === "incremental") incrementalChunksSinceCompact++;
          } catch (err) {
            console.warn(`[automerge:${docId}] Ignored invalid chunk ${ch.key}:`, err);
          }
        }
        if (knownChunkKeys.size > 0) {
          lastUpdatedAt = Date.now();
        }
      } else if (storedChunks.length > 0) {
        let loadedAny = false;
        doc = Automerge.init<T>();
        for (const ch of storedChunks) {
          try {
            doc = Automerge.loadIncremental(doc, ch.binary);
            knownChunkKeys.add(ch.key);
            persistedBytes += ch.binary.byteLength;
            if (ch.kind === "incremental") incrementalChunksSinceCompact++;
            loadedAny = true;
          } catch (err) {
            console.warn(`[automerge:${docId}] Ignored invalid chunk ${ch.key}:`, err);
          }
        }
        if (loadedAny) {
          lastUpdatedAt = Date.now();
        } else if (docOpts?.init) {
          doc = Automerge.change(doc, docOpts.init);
          ranFreshFallbackInit = true;
        }
      } else {
        doc = Automerge.init<T>();
        if (docOpts?.init) {
          doc = Automerge.change(doc, docOpts.init);
          ranFreshFallbackInit = true;
        }
      }
    } else {
      let loadedSnapshot: Automerge.Doc<T> | null = null;
      const savedBytes = await docPersistence.load(docId);
      if (savedBytes && savedBytes.byteLength > 0) {
        try {
          loadedSnapshot = Automerge.load<T>(savedBytes);
          persistedBytes = savedBytes.byteLength;
          lastUpdatedAt = Date.now();
        } catch (err) {
          console.warn(`[automerge:${docId}] Ignored invalid snapshot:`, err);
        }
      }

      if (hasGenesis) {
        const genesisDoc = Automerge.load<T>(docOpts!.genesisBytes!);
        if (loadedSnapshot) {
          const genesisHeads = Automerge.getHeads(genesisDoc);
          doc = Automerge.hasHeads(loadedSnapshot, genesisHeads)
            ? loadedSnapshot
            : Automerge.merge(loadedSnapshot, genesisDoc);
        } else {
          doc = genesisDoc;
        }
      } else if (loadedSnapshot) {
        doc = loadedSnapshot;
      } else {
        doc = Automerge.init<T>();
        if (docOpts?.init) {
          doc = Automerge.change(doc, docOpts.init);
        }
      }
    }

    // 2. Apply deterministic Cookbook schema migrations idempotently (preserving shared root ancestry)
    if (docOpts?.migrations && docOpts.migrations.length > 0) {
      [doc] = Automerge.applyChanges(doc, [...docOpts.migrations]);
    }

    // Baseline the WASM incremental save cursor unless `docOpts.init` just created an unpersisted root commit
    if (!ranFreshFallbackInit) {
      Automerge.saveIncremental(doc);
    }

    // 3. Restore any persisted owner head attestation (for offline owner-only verification & relaying)
    const approvedOwnerHeadSigs = new Set<string>();
    const approvedOwnerHeadsList: string[][] = [];
    let latestOwnerAttestation: SignedEnvelope<OwnerHeadsAttestationPayload> | null =
      null;

    function recordVerifiedOwnerHeads(heads: string[]) {
      const sig = headsSignature(heads);
      if (!approvedOwnerHeadSigs.has(sig)) {
        approvedOwnerHeadSigs.add(sig);
        approvedOwnerHeadsList.push([...heads]);
        if (approvedOwnerHeadsList.length > 24) {
          const evicted = approvedOwnerHeadsList.shift()!;
          approvedOwnerHeadSigs.delete(headsSignature(evicted));
        }
      }
    }

    // Genesis (+ deterministic migrations) is always approved even before the owner edits
    if (hasGenesis) {
      let baseDoc = Automerge.load<T>(docOpts!.genesisBytes!);
      if (docOpts?.migrations && docOpts.migrations.length > 0) {
        [baseDoc] = Automerge.applyChanges(baseDoc, [...docOpts.migrations]);
      }
      recordVerifiedOwnerHeads(Automerge.getHeads(baseDoc));
    }

    if (writePolicy === "owner-only" && docPersistence.loadMeta && opts.identity) {
      try {
        const savedAttestRaw = await docPersistence.loadMeta(`attest:${docId}`);
        if (savedAttestRaw) {
          const parsed = JSON.parse(
            savedAttestRaw
          ) as SignedEnvelope<OwnerHeadsAttestationPayload>;
          const verified = await opts.identity.verifyEnvelope(parsed);
          if (
            verified.valid &&
            normalizedAppOwner &&
            verified.verifiedWallet?.toLowerCase() === normalizedAppOwner &&
            parsed.payload?.kind === "crdt-owner-heads" &&
            parsed.payload.docId === docId &&
            Array.isArray(parsed.payload.heads)
          ) {
            latestOwnerAttestation = parsed;
            recordVerifiedOwnerHeads(parsed.payload.heads);
          }
        }
      } catch {}
    }

    const persistDebounceMs =
      typeof opts.persistDebounceMs === "number" && opts.persistDebounceMs >= 0
        ? opts.persistDebounceMs
        : DEFAULT_PERSIST_DEBOUNCE_MS;
    const syncThrottleMs =
      typeof opts.syncThrottleMs === "number" && opts.syncThrottleMs >= 0
        ? opts.syncThrottleMs
        : DEFAULT_SYNC_THROTTLE_MS;

    const peerSyncStates = new Map<string, Automerge.SyncState>();
    const peerSyncEpoch = new Map<string, number>();
    const peerStagingDocs = new Map<string, Automerge.Doc<T>>();
    const peerStagingRounds = new Map<string, number>();
    const peerStallTrackers = new Map<
      string,
      { needSig: string; repeats: number; recoveries: number }
    >();
    const pendingUnauthedFrames = new Map<string, Uint8Array[]>();
    const syncedPeers = new Set<string>();
    const inFlightPeers = new Set<string>();
    const dirtySyncPeers = new Set<string>();
    const subscribers = new Set<
      (next: T, meta: { source: CrdtChangeSource }) => void
    >();
    let persistTimer: ReturnType<typeof setTimeout> | null = null;
    let dirtySnapshot = false;
    let syncThrottleTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingThrottledBroadcast = false;
    let lastBroadcastAt = 0;
    let inFlightSave: Promise<void> = Promise.resolve();
    let inFlightOwnerSign: Promise<void> = Promise.resolve();
    let inFlightAttestVerify: Promise<void> = Promise.resolve();
    let destroyed = false;

    function notify(source: CrdtChangeSource) {
      for (const fn of subscribers) {
        try {
          fn(doc, { source });
        } catch {}
      }
    }

    async function signAndBroadcastOwnerHeads(): Promise<void> {
      if (
        writePolicy !== "owner-only" ||
        !opts.identity ||
        !normalizedAppOwner ||
        opts.identity.delegation?.wallet.toLowerCase() !== normalizedAppOwner
      ) {
        return;
      }
      const heads = Automerge.getHeads(doc);
      recordVerifiedOwnerHeads(heads);
      try {
        const env =
          await opts.identity.signEnvelope<OwnerHeadsAttestationPayload>({
            kind: "crdt-owner-heads",
            docId,
            heads,
          });
        latestOwnerAttestation = env;
        if (docPersistence.saveMeta) {
          await docPersistence.saveMeta(`attest:${docId}`, JSON.stringify(env));
        }
        if (!destroyed && opts.transport.getPeers().length > 0) {
          await syncChannel.send(encodeCrdtAttestFrame(docId, env));
        }
      } catch {}
    }

    function persistSnapshotNow(): Promise<void> {
      if (persistTimer !== null) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      dirtySnapshot = false;
      lastUpdatedAt = Date.now();

      if (!supportsChunks) {
        const bytes = Automerge.save(doc);
        persistedBytes = bytes.byteLength;
        inFlightSave = inFlightSave
          .catch(() => {})
          .then(() => docPersistence.save(docId, bytes));
        return inFlightSave;
      }

      const delta = Automerge.saveIncremental(doc);
      if (delta.byteLength === 0 && incrementalChunksSinceCompact === 0) {
        return inFlightSave;
      }

      inFlightSave = inFlightSave
        .catch(() => {})
        .then(async () => {
          if (delta.byteLength > 0) {
            const headTag = headsSignature(Automerge.getHeads(doc)).slice(0, 24);
            const chunkKey = `${docId}:i:${headTag}:${randomHexId(4)}`;
            await docPersistence.saveIncrementalChunk!(docId, chunkKey, delta);
            knownChunkKeys.add(chunkKey);
            persistedBytes += delta.byteLength;
            incrementalChunksSinceCompact++;
          }

          if (incrementalChunksSinceCompact >= COMPACT_INCREMENTAL_THRESHOLD) {
            // Merge any chunks written concurrently by sibling tabs before compacting!
            const currentChunks = await docPersistence.loadChunks!(docId);
            const prevHeads = Automerge.getHeads(doc);
            for (const ch of currentChunks) {
              if (!knownChunkKeys.has(ch.key)) {
                try {
                  doc = Automerge.loadIncremental(doc, ch.binary);
                  knownChunkKeys.add(ch.key);
                } catch {}
              }
            }
            // Advance incremental cursor past any newly merged sibling-tab chunks
            Automerge.saveIncremental(doc);
            if (!headsEqual(prevHeads, Automerge.getHeads(doc)) && !destroyed) {
              notify("storage");
            }

            const compacted = Automerge.save(doc);
            const snapKey = `${docId}:s:${headsSignature(
              Automerge.getHeads(doc)
            ).slice(0, 32)}:${randomHexId(4)}`;
            const keysToReplace = Array.from(knownChunkKeys);
            await docPersistence.compactChunks!(
              docId,
              snapKey,
              compacted,
              keysToReplace
            );
            knownChunkKeys.clear();
            knownChunkKeys.add(snapKey);
            persistedBytes = compacted.byteLength;
            incrementalChunksSinceCompact = 0;
          }
        });
      return inFlightSave;
    }

    function schedulePersistSnapshot(): void {
      lastUpdatedAt = Date.now();
      if (persistDebounceMs === 0) {
        void persistSnapshotNow();
        return;
      }
      dirtySnapshot = true;
      if (persistTimer !== null) {
        clearTimeout(persistTimer);
      }
      persistTimer = setTimeout(() => {
        persistTimer = null;
        if (!destroyed && dirtySnapshot) {
          void persistSnapshotNow();
        }
      }, persistDebounceMs);
    }

    const flushOnPageHide = () => {
      if (!destroyed && dirtySnapshot) {
        void persistSnapshotNow();
      }
    };
    const flushOnVisibilityChange = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        flushOnPageHide();
      }
    };
    if (
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
    ) {
      window.addEventListener("pagehide", flushOnPageHide);
    }
    if (
      typeof document !== "undefined" &&
      typeof document.addEventListener === "function"
    ) {
      document.addEventListener("visibilitychange", flushOnVisibilityChange);
    }

    function hasMissingAttestedOwnerHeads(): boolean {
      for (const heads of approvedOwnerHeadsList) {
        if (!Automerge.hasHeads(doc, heads)) {
          return true;
        }
      }
      return false;
    }

    function resetPeerSyncState(peerId: string): void {
      peerSyncStates.set(peerId, Automerge.initSyncState());
      peerSyncEpoch.set(peerId, (peerSyncEpoch.get(peerId) ?? 0) + 1);
      peerStagingDocs.delete(peerId);
      peerStagingRounds.delete(peerId);
      syncedPeers.delete(peerId);
    }

    function getOrInitSyncState(peerId: string): Automerge.SyncState {
      let st = peerSyncStates.get(peerId);
      if (!st) {
        st = Automerge.initSyncState();
        peerSyncStates.set(peerId, st);
      }
      return st;
    }

    async function syncWithPeer(peerId: string): Promise<void> {
      if (destroyed) return;
      if (inFlightPeers.has(peerId)) {
        // Transport send is still draining (Trystero awaits WebRTC `bufferedamountlow` > 64 KB);
        // coalesce all edits made during backpressure into the very next sync message.
        dirtySyncPeers.add(peerId);
        return;
      }
      inFlightPeers.add(peerId);
      try {
        if (writePolicy === "owner-only") {
          await inFlightOwnerSign;
        }
        do {
          dirtySyncPeers.delete(peerId);
          if (destroyed) return;
          const epochBefore = peerSyncEpoch.get(peerId) ?? 0;
          const prevState = getOrInitSyncState(peerId);
          const syncDoc = peerStagingDocs.get(peerId) ?? doc;
          const [nextState, message] = Automerge.generateSyncMessage(
            syncDoc,
            prevState
          );
          if ((peerSyncEpoch.get(peerId) ?? 0) !== epochBefore) {
            dirtySyncPeers.add(peerId);
            continue;
          }
          peerSyncStates.set(peerId, nextState);
          if (message) {
            try {
              await syncChannel.send(encodeCrdtSyncFrame(docId, message), peerId);
            } catch (sendErr) {
              // Roll back sync state when delivery fails so Automerge doesn't
              // permanently treat these changes as delivered in `sentHashes`.
              if (
                (peerSyncEpoch.get(peerId) ?? 0) === epochBefore &&
                peerSyncStates.get(peerId) === nextState
              ) {
                peerSyncStates.set(peerId, prevState);
              }
              throw sendErr;
            }
            if ((peerSyncEpoch.get(peerId) ?? 0) !== epochBefore) {
              dirtySyncPeers.add(peerId);
            }
          } else if (Automerge.hasOurChanges(doc, nextState)) {
            syncedPeers.add(peerId);
          }
        } while (!destroyed && dirtySyncPeers.has(peerId));
      } catch {
        // Peer disconnected mid-drain; peerLeave/reconnect resets sync state
      } finally {
        inFlightPeers.delete(peerId);
      }
    }

    async function syncWithAllPeers(): Promise<void> {
      if (destroyed) return;
      lastBroadcastAt = Date.now();
      const peers = opts.transport.getPeers();
      await Promise.all(peers.map((peerId) => syncWithPeer(peerId)));
    }

    function scheduleThrottledBroadcast(): void {
      if (destroyed) return;
      if (syncThrottleMs === 0) {
        void syncWithAllPeers();
        return;
      }
      const now = Date.now();
      const elapsed = now - lastBroadcastAt;
      if (elapsed >= syncThrottleMs && syncThrottleTimer === null) {
        void syncWithAllPeers();
        return;
      }
      pendingThrottledBroadcast = true;
      if (syncThrottleTimer === null) {
        const delay = Math.max(0, syncThrottleMs - elapsed);
        syncThrottleTimer = setTimeout(() => {
          syncThrottleTimer = null;
          if (!destroyed && pendingThrottledBroadcast) {
            pendingThrottledBroadcast = false;
            void syncWithAllPeers();
          }
        }, delay);
      }
    }

    async function announceAndSyncPeer(peerId: string): Promise<void> {
      if (destroyed) return;
      resetPeerSyncState(peerId);
      try {
        if (
          (writePolicy === "wallet-required" || writePolicy === "owner-only") &&
          opts.identity?.delegation
        ) {
          await sendLocalPeerAuth(peerId);
        }
        await syncChannel.send(encodeCrdtHelloFrame(docId), peerId);
        if (writePolicy === "owner-only") {
          await inFlightOwnerSign;
          if (latestOwnerAttestation) {
            await syncChannel.send(
              encodeCrdtAttestFrame(docId, latestOwnerAttestation),
              peerId
            );
          }
        }
      } catch {
        return;
      }
      await syncWithPeer(peerId);
    }

    function promoteRemoteDoc(
      nextDoc: Automerge.Doc<T>,
      fromPeerId: string
    ): boolean {
      if (validator && !validator(nextDoc)) {
        return false;
      }
      const prevHeads = Automerge.getHeads(doc);
      const nextHeads = Automerge.getHeads(nextDoc);
      doc = nextDoc;
      if (!headsEqual(prevHeads, nextHeads)) {
        if (tabChannel) {
          try {
            const tabDelta = Automerge.saveSince(doc, prevHeads);
            if (tabDelta.byteLength > 0) {
              tabChannel.postMessage({
                tabId: localTabId,
                type: "delta",
                docId,
                bytes: tabDelta,
              } satisfies TabBroadcastMessage);
            }
          } catch {}
        }
        schedulePersistSnapshot();
        notify("remote");
        for (const otherPeer of opts.transport.getPeers()) {
          if (otherPeer !== fromPeerId) {
            syncedPeers.delete(otherPeer);
            if (writePolicy === "owner-only" && latestOwnerAttestation) {
              void syncChannel
                .send(
                  encodeCrdtAttestFrame(docId, latestOwnerAttestation),
                  otherPeer
                )
                .catch(() => {});
            }
            void syncWithPeer(otherPeer);
          }
        }
        return true;
      }
      return false;
    }

    function tryPromoteStagedOwnerDoc(peerId: string): boolean {
      const staged = peerStagingDocs.get(peerId);
      if (!staged) return false;
      const stagedHeads = Automerge.getHeads(staged);
      if (!approvedOwnerHeadSigs.has(headsSignature(stagedHeads))) {
        return false;
      }
      const merged = Automerge.merge(Automerge.clone(doc), Automerge.clone(staged));
      if (!validator || validator(merged)) {
        peerStagingDocs.delete(peerId);
        peerStagingRounds.delete(peerId);
        promoteRemoteDoc(merged, peerId);
        return true;
      }
      return false;
    }

    async function applySyncPayload(
      payload: Uint8Array,
      peerId: string,
      allowQueueIfUnauthed: boolean
    ): Promise<void> {
      if (destroyed) return;
      let hasInboundChanges = false;
      let inboundNeed: string[] = [];
      try {
        const decoded = Automerge.decodeSyncMessage(payload);
        hasInboundChanges = decoded.changes.length > 0;
        inboundNeed = decoded.need;
      } catch {
        // Drop malformed Automerge binary sync payload from untrusted peer
        return;
      }

      // Detect dropped-frame stall: peer repeatedly asks for heads we already have
      // while our SyncState thinks we already sent them (`sentHashes`). Resetting
      // the peer SyncState (bounded per peer) re-transmits the missing changes and
      // breaks infinite empty ping-pong loops.
      if (hasInboundChanges || inboundNeed.length === 0) {
        peerStallTrackers.delete(peerId);
      } else if (Automerge.hasHeads(doc, inboundNeed)) {
        const needSig = headsSignature(inboundNeed);
        const tracker = peerStallTrackers.get(peerId);
        if (tracker && tracker.needSig === needSig) {
          tracker.repeats++;
          if (tracker.repeats >= 2) {
            if (tracker.recoveries >= MAX_SYNC_STALL_RECOVERIES) {
              return;
            }
            tracker.recoveries++;
            tracker.repeats = 0;
            resetPeerSyncState(peerId);
          }
        } else {
          peerStallTrackers.set(peerId, {
            needSig,
            repeats: 1,
            recoveries: tracker?.recoveries ?? 0,
          });
        }
      }

      if (hasInboundChanges) {
        if (writePolicy === "wallet-required") {
          if (!verifiedPeerWallets.has(peerId)) {
            if (allowQueueIfUnauthed && opts.identity) {
              let q = pendingUnauthedFrames.get(peerId);
              if (!q) {
                q = [];
                pendingUnauthedFrames.set(peerId, q);
              }
              if (q.length < MAX_PENDING_UNAUTHED_FRAMES) {
                q.push(new Uint8Array(payload));
              }
            }
            return;
          }
        } else if (writePolicy === "owner-only") {
          await inFlightAttestVerify;
          const peerWallet = verifiedPeerWallets.get(peerId);
          const isDirectOwner =
            Boolean(normalizedAppOwner) && peerWallet === normalizedAppOwner;

          if (!isDirectOwner) {
            if (
              !normalizedAppOwner ||
              !opts.identity ||
              !hasMissingAttestedOwnerHeads()
            ) {
              // Drop unapproved non-owner mutations immediately with zero WASM work or reply loop
              return;
            }
            const rounds = (peerStagingRounds.get(peerId) ?? 0) + 1;
            if (rounds > MAX_OWNER_STAGE_ROUNDS) {
              peerStagingDocs.delete(peerId);
              return;
            }
            peerStagingRounds.set(peerId, rounds);
            // Stage untrusted relayer sync onto an isolated clone until its SHA-256 heads
            // match an owner-signed attestation (`OP_ATTEST`).
            try {
              const baseStage =
                peerStagingDocs.get(peerId) ?? Automerge.clone(doc);
              const prevState = getOrInitSyncState(peerId);
              const [nextStage, nextState] = Automerge.receiveSyncMessage(
                baseStage,
                prevState,
                payload
              );
              peerStagingDocs.set(peerId, nextStage);
              peerSyncStates.set(peerId, nextState);
              tryPromoteStagedOwnerDoc(peerId);
            } catch {
              peerStagingDocs.delete(peerId);
              return;
            }
            await syncWithPeer(peerId);
            return;
          }
        }
      }

      // Direct apply (staged via clone whenever a validator or inbound changes could be rejected)
      try {
        const prevState = getOrInitSyncState(peerId);
        if (hasInboundChanges && validator) {
          const candidate = Automerge.clone(doc);
          const [nextCandidate, nextState] = Automerge.receiveSyncMessage(
            candidate,
            prevState,
            payload
          );
          peerSyncStates.set(peerId, nextState);
          if (!validator(nextCandidate)) {
            return;
          }
          if (writePolicy === "owner-only") {
            recordVerifiedOwnerHeads(Automerge.getHeads(nextCandidate));
          }
          promoteRemoteDoc(nextCandidate, peerId);
        } else {
          const prevHeads = Automerge.getHeads(doc);
          const [nextDoc, nextState] = Automerge.receiveSyncMessage(
            doc,
            prevState,
            payload
          );
          peerSyncStates.set(peerId, nextState);
          if (!headsEqual(prevHeads, Automerge.getHeads(nextDoc))) {
            if (writePolicy === "owner-only") {
              recordVerifiedOwnerHeads(Automerge.getHeads(nextDoc));
            }
            doc = nextDoc;
            if (tabChannel) {
              try {
                const tabDelta = Automerge.saveSince(doc, prevHeads);
                if (tabDelta.byteLength > 0) {
                  tabChannel.postMessage({
                    tabId: localTabId,
                    type: "delta",
                    docId,
                    bytes: tabDelta,
                  } satisfies TabBroadcastMessage);
                }
              } catch {}
            }
            schedulePersistSnapshot();
            notify("remote");
            for (const otherPeer of opts.transport.getPeers()) {
              if (otherPeer !== peerId) {
                syncedPeers.delete(otherPeer);
                void syncWithPeer(otherPeer);
              }
            }
          } else {
            doc = nextDoc;
          }
        }
      } catch {
        return;
      }

      await syncWithPeer(peerId);
    }

    const handle: CrdtDocHandle<T> = {
      docId,
      getDoc: () => doc,
      getHeads: () => Automerge.getHeads(doc),
      change(mutator, message) {
        if (!isLocalWritePermitted(writePolicy)) {
          throw new Error(
            `CRDT write blocked by document policy (${writePolicy})`
          );
        }
        const prevHeads = Automerge.getHeads(doc);
        doc = message
          ? Automerge.change(doc, message, mutator)
          : Automerge.change(doc, mutator);
        const nextHeads = Automerge.getHeads(doc);
        if (!headsEqual(prevHeads, nextHeads)) {
          syncedPeers.clear();
          if (writePolicy === "owner-only") {
            recordVerifiedOwnerHeads(nextHeads);
            inFlightOwnerSign = inFlightOwnerSign
              .catch(() => {})
              .then(() => signAndBroadcastOwnerHeads());
          }
          if (tabChannel) {
            try {
              const tabDelta = Automerge.saveSince(doc, prevHeads);
              if (tabDelta.byteLength > 0) {
                tabChannel.postMessage({
                  tabId: localTabId,
                  type: "delta",
                  docId,
                  bytes: tabDelta,
                } satisfies TabBroadcastMessage);
              }
            } catch {}
          }
          schedulePersistSnapshot();
          notify("local");
          scheduleThrottledBroadcast();
        }
        return doc;
      },
      subscribe(listener) {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
      },
      getSyncStatus(): CrdtDocSyncStatus {
        return {
          docId,
          peerCount: opts.transport.getPeers().length,
          syncedPeerIds: Array.from(syncedPeers),
          persistedBytes,
          lastUpdatedAt,
          writePolicy,
        };
      },
      async syncNow(targetPeerId?: string) {
        if (!targetPeerId && syncThrottleTimer !== null) {
          clearTimeout(syncThrottleTimer);
          syncThrottleTimer = null;
          pendingThrottledBroadcast = false;
        }
        if (targetPeerId) {
          await announceAndSyncPeer(targetPeerId);
        } else {
          lastBroadcastAt = Date.now();
          const peers = opts.transport.getPeers();
          await Promise.all(peers.map((peerId) => announceAndSyncPeer(peerId)));
        }
      },
      async flushPersistence() {
        await inFlightOwnerSign;
        if (dirtySnapshot || persistTimer !== null) {
          await persistSnapshotNow();
        } else {
          await inFlightSave;
        }
      },
      async clearLocalSnapshot() {
        if (persistTimer !== null) {
          clearTimeout(persistTimer);
          persistTimer = null;
        }
        dirtySnapshot = false;
        if (syncThrottleTimer !== null) {
          clearTimeout(syncThrottleTimer);
          syncThrottleTimer = null;
        }
        pendingThrottledBroadcast = false;
        inFlightPeers.clear();
        dirtySyncPeers.clear();
        knownChunkKeys.clear();
        incrementalChunksSinceCompact = 0;
        persistedBytes = 0;
        inFlightSave = inFlightSave
          .catch(() => {})
          .then(() => docPersistence.clear(docId));
        await inFlightSave;
      },
      destroy() {
        rec.destroyInternal();
      },
    };

    const rec: InternalDocRecord = {
      docId,
      handle: handle as unknown as CrdtDocHandle<Record<string, unknown>>,
      async onHelloFrame(peerId: string) {
        if (destroyed) return;
        peerStallTrackers.delete(peerId);
        resetPeerSyncState(peerId);
        if (
          (writePolicy === "wallet-required" || writePolicy === "owner-only") &&
          opts.identity?.delegation
        ) {
          await sendLocalPeerAuth(peerId);
        }
        if (writePolicy === "owner-only") {
          await inFlightOwnerSign;
          if (latestOwnerAttestation) {
            try {
              await syncChannel.send(
                encodeCrdtAttestFrame(docId, latestOwnerAttestation),
                peerId
              );
            } catch {}
          }
        }
        await syncWithPeer(peerId);
      },
      async onAttestFrame(envelope, peerId) {
        const task = (async () => {
          if (
            destroyed ||
            writePolicy !== "owner-only" ||
            !opts.identity ||
            !normalizedAppOwner
          ) {
            return;
          }
          if (
            envelope.payload?.kind !== "crdt-owner-heads" ||
            envelope.payload.docId !== docId ||
            !Array.isArray(envelope.payload.heads) ||
            envelope.payload.heads.length === 0
          ) {
            return;
          }
          const verified = await opts.identity.verifyEnvelope(envelope);
          if (
            !verified.valid ||
            verified.verifiedWallet?.toLowerCase() !== normalizedAppOwner
          ) {
            return;
          }
          const wasAlreadyKnown = approvedOwnerHeadSigs.has(
            headsSignature(envelope.payload.heads)
          );
          void wasAlreadyKnown;
          recordVerifiedOwnerHeads(envelope.payload.heads);
          if (
            !latestOwnerAttestation ||
            envelope.timestamp >= latestOwnerAttestation.timestamp
          ) {
            latestOwnerAttestation = envelope;
            if (docPersistence.saveMeta) {
              void docPersistence
                .saveMeta(`attest:${docId}`, JSON.stringify(envelope))
                .catch(() => {});
            }
          }
          tryPromoteStagedOwnerDoc(peerId);
        })();
        inFlightAttestVerify = inFlightAttestVerify
          .catch(() => {})
          .then(() => task);
        await inFlightAttestVerify;
      },
      async onPeerAuthenticated(peerId: string, walletLower: string) {
        if (destroyed) return;
        if (writePolicy === "owner-only" && walletLower === normalizedAppOwner) {
          const staged = peerStagingDocs.get(peerId);
          if (staged) {
            const merged = Automerge.merge(
              Automerge.clone(doc),
              Automerge.clone(staged)
            );
            peerStagingDocs.delete(peerId);
            recordVerifiedOwnerHeads(Automerge.getHeads(merged));
            promoteRemoteDoc(merged, peerId);
          }
        }
        const queued = pendingUnauthedFrames.get(peerId);
        if (queued && queued.length > 0) {
          pendingUnauthedFrames.delete(peerId);
          for (const frame of queued) {
            await applySyncPayload(frame, peerId, false);
          }
        }
      },
      async onSyncFrame(payload: Uint8Array, peerId: string) {
        await applySyncPayload(payload, peerId, true);
      },
      onTabBroadcast(msg: TabBroadcastMessage) {
        if (destroyed) return;
        if (msg.type === "hello") {
          if (tabChannel) {
            try {
              tabChannel.postMessage({
                tabId: localTabId,
                type: "snapshot",
                docId,
                bytes: Automerge.save(doc),
              } satisfies TabBroadcastMessage);
            } catch {}
          }
          return;
        }
        const bin = normalizeBinaryPayload(msg.bytes);
        if (!bin || bin.byteLength === 0) return;
        try {
          const prevHeads = Automerge.getHeads(doc);
          const candidate = validator ? Automerge.clone(doc) : doc;
          const nextDoc = Automerge.loadIncremental(candidate, bin);
          if (validator && !validator(nextDoc)) {
            return;
          }
          doc = nextDoc;
          // Advance incremental save cursor so we don't re-persist sibling tab's own chunk
          Automerge.saveIncremental(doc);
          if (!headsEqual(prevHeads, Automerge.getHeads(doc))) {
            syncedPeers.clear();
            notify("tab");
            scheduleThrottledBroadcast();
          }
        } catch {}
      },
      async onPeerJoin(peerId: string) {
        await announceAndSyncPeer(peerId);
      },
      onPeerLeave(peerId: string) {
        peerSyncStates.delete(peerId);
        peerSyncEpoch.delete(peerId);
        peerStagingDocs.delete(peerId);
        peerStagingRounds.delete(peerId);
        peerStallTrackers.delete(peerId);
        pendingUnauthedFrames.delete(peerId);
        syncedPeers.delete(peerId);
        inFlightPeers.delete(peerId);
        dirtySyncPeers.delete(peerId);
      },
      async onTransportReady() {
        const peers = opts.transport.getPeers();
        for (const peerId of peers) {
          if (!peerSyncStates.has(peerId)) {
            await announceAndSyncPeer(peerId);
          } else {
            await syncWithPeer(peerId);
          }
        }
      },
      async onLocalIdentityChanged() {
        if (
          writePolicy === "owner-only" &&
          opts.identity?.delegation?.wallet.toLowerCase() === normalizedAppOwner
        ) {
          await signAndBroadcastOwnerHeads();
        }
      },
      destroyInternal() {
        if (destroyed) return;
        destroyed = true;
        if (persistTimer !== null) {
          clearTimeout(persistTimer);
          persistTimer = null;
        }
        dirtySnapshot = false;
        if (syncThrottleTimer !== null) {
          clearTimeout(syncThrottleTimer);
          syncThrottleTimer = null;
        }
        pendingThrottledBroadcast = false;
        inFlightPeers.clear();
        dirtySyncPeers.clear();
        if (
          typeof window !== "undefined" &&
          typeof window.removeEventListener === "function"
        ) {
          window.removeEventListener("pagehide", flushOnPageHide);
        }
        if (
          typeof document !== "undefined" &&
          typeof document.removeEventListener === "function"
        ) {
          document.removeEventListener(
            "visibilitychange",
            flushOnVisibilityChange
          );
        }
        subscribers.clear();
        peerSyncStates.clear();
        peerSyncEpoch.clear();
        peerStagingDocs.clear();
        peerStagingRounds.clear();
        peerStallTrackers.clear();
        pendingUnauthedFrames.clear();
        syncedPeers.clear();
        openDocs.delete(docId);
        emitStatus();
      },
    };

    openDocs.set(docId, rec);
    emitStatus();

    // Sync with any open same-origin browser tabs immediately (zero network sockets)
    if (tabChannel) {
      try {
        tabChannel.postMessage({
          tabId: localTabId,
          type: "hello",
          docId,
        } satisfies TabBroadcastMessage);
      } catch {}
    }

    // If owner opened a pre-existing owner-only doc without an attestation yet, sign current heads
    if (
      writePolicy === "owner-only" &&
      !latestOwnerAttestation &&
      opts.identity?.delegation?.wallet.toLowerCase() === normalizedAppOwner
    ) {
      inFlightOwnerSign = inFlightOwnerSign
        .catch(() => {})
        .then(() => signAndBroadcastOwnerHeads());
    }

    // Announce & sync immediately with any peers already connected in the room
    const existingPeers = opts.transport.getPeers();
    if (existingPeers.length > 0) {
      void Promise.all(existingPeers.map((peerId) => announceAndSyncPeer(peerId)));
    }

    return handle;
  }

  return {
    ensureReady,
    async openDocument<T extends Record<string, unknown> = Record<string, unknown>>(
      docId: string,
      docOpts?: OpenCrdtDocumentOptions<T>
    ): Promise<CrdtDocHandle<T>> {
      const existing = openDocs.get(docId);
      if (existing) {
        return existing.handle as unknown as CrdtDocHandle<T>;
      }
      let pending = pendingDocs.get(docId);
      if (!pending) {
        pending = createDocRecord<T>(docId, docOpts).then(
          (h) => h as unknown as CrdtDocHandle<Record<string, unknown>>
        );
        pendingDocs.set(docId, pending);
        pending.finally(() => pendingDocs.delete(docId)).catch(() => {});
      }
      return (await pending) as unknown as CrdtDocHandle<T>;
    },
    getStatus: buildStatus,
    onStatusChange(cb) {
      statusListeners.add(cb);
      cb(buildStatus());
      return () => statusListeners.delete(cb);
    },
    destroy() {
      for (const rec of Array.from(openDocs.values())) {
        rec.destroyInternal();
      }
      for (const fn of cleanups) {
        try {
          fn();
        } catch {}
      }
      cleanups.length = 0;
      verifiedPeerWallets.clear();
      statusListeners.clear();
    },
  };
}

let activeCrdtService: CrdtService | null = null;

const automergeModule: ModuleDefinition<AutomergeConfig> = {
  id: "official/automerge",
  async setup(ctx: AppContext<AutomergeConfig>) {
    if (!activeCrdtService) {
      const transport = await ctx.services.waitFor<TransportService>(
        "transport",
        10_000
      );
      activeCrdtService = createCrdtService({
        transport,
        config: ctx.config,
        identity: ctx.identity,
        appOwner: ctx.boot.owner,
        dbKey: `moduleth-crdt:${ctx.boot.chainId}:${ctx.boot.appAddress.toLowerCase()}`,
      });
      ctx.services.provide("crdt", activeCrdtService);
      // Warm WASM compilation in the background so tab switches are instant
      void activeCrdtService.ensureReady().catch((err) => {
        console.error("[official/automerge] WASM init failed:", err);
      });
    }
  },
};

export default automergeModule;
