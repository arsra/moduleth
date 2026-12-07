import * as Automerge from "@automerge/automerge/slim";
import type { AppContext, CleanupFn, ModuleDefinition } from "@moduleth/core";
import type {
  AutomergeConfig,
  CrdtChangeSource,
  CrdtDocHandle,
  CrdtDocSyncStatus,
  CrdtPersistenceAdapter,
  CrdtService,
  CrdtServiceStatus,
  OpenCrdtDocumentOptions,
  TransportService,
} from "./types.ts";

export const AUTOMERGE_WASM_ROUTE = "vendor/automerge@2.wasm";
export const AUTOMERGE_WASM_GATEWAY_URL = `./${AUTOMERGE_WASM_ROUTE}`;
export const AUTOMERGE_WASM_VERSION = "2.2.9";
export const AUTOMERGE_WASM_SHA256 =
  "3b6d9ad63e3f7adf2dd7d733fb206c7304c3e4b3428313e2ea631b4b104990da";
export const AUTOMERGE_WASM_CDN_URLS: readonly string[] = [
  `https://cdn.jsdelivr.net/npm/@automerge/automerge@${AUTOMERGE_WASM_VERSION}/dist/automerge.wasm`,
  `https://unpkg.com/@automerge/automerge@${AUTOMERGE_WASM_VERSION}/dist/automerge.wasm`,
];

const SYNC_CHANNEL_NAME = "am-sync";
const OP_SYNC = 0x01;
const OP_HELLO = 0x02;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface ModulethBlobWindow {
  __MODULETH_BLOB_ASSETS__?: Record<string, string>;
}

/**
 * Resolves the ordered list of Automerge WASM URLs to try:
 * 1. Standalone ERC-8244 `html()` with on-chain WASM: `blob:` URL first, then pinned CDN mirrors.
 * 2. Standalone ERC-8244 `html()` in CDN-WASM mode (no WASM in blob map): pinned CDN mirrors directly.
 * 3. ERC-5219 Gateway mode: relative `./vendor/automerge@2.wasm` first, falling back to pinned CDN mirrors on 404.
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
  | { type: "hello"; docId: string };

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

export function decodeCrdtFrame(raw: unknown): DecodedCrdtFrame | null {
  const bytes = normalizeBinaryPayload(raw);
  if (!bytes || bytes.byteLength < 3) return null;
  const op = bytes[0];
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
  return null;
}

export function createMemoryCrdtPersistence(): CrdtPersistenceAdapter {
  const map = new Map<string, Uint8Array>();
  return {
    async load(docId) {
      const found = map.get(docId);
      return found ? new Uint8Array(found) : null;
    },
    async save(docId, binary) {
      map.set(docId, new Uint8Array(binary));
    },
    async clear(docId) {
      map.delete(docId);
    },
  };
}

export function createIndexedDbCrdtPersistence(
  dbName: string
): CrdtPersistenceAdapter {
  const storeName = "snapshots";

  function openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(storeName)) {
            db.createObjectStore(storeName, { keyPath: "docId" });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  return {
    async load(docId) {
      const db = await openDb();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, "readonly");
          const req = tx.objectStore(storeName).get(docId);
          req.onsuccess = () => {
            const row = req.result as
              | { docId: string; binary: Uint8Array | ArrayBuffer }
              | undefined;
            db.close();
            resolve(row ? normalizeBinaryPayload(row.binary) : null);
          };
          req.onerror = () => {
            db.close();
            resolve(null);
          };
        } catch {
          db.close();
          resolve(null);
        }
      });
    },
    async save(docId, binary) {
      const db = await openDb();
      if (!db) return;
      const copy = new Uint8Array(binary);
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, "readwrite");
          tx.objectStore(storeName).put({
            docId,
            binary: copy,
            updatedAt: Date.now(),
          });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            resolve();
          };
        } catch {
          db.close();
          resolve();
        }
      });
    },
    async clear(docId) {
      const db = await openDb();
      if (!db) return;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, "readwrite");
          tx.objectStore(storeName).delete(docId);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            resolve();
          };
        } catch {
          db.close();
          resolve();
        }
      });
    },
  };
}

function headsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface InternalDocRecord {
  docId: string;
  handle: CrdtDocHandle<Record<string, unknown>>;
  onSyncFrame: (payload: Uint8Array, peerId: string) => Promise<void>;
  onHelloFrame: (peerId: string) => Promise<void>;
  onPeerJoin: (peerId: string) => Promise<void>;
  onPeerLeave: (peerId: string) => void;
  onTransportReady: () => Promise<void>;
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
}): CrdtService {
  const persistenceMode: "indexeddb" | "memory" =
    opts.config?.persistence === "memory" ? "memory" : "indexeddb";

  const defaultPersistence: CrdtPersistenceAdapter =
    opts.persistence ??
    (persistenceMode === "memory"
      ? createMemoryCrdtPersistence()
      : createIndexedDbCrdtPersistence(
          opts.dbKey || `moduleth-crdt:${opts.transport.roomId}`
        ));

  const openDocs = new Map<string, InternalDocRecord>();
  const pendingDocs = new Map<
    string,
    Promise<CrdtDocHandle<Record<string, unknown>>>
  >();
  const statusListeners = new Set<(st: CrdtServiceStatus) => void>();
  const cleanups: CleanupFn[] = [];
  let wasmReady = Automerge.isWasmInitialized();
  let lastError: string | undefined;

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

  cleanups.push(
    syncChannel.onReceive((rawFrame, peerId) => {
      const frame = decodeCrdtFrame(rawFrame);
      if (!frame) return;
      const rec = openDocs.get(frame.docId);
      if (!rec) return;
      if (frame.type === "hello") {
        void rec.onHelloFrame(peerId);
      } else {
        void rec.onSyncFrame(frame.payload, peerId);
      }
    }),
    opts.transport.onPeerJoin((peerId) => {
      emitStatus();
      for (const rec of openDocs.values()) {
        void rec.onPeerJoin(peerId);
      }
    }),
    opts.transport.onPeerLeave((peerId) => {
      emitStatus();
      for (const rec of openDocs.values()) {
        rec.onPeerLeave(peerId);
      }
    }),
    opts.transport.onStatusChange((st) => {
      emitStatus();
      if (st.state === "ready") {
        for (const rec of openDocs.values()) {
          void rec.onTransportReady();
        }
      }
    })
  );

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

  async function createDocRecord<T extends Record<string, unknown>>(
    docId: string,
    docOpts?: OpenCrdtDocumentOptions<T>
  ): Promise<CrdtDocHandle<T>> {
    await ensureReady();

    const docPersistence =
      docOpts?.persistence === "memory"
        ? createMemoryCrdtPersistence()
        : defaultPersistence;

    let persistedBytes = 0;
    let lastUpdatedAt: number | null = null;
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

    // Load pre-serialized initial document bytes (official Automerge Cookbook pattern)
    // so offline peers share identical root ancestry while each gets a fresh auto-generated actor ID.
    // When using the `init` fallback without `genesisBytes`, only run `init` if no snapshot exists
    // so reloading from IndexedDB never races a fresh random-actor root commit against saved state.
    let doc: Automerge.Doc<T>;
    if (docOpts?.genesisBytes && docOpts.genesisBytes.byteLength > 0) {
      const genesisDoc = Automerge.load<T>(docOpts.genesisBytes);
      doc = loadedSnapshot
        ? Automerge.merge(genesisDoc, loadedSnapshot)
        : genesisDoc;
    } else if (loadedSnapshot) {
      doc = loadedSnapshot;
    } else {
      doc = Automerge.init<T>();
      if (docOpts?.init) {
        doc = Automerge.change(doc, docOpts.init);
      }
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
    let destroyed = false;

    function notify(source: CrdtChangeSource) {
      for (const fn of subscribers) {
        try {
          fn(doc, { source });
        } catch {}
      }
    }

    function persistSnapshotNow(): Promise<void> {
      if (persistTimer !== null) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      dirtySnapshot = false;
      const bytes = Automerge.save(doc);
      persistedBytes = bytes.byteLength;
      lastUpdatedAt = Date.now();
      inFlightSave = inFlightSave
        .catch(() => {})
        .then(() => docPersistence.save(docId, bytes));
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
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("pagehide", flushOnPageHide);
    }
    if (
      typeof document !== "undefined" &&
      typeof document.addEventListener === "function"
    ) {
      document.addEventListener("visibilitychange", flushOnVisibilityChange);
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
        do {
          dirtySyncPeers.delete(peerId);
          if (destroyed) return;
          const prevState = getOrInitSyncState(peerId);
          const [nextState, message] = Automerge.generateSyncMessage(
            doc,
            prevState
          );
          peerSyncStates.set(peerId, nextState);
          if (message) {
            await syncChannel.send(encodeCrdtSyncFrame(docId, message), peerId);
          } else {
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
      peerSyncStates.set(peerId, Automerge.initSyncState());
      syncedPeers.delete(peerId);
      try {
        await syncChannel.send(encodeCrdtHelloFrame(docId), peerId);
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
        const prevHeads = Automerge.getHeads(doc);
        doc = message
          ? Automerge.change(doc, message, mutator)
          : Automerge.change(doc, mutator);
        if (!headsEqual(prevHeads, Automerge.getHeads(doc))) {
          syncedPeers.clear();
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
        peerSyncStates.set(peerId, Automerge.initSyncState());
        syncedPeers.delete(peerId);
        await syncWithPeer(peerId);
      },
      async onSyncFrame(payload: Uint8Array, peerId: string) {
        if (destroyed) return;
        const prevHeads = Automerge.getHeads(doc);
        const prevState = getOrInitSyncState(peerId);
        const [nextDoc, nextState] = Automerge.receiveSyncMessage(
          doc,
          prevState,
          payload
        );
        doc = nextDoc;
        peerSyncStates.set(peerId, nextState);
        const changed = !headsEqual(prevHeads, Automerge.getHeads(doc));
        if (changed) {
          schedulePersistSnapshot();
          notify("remote");
          // Forward newly merged remote changes to any other connected peers in the mesh
          for (const otherPeer of opts.transport.getPeers()) {
            if (otherPeer !== peerId) {
              syncedPeers.delete(otherPeer);
              void syncWithPeer(otherPeer);
            }
          }
        }
        await syncWithPeer(peerId);
      },
      async onPeerJoin(peerId: string) {
        await announceAndSyncPeer(peerId);
      },
      onPeerLeave(peerId: string) {
        peerSyncStates.delete(peerId);
        syncedPeers.delete(peerId);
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
        syncedPeers.clear();
        openDocs.delete(docId);
        emitStatus();
      },
    };

    openDocs.set(docId, rec);
    emitStatus();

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
