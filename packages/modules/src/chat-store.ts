import type {
  CleanupFn,
  IdentityService,
  SignedEnvelope,
  VerifiedSender,
} from "@moduleth/core";
import type { JsonValue } from "trystero";
import type { TransportChannel, TransportService } from "./types.ts";

export type ChatHistoryMode = "p2p-sync" | "ephemeral";

export interface ChatConfig {
  historyMode?: ChatHistoryMode;
  maxMessages?: number;
  welcomeBanner?: string;
}

export interface ChatMessagePayload {
  [key: string]: JsonValue;
  id: string;
  text: string;
}

export interface VerifiedChatItem {
  key: string;
  envelope: SignedEnvelope<ChatMessagePayload>;
  sender: VerifiedSender;
}

export interface ChatPersistenceAdapter {
  load(): Promise<SignedEnvelope<ChatMessagePayload>[]>;
  saveAll(envelopes: SignedEnvelope<ChatMessagePayload>[]): Promise<void>;
  clear(): Promise<void>;
}

interface SyncRequestWire {
  [key: string]: JsonValue;
  knownKeys: string[];
  limit: number;
}

interface SyncBatchWire {
  [key: string]: JsonValue;
  envelopes: JsonValue[];
}

const MAX_TEXT_LENGTH = 2000;
const SYNC_CHUNK_SIZE = 25;

export function resolveHistoryMode(raw: unknown): ChatHistoryMode {
  return raw === "ephemeral" ? "ephemeral" : "p2p-sync";
}

export function resolveMaxMessages(raw: unknown): number {
  const n = typeof raw === "number" ? Math.floor(raw) : Number(raw);
  if (!Number.isFinite(n)) return 200;
  return Math.min(1000, Math.max(10, n));
}

export function computeEnvelopeKey(
  env: SignedEnvelope<ChatMessagePayload>
): string {
  return `${env.sessionPubKey}:${env.payload.id}`;
}

export function isValidChatEnvelopeShape(
  raw: unknown
): raw is SignedEnvelope<ChatMessagePayload> {
  if (!raw || typeof raw !== "object") return false;
  const env = raw as Partial<SignedEnvelope<ChatMessagePayload>>;
  if (
    typeof env.app !== "string" ||
    typeof env.timestamp !== "number" ||
    !Number.isFinite(env.timestamp) ||
    typeof env.sessionPubKey !== "string" ||
    typeof env.signature !== "string" ||
    !env.payload ||
    typeof env.payload !== "object"
  ) {
    return false;
  }
  const payload = env.payload as Partial<ChatMessagePayload>;
  if (
    typeof payload.id !== "string" ||
    payload.id.length === 0 ||
    payload.id.length > 80 ||
    typeof payload.text !== "string"
  ) {
    return false;
  }
  const trimmed = payload.text.trim();
  return trimmed.length > 0 && payload.text.length <= MAX_TEXT_LENGTH;
}

export function createNoopPersistenceAdapter(): ChatPersistenceAdapter {
  return {
    async load() {
      return [];
    },
    async saveAll() {},
    async clear() {},
  };
}

export function createIndexedDbPersistenceAdapter(
  dbName: string
): ChatPersistenceAdapter {
  const storeName = "envelopes";

  function openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(storeName)) {
            db.createObjectStore(storeName, { keyPath: "key" });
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
    async load() {
      const db = await openDb();
      if (!db) return [];
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, "readonly");
          const store = tx.objectStore(storeName);
          const req = store.getAll();
          req.onsuccess = () => {
            const rows = (req.result || []) as Array<{
              key: string;
              envelope: SignedEnvelope<ChatMessagePayload>;
            }>;
            db.close();
            resolve(rows.map((r) => r.envelope));
          };
          req.onerror = () => {
            db.close();
            resolve([]);
          };
        } catch {
          db.close();
          resolve([]);
        }
      });
    },
    async saveAll(envelopes) {
      const db = await openDb();
      if (!db) return;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, "readwrite");
          const store = tx.objectStore(storeName);
          store.clear();
          for (const envelope of envelopes) {
            store.put({
              key: computeEnvelopeKey(envelope),
              envelope,
            });
          }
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
    async clear() {
      const db = await openDb();
      if (!db) return;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, "readwrite");
          tx.objectStore(storeName).clear();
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

export interface ChatStore {
  readonly historyMode: ChatHistoryMode;
  readonly maxMessages: number;
  readonly ready: Promise<void>;
  getMessages(): VerifiedChatItem[];
  sendMessage(text: string): Promise<VerifiedChatItem>;
  requestSync(targetPeerId?: string): Promise<void>;
  clearHistory(): Promise<void>;
  subscribe(listener: () => void): CleanupFn;
  destroy(): void;
}

function randomMessageId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return `${Date.now().toString(36)}-${hex}`;
}

export function createChatStore(opts: {
  identity: IdentityService;
  transport: TransportService;
  config: ChatConfig;
  persistence?: ChatPersistenceAdapter;
  dbKey?: string;
}): ChatStore {
  const historyMode = resolveHistoryMode(opts.config.historyMode);
  const maxMessages = resolveMaxMessages(opts.config.maxMessages);
  const persistence =
    historyMode === "ephemeral"
      ? createNoopPersistenceAdapter()
      : opts.persistence ??
        createIndexedDbPersistenceAdapter(
          opts.dbKey || `moduleth-chat:${opts.transport.roomId}`
        );

  const itemsByKey = new Map<string, VerifiedChatItem>();
  let sortedCache: VerifiedChatItem[] = [];
  const listeners = new Set<() => void>();
  const cleanups: CleanupFn[] = [];

  function notify() {
    for (const fn of listeners) {
      try {
        fn();
      } catch {}
    }
  }

  function rebuildSortedAndTrim(): boolean {
    const all = Array.from(itemsByKey.values());
    all.sort((a, b) => {
      if (a.envelope.timestamp !== b.envelope.timestamp) {
        return a.envelope.timestamp - b.envelope.timestamp;
      }
      return a.key.localeCompare(b.key);
    });
    let trimmed = false;
    while (all.length > maxMessages) {
      const oldest = all.shift()!;
      itemsByKey.delete(oldest.key);
      trimmed = true;
    }
    sortedCache = all;
    return trimmed;
  }

  async function ingestEnvelopes(
    candidates: unknown[],
    shouldPersist: boolean
  ): Promise<number> {
    let added = 0;
    const bounded = candidates.slice(-maxMessages);
    for (const raw of bounded) {
      if (!isValidChatEnvelopeShape(raw)) continue;
      const key = computeEnvelopeKey(raw);
      if (itemsByKey.has(key)) continue;

      // Reject timestamps wildly in the future (> 5 minutes clock skew)
      if (raw.timestamp > Date.now() + 5 * 60 * 1000) continue;

      const sender = await opts.identity.verifyEnvelope(raw);
      if (!sender.valid) continue;

      itemsByKey.set(key, {
        key,
        envelope: raw,
        sender,
      });
      added++;
    }

    if (added > 0) {
      rebuildSortedAndTrim();
      if (shouldPersist && historyMode === "p2p-sync") {
        await persistence.saveAll(sortedCache.map((i) => i.envelope));
      }
      notify();
    }
    return added;
  }

  // Live message broadcast channel (used in both p2p-sync and ephemeral modes)
  const msgChannel = opts.transport.createChannel<JsonValue>("chat-msg");
  cleanups.push(
    msgChannel.onReceive((data) => {
      void ingestEnvelopes([data], true);
    })
  );

  let reqChannel: TransportChannel<SyncRequestWire> | null = null;
  let syncChannel: TransportChannel<SyncBatchWire> | null = null;

  async function sendSyncRequest(targetPeerId?: string) {
    if (historyMode !== "p2p-sync" || !reqChannel) return;
    const knownKeys = sortedCache.slice(-maxMessages).map((i) => i.key);
    const reqPayload: SyncRequestWire = {
      knownKeys,
      limit: maxMessages,
    };
    await reqChannel.send(reqPayload, targetPeerId);
  }

  if (historyMode === "p2p-sync") {
    reqChannel = opts.transport.createChannel<SyncRequestWire>("chat-req");
    syncChannel = opts.transport.createChannel<SyncBatchWire>("chat-sync");

    cleanups.push(
      reqChannel.onReceive((req, peerId) => {
        if (!req || typeof req !== "object") return;
        const known = new Set(
          Array.isArray(req.knownKeys)
            ? req.knownKeys.filter((k): k is string => typeof k === "string")
            : []
        );
        const peerLimit = resolveMaxMessages(req.limit ?? maxMessages);
        const cap = Math.min(maxMessages, peerLimit);
        const missing = sortedCache
          .filter((item) => !known.has(item.key))
          .slice(-cap)
          .map((item) => item.envelope as unknown as JsonValue);

        if (missing.length === 0) return;

        void (async () => {
          for (let i = 0; i < missing.length; i += SYNC_CHUNK_SIZE) {
            const slice = missing.slice(i, i + SYNC_CHUNK_SIZE);
            await syncChannel!.send({ envelopes: slice }, peerId);
          }
        })();
      }),
      syncChannel.onReceive((batch) => {
        if (!batch || typeof batch !== "object" || !Array.isArray(batch.envelopes)) {
          return;
        }
        void ingestEnvelopes(batch.envelopes, true);
      }),
      opts.transport.onPeerJoin((peerId) => {
        void sendSyncRequest(peerId);
      })
    );
  }

  const ready = (async () => {
    if (historyMode === "p2p-sync") {
      const saved = await persistence.load();
      if (saved.length > 0) {
        await ingestEnvelopes(saved, false);
      }
      if (opts.transport.getPeers().length > 0) {
        await sendSyncRequest();
      }
    }
  })();

  return {
    historyMode,
    maxMessages,
    ready,
    getMessages: () => sortedCache,
    async sendMessage(rawText: string): Promise<VerifiedChatItem> {
      const trimmed = rawText.trim();
      if (!trimmed) {
        throw new Error("Message cannot be empty");
      }
      if (trimmed.length > MAX_TEXT_LENGTH) {
        throw new Error(`Message exceeds ${MAX_TEXT_LENGTH} characters`);
      }

      const payload: ChatMessagePayload = {
        id: randomMessageId(),
        text: trimmed,
      };
      const envelope = await opts.identity.signEnvelope(payload);
      const sender = await opts.identity.verifyEnvelope(envelope);
      if (!sender.valid) {
        throw new Error("Local envelope signature check failed");
      }

      const key = computeEnvelopeKey(envelope);
      const item: VerifiedChatItem = { key, envelope, sender };
      itemsByKey.set(key, item);
      rebuildSortedAndTrim();

      if (historyMode === "p2p-sync") {
        await persistence.saveAll(sortedCache.map((i) => i.envelope));
      }
      notify();

      await msgChannel.send(envelope as unknown as JsonValue);
      return item;
    },
    async requestSync(targetPeerId?: string) {
      await sendSyncRequest(targetPeerId);
    },
    async clearHistory() {
      itemsByKey.clear();
      sortedCache = [];
      if (historyMode === "p2p-sync") {
        await persistence.clear();
      }
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy() {
      for (const fn of cleanups) {
        try {
          fn();
        } catch {}
      }
      cleanups.length = 0;
      listeners.clear();
    },
  };
}
