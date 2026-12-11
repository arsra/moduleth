import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  encodeAbiParameters,
  encodeFunctionData,
  encodeFunctionResult,
  getAddress,
  parseAbiParameters,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { shortAddress, type IdentityService, type SignedEnvelope } from "@moduleth/core";
import {
  buildDelegationTypedData,
  recoverSessionDelegationSigner,
} from "@moduleth/core/eth-crypto";
import {
  boardExtensionAbi,
  moduleRegistryAbi,
  modulethAppAbi,
} from "../../sstore2-utils/src/index.ts";
import {
  DEFAULT_MAX_RELAYS,
  buildJoinRoomOptions,
  canConnectWithPrivacySettings,
  computeDeterministicRoomId,
  createRelayAttemptGuard,
  hasTurnRelayUrl,
  parseTurnCredentialsPayload,
  probeTurnServers,
  resolveRelayOnly,
  resolveRelays,
  resolveTransportPillPresentation,
  shouldAutoConnectOnBoot,
  type MinimalRTCPeerConnection,
  type MinimalWebSocketLike,
} from "../src/trystero-helpers.ts";
import {
  createChatStore,
  type ChatMessagePayload,
  type ChatPersistenceAdapter,
} from "../src/chat-store.ts";
import {
  decodeModuleSummariesResult,
  decodeModuleVersionMetadata,
  decodeStringResult,
  deriveExtensionCalldata,
  encodeFreeze,
  encodeGetModuleSummaries,
  encodeGetModuleVersion,
  encodeReadModuleManifest,
  encodeRenounceAndFreeze,
  encodeSetModuleConfig,
  encodeSetModules,
  encodeSetTitle,
  encodeValidateComposition,
  MAX_TITLE_BYTES,
  titleByteLength,
} from "../src/admin-abi.ts";
import { ensureWalletChain } from "../src/chain-switch.ts";
import * as Automerge from "@automerge/automerge/slim";
import {
  AUTOMERGE_WASM_CDN_URLS,
  AUTOMERGE_WASM_GATEWAY_URL,
  AUTOMERGE_WASM_ROUTE,
  AUTOMERGE_WASM_SHA256,
  MAX_CRDT_FRAME_BYTES,
  computeSha256Hex,
  createCrdtService,
  createMemoryCrdtPersistence,
  decodeCrdtFrame,
  encodeCrdtHelloFrame,
  encodeCrdtSyncFrame,
  fetchVerifiedAutomergeWasmBytes,
  resolveAutomergeWasmCandidates,
  resolveAutomergeWasmUrl,
} from "../src/automerge.ts";
import {
  WHITEBOARD_GENESIS_BYTES,
  addStrokeToDoc,
  clearWhiteboardDoc,
  decodeStrokePoints,
  encodeStrokePoints,
  eraseStrokeById,
  getOrderedStrokes,
  hitTestStroke,
  isValidWhiteboardDoc,
  resolveWhiteboardDocId,
  undoLastAuthorStroke,
  type WhiteboardDoc,
} from "../src/whiteboard-model.ts";
import {
  DOCS_GENESIS_BYTES,
  applyToolbarAction,
  computeTextSplice,
  countWords,
  isValidDocsDoc,
  parseInlineTokens,
  parseMarkdownBlocks,
  readDocText,
  readLastEditor,
  remapCursorAfterRemoteDiff,
  remapSelectionWithCrdtCursors,
  resolveDocsDocId,
  sanitizeMarkdownUrl,
  spliceDocField,
  toggleChecklistLine,
  type SharedDocsDoc,
} from "../src/docs-model.ts";
import {
  DEFAULT_PUBLIC_RPC_POOLS,
  RpcExecutionError,
  createRpcService,
  resolveRpcEndpointPool,
  type RpcStorageLike,
} from "../src/rpc-pool.ts";
import {
  decodeBoardsResult,
  decodeGetPostsResult,
  decodePostCountResult,
  encodeBoardPolicyExtensionData,
  encodeBoards,
  encodeCreatePost,
  encodeGetPosts,
  encodePostCount,
  sortBoardPosts,
} from "../src/board-abi.ts";
import type { DataPayload } from "trystero";
import type { TransportChannel, TransportService, TransportStatus } from "../src/types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

const enc = new TextEncoder();

function bytesToHex(bytes: Uint8Array): string {
  let out = "0x";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function createNodeTestIdentity(
  appAddress: string,
  chainId: number,
  walletPk?: Hex
): Promise<IdentityService> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const pubHex = bytesToHex(
    new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  );

  let delegation: IdentityService["delegation"] = null;
  if (walletPk) {
    const acc = privateKeyToAccount(walletPk);
    const issuedAt = Math.floor(Date.now() / 1000) - 10;
    const expiresAt = issuedAt + 3600;
    const typed = buildDelegationTypedData({
      app: appAddress,
      appChainId: chainId,
      wallet: acc.address,
      sessionPubKey: pubHex,
      issuedAt,
      expiresAt,
    });
    const sig = await acc.signTypedData(typed);
    delegation = {
      wallet: acc.address,
      issuedAt,
      expiresAt,
      eip712Sig: sig,
    };
  }

  const sessionId = `guest:${pubHex.slice(4, 10)}`;

  return {
    sessionId,
    sessionPubKey: pubHex,
    delegation,
    activeProvider: null,
    getDisplayName: () =>
      delegation ? shortAddress(delegation.wallet) : sessionId,
    discoverWallets: () => [],
    async linkWallet() {
      throw new Error("not used in unit test");
    },
    unlinkWallet() {},
    onChange: () => () => {},
    async signEnvelope<T>(payload: T): Promise<SignedEnvelope<T>> {
      const timestamp = Date.now();
      const canonical = JSON.stringify({
        app: appAddress.toLowerCase(),
        timestamp,
        payload,
      });
      const sigBuf = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        pair.privateKey,
        enc.encode(canonical)
      );
      return {
        app: appAddress,
        timestamp,
        payload,
        sessionPubKey: pubHex,
        signature: bytesToHex(new Uint8Array(sigBuf)),
        ...(delegation ? { delegation } : {}),
      };
    },
    async verifyEnvelope<T>(envelope: SignedEnvelope<T>) {
      const fallback = `guest:${(envelope.sessionPubKey || "").slice(4, 10)}`;
      try {
        if (envelope.app.toLowerCase() !== appAddress.toLowerCase()) {
          return { valid: false, sessionId: fallback, displayName: "invalid" };
        }
        const pub = await crypto.subtle.importKey(
          "raw",
          hexToBytes(envelope.sessionPubKey) as BufferSource,
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["verify"]
        );
        const canonical = JSON.stringify({
          app: appAddress.toLowerCase(),
          timestamp: envelope.timestamp,
          payload: envelope.payload,
        });
        const ok = await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          pub,
          hexToBytes(envelope.signature) as BufferSource,
          enc.encode(canonical)
        );
        if (!ok) {
          return { valid: false, sessionId: fallback, displayName: "invalid" };
        }
        if (envelope.delegation) {
          const d = envelope.delegation;
          const rec = recoverSessionDelegationSigner(
            {
              app: appAddress,
              appChainId: chainId,
              wallet: d.wallet,
              sessionPubKey: envelope.sessionPubKey,
              issuedAt: d.issuedAt,
              expiresAt: d.expiresAt,
            },
            d.eip712Sig
          );
          if (rec === d.wallet.toLowerCase()) {
            return {
              valid: true,
              sessionId: fallback,
              verifiedWallet: d.wallet,
              displayName: shortAddress(d.wallet),
            };
          }
        }
        return { valid: true, sessionId: fallback, displayName: fallback };
      } catch {
        return { valid: false, sessionId: fallback, displayName: "invalid" };
      }
    },
  };
}

function cloneDataPayload(data: DataPayload): DataPayload {
  if (data instanceof Uint8Array) {
    return new Uint8Array(data);
  }
  if (data instanceof ArrayBuffer) {
    return data.slice(0);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  return JSON.parse(JSON.stringify(data)) as DataPayload;
}

function createInMemoryMesh(roomId: string) {
  const peers = new Map<
    string,
    {
      online: boolean;
      joinCbs: Set<(peerId: string) => void>;
      leaveCbs: Set<(peerId: string) => void>;
      statusCbs: Set<(st: TransportStatus) => void>;
      channels: Map<string, Set<(data: DataPayload, fromPeer: string) => void>>;
    }
  >();

  function activePeerIdsExcept(selfId: string): string[] {
    const selfNode = peers.get(selfId);
    if (!selfNode?.online) return [];
    return Array.from(peers.entries())
      .filter(([id, n]) => id !== selfId && n.online)
      .map(([id]) => id);
  }

  function connectPeer(
    peerId: string,
    opts?: { startOnline?: boolean }
  ): TransportService & { goOnline(): void; goOffline(): void } {
    const startOnline = opts?.startOnline !== false;
    const node = {
      online: startOnline,
      joinCbs: new Set<(id: string) => void>(),
      leaveCbs: new Set<(id: string) => void>(),
      statusCbs: new Set<(st: TransportStatus) => void>(),
      channels: new Map<string, Set<(data: DataPayload, from: string) => void>>(),
    };
    const existingIds = Array.from(peers.entries())
      .filter(([, n]) => n.online)
      .map(([id]) => id);
    peers.set(peerId, node);

    if (startOnline) {
      for (const oldId of existingIds) {
        const oldNode = peers.get(oldId)!;
        for (const cb of oldNode.joinCbs) cb(peerId);
      }
    }

    function buildStatus(): TransportStatus {
      return {
        state: node.online ? "ready" : "gated",
        roomId,
        selfPeerId: peerId,
        peerIds: activePeerIdsExcept(peerId),
        relays: ["wss://relay.example.com"],
        openRelayCount: node.online ? 1 : 0,
        relaySource: "default",
        relayOnly: false,
        hasTurn: false,
        turnSourceSummary: "STUN only",
      };
    }

    function goOnline() {
      if (node.online) return;
      node.online = true;
      const others = activePeerIdsExcept(peerId);
      for (const cb of node.statusCbs) cb(buildStatus());
      for (const otherId of others) {
        const otherNode = peers.get(otherId)!;
        for (const cb of otherNode.joinCbs) cb(peerId);
        for (const cb of node.joinCbs) cb(otherId);
      }
    }

    function goOffline() {
      if (!node.online) return;
      const others = activePeerIdsExcept(peerId);
      node.online = false;
      for (const cb of node.statusCbs) cb(buildStatus());
      for (const otherId of others) {
        const otherNode = peers.get(otherId)!;
        for (const cb of otherNode.leaveCbs) cb(peerId);
        for (const cb of node.leaveCbs) cb(otherId);
      }
    }

    return {
      roomId,
      goOnline,
      goOffline,
      getSelfPeerId: () => peerId,
      getPeers: () => activePeerIdsExcept(peerId),
      getStatus: buildStatus,
      getRoom: () => null,
      getLocalSettings: () => ({ customRelays: [], turnServers: [] }),
      async updateLocalSettings() {},
      async resetLocalSettings() {},
      async enterRoom() {
        goOnline();
      },
      async leaveRoom() {
        goOffline();
      },
      openGateModal() {},
      async reconnect() {
        goOffline();
        goOnline();
      },
      onStatusChange: (cb) => {
        node.statusCbs.add(cb);
        cb(buildStatus());
        return () => node.statusCbs.delete(cb);
      },
      onPeerJoin: (cb) => {
        node.joinCbs.add(cb);
        return () => node.joinCbs.delete(cb);
      },
      onPeerLeave: (cb) => {
        node.leaveCbs.add(cb);
        return () => node.leaveCbs.delete(cb);
      },
      createChannel<T extends DataPayload = DataPayload>(
        name: string
      ): TransportChannel<T> {
        let listeners = node.channels.get(name);
        if (!listeners) {
          listeners = new Set();
          node.channels.set(name, listeners);
        }
        return {
          name,
          async send(data: T, targetPeers?: string | string[]) {
            if (!node.online) return;
            const targets = targetPeers
              ? Array.isArray(targetPeers)
                ? targetPeers
                : [targetPeers]
              : activePeerIdsExcept(peerId);
            for (const tid of targets) {
              if (tid === peerId) continue;
              const targetNode = peers.get(tid);
              if (!targetNode?.online) continue;
              const targetListeners = targetNode.channels.get(name);
              if (targetListeners) {
                const cloned = cloneDataPayload(data);
                for (const fn of targetListeners) {
                  fn(cloned, peerId);
                }
              }
            }
          },
          onReceive(handler) {
            const wrapped = (d: DataPayload, from: string) =>
              handler(d as T, from);
            listeners!.add(wrapped);
            return () => listeners!.delete(wrapped);
          },
        };
      },
    };
  }

  return { connectPeer };
}

/*//////////////////////////////////////////////////////////////
              1. TRYSTERO TRANSPORT HELPER TESTS
//////////////////////////////////////////////////////////////*/

const APP_ADDR = getAddress("0xabcdef0000000000000000000000000000001234");
assert.equal(
  computeDeterministicRoomId(8453, APP_ADDR),
  "moduleth:8453:0xabcdef0000000000000000000000000000001234"
);

// Relay precedence: local > owner on-chain > default
assert.deepEqual(
  resolveRelays(
    { relays: ["wss://owner.relay.io/"] },
    { customRelays: ["wss://user.relay.io/", "http://invalid-ignored"], turnServers: [] },
    ["wss://default.relay.io"]
  ),
  { relays: ["wss://user.relay.io"], source: "local" }
);
assert.deepEqual(
  resolveRelays(
    { relays: ["wss://owner.relay.io/"] },
    { customRelays: [], turnServers: [] },
    ["wss://default.relay.io"]
  ),
  { relays: ["wss://owner.relay.io"], source: "on-chain" }
);
assert.deepEqual(
  resolveRelays(
    {},
    { customRelays: [], turnServers: [] },
    ["wss://default.relay.io"]
  ),
  { relays: ["wss://default.relay.io"], source: "default" }
);

// Default relay pool is capped at DEFAULT_MAX_RELAYS (3) instead of dialing all 30 relays
const manyFallbacks = Array.from(
  { length: 12 },
  (_, i) => `wss://relay-${i + 1}.example.com/`
);
assert.equal(DEFAULT_MAX_RELAYS, 3);
assert.deepEqual(
  resolveRelays({}, { customRelays: [], turnServers: [] }, manyFallbacks),
  {
    relays: [
      "wss://relay-1.example.com",
      "wss://relay-2.example.com",
      "wss://relay-3.example.com",
    ],
    source: "default",
  }
);
assert.equal(
  resolveRelays(
    { maxRelays: 5 },
    { customRelays: [], turnServers: [] },
    manyFallbacks
  ).relays.length,
  5
);

// Relay attempt rate-limiter & max-retry circuit breaker
{
  let fakeNow = 100_000;
  const createdSockets: MinimalWebSocketLike[] = [];
  class FakeNativeWS implements MinimalWebSocketLike {
    url: string;
    readyState = 0;
    onopen: ((ev?: unknown) => void) | null = null;
    onclose: ((ev?: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev?: unknown) => void) | null = null;
    constructor(url: string) {
      this.url = url;
      createdSockets.push(this);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }

  const guard = createRelayAttemptGuard({
    maxRetries: 3,
    minRetryMs: 1_000,
    stableOpenMs: 5_000,
    now: () => fakeNow,
  });
  guard.setTrackedRelays(["wss://flaky.relay.io"], {
    maxRetries: 3,
    minRetryMs: 1_000,
  });
  const GuardedWS = guard.wrapWebSocket(FakeNativeWS);

  // Untracked URL passes straight through untouched
  new GuardedWS("wss://untracked.example.com");
  assert.equal(createdSockets.length, 1);
  createdSockets.length = 0;

  // Attempt #1 dials immediately at t=100_000 and fails handshake
  const s1 = new GuardedWS("wss://flaky.relay.io");
  assert.equal(createdSockets.length, 1);
  createdSockets[0].onclose?.();
  assert.equal(guard.getAttemptCount("wss://flaky.relay.io"), 1);

  // Immediate re-dial 50ms later (e.g. visibilitychange tab switch) is held back by cooldown!
  fakeNow += 50;
  const sHeld = new GuardedWS("wss://flaky.relay.io");
  assert.equal(createdSockets.length, 1, "Cooldown must prevent immediate re-dial");
  sHeld.close(); // Caller closes before timer fires -> 0 network sockets opened!

  // Attempt #2 after cooldown: opens briefly (Cloudflare edge 101) then drops 80ms later (< stableOpenMs) -> counts as failure #2
  fakeNow += 2_000;
  void s1;
  new GuardedWS("wss://flaky.relay.io");
  assert.equal(createdSockets.length, 2);
  createdSockets[1].onopen?.();
  fakeNow += 80;
  createdSockets[1].onclose?.();
  assert.equal(guard.getAttemptCount("wss://flaky.relay.io"), 2);
  assert.deepEqual(guard.getTrippedRelays(), []);

  // Attempt #3 fails -> trips circuit breaker at 3 strikes!
  fakeNow += 2_000;
  new GuardedWS("wss://flaky.relay.io");
  assert.equal(createdSockets.length, 3);
  createdSockets[2].onclose?.();
  assert.equal(guard.getAttemptCount("wss://flaky.relay.io"), 3);
  assert.deepEqual(guard.getTrippedRelays(), ["wss://flaky.relay.io"]);

  // Attempts #4 and #5 are parked with ZERO NativeWS network dials!
  fakeNow += 60_000;
  const sParked1 = new GuardedWS("wss://flaky.relay.io");
  const sParked2 = new GuardedWS("wss://flaky.relay.io");
  assert.equal(createdSockets.length, 3, "Tripped relay must open 0 new sockets");
  assert.equal(sParked1.readyState, 3);
  assert.equal(sParked2.readyState, 3);

  // Manual reconnect (resetAll) clears tripped state and allows fresh dial
  guard.resetAll();
  assert.deepEqual(guard.getTrippedRelays(), []);
  fakeNow += 5_000;
  new GuardedWS("wss://flaky.relay.io");
  assert.equal(createdSockets.length, 4);
}

// Dual BYO TURN parsing + IP-privacy relay mode
const parsedTurn = parseTurnCredentialsPayload({
  iceServers: [
    {
      urls: ["turns:turn.moduleth.xyz:5349", "https://not-an-ice-url"],
      username: "ephemeral-user",
      credential: "secret-token",
    },
  ],
});
assert.deepEqual(parsedTurn, [
  {
    urls: "turns:turn.moduleth.xyz:5349",
    username: "ephemeral-user",
    credential: "secret-token",
  },
]);

// TURN probe helper tests (STUN-only rejection, relay success, 401 failure, cleanup)
assert.equal(hasTurnRelayUrl([{ urls: "stun:stun.l.google.com:19302" }]), false);
assert.equal(hasTurnRelayUrl(parsedTurn), true);

{
  const stunOnlyRes = await probeTurnServers([
    { urls: "stun:stun.l.google.com:19302" },
  ]);
  assert.equal(stunOnlyRes.ok, false);
  assert.match(stunOnlyRes.summary, /No turn:\/turns:/i);

  let closedCount = 0;
  let seenPolicy = "";
  class MockOkPC implements MinimalRTCPeerConnection {
    iceGatheringState = "gathering";
    onicecandidate: MinimalRTCPeerConnection["onicecandidate"] = null;
    onicecandidateerror: MinimalRTCPeerConnection["onicecandidateerror"] = null;
    onicegatheringstatechange: MinimalRTCPeerConnection["onicegatheringstatechange"] =
      null;
    constructor(cfg: { iceTransportPolicy: "relay" }) {
      seenPolicy = cfg.iceTransportPolicy;
    }
    createDataChannel() {
      return {};
    }
    async createOffer() {
      return { type: "offer", sdp: "" };
    }
    async setLocalDescription() {
      queueMicrotask(() => {
        this.onicecandidate?.({
          candidate: {
            type: "relay",
            url: "turns:turn.moduleth.xyz:5349",
            candidate:
              "candidate:1 1 udp 16777215 198.51.100.1 50000 typ relay raddr 0.0.0.0 rport 0",
          },
        });
      });
    }
    close() {
      closedCount++;
    }
  }

  const okRes = await probeTurnServers(parsedTurn, {
    PeerConnectionCtor: MockOkPC,
    timeoutMs: 2_000,
  });
  assert.equal(okRes.ok, true);
  assert.equal(seenPolicy, "relay");
  assert.equal(okRes.relayUrl, "turns:turn.moduleth.xyz:5349");
  assert.equal(closedCount, 1);

  class Mock401PC implements MinimalRTCPeerConnection {
    iceGatheringState = "gathering";
    onicecandidate: MinimalRTCPeerConnection["onicecandidate"] = null;
    onicecandidateerror: MinimalRTCPeerConnection["onicecandidateerror"] = null;
    onicegatheringstatechange: MinimalRTCPeerConnection["onicegatheringstatechange"] =
      null;
    createDataChannel() {
      return {};
    }
    async createOffer() {
      return { type: "offer", sdp: "" };
    }
    async setLocalDescription() {
      queueMicrotask(() => {
        this.onicecandidateerror?.({
          url: "turns:turn.moduleth.xyz:5349",
          errorCode: 401,
          errorText: "Unauthorized",
        });
        this.iceGatheringState = "complete";
        this.onicecandidate?.({ candidate: null });
      });
    }
    close() {
      closedCount++;
    }
  }

  const errRes = await probeTurnServers(parsedTurn, {
    PeerConnectionCtor: Mock401PC,
    timeoutMs: 2_000,
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.errors.length, 1);
  assert.equal(errRes.errors[0].errorCode, 401);
  assert.match(errRes.summary, /401 Unauthorized/);
  assert.equal(closedCount, 2);
}

assert.equal(resolveRelayOnly({ defaultRelayOnly: false }, { customRelays: [], turnServers: [], relayOnly: true }), true);
assert.equal(shouldAutoConnectOnBoot({ customRelays: [], turnServers: [] }), false);
assert.equal(
  shouldAutoConnectOnBoot({ customRelays: [], turnServers: [], autoConnect: true }),
  true
);
assert.equal(
  canConnectWithPrivacySettings({ relayOnly: true, hasAnyTurnConfigured: false })
    .allowed,
  false
);
assert.equal(
  canConnectWithPrivacySettings({ relayOnly: true, hasAnyTurnConfigured: true })
    .allowed,
  true
);
assert.equal(
  canConnectWithPrivacySettings({ relayOnly: false, hasAnyTurnConfigured: false })
    .allowed,
  true
);
const relayRoomOpts = buildJoinRoomOptions({
  relays: ["wss://relay.damus.io"],
  turnServers: parsedTurn,
  relayOnly: true,
});
assert.equal(relayRoomOpts.rtcConfig?.iceTransportPolicy, "relay");
assert.deepEqual(relayRoomOpts.rtcConfig?.iceServers, []);
assert.deepEqual(relayRoomOpts.turnConfig, parsedTurn);

// Header pill must switch to amber warning when 0 peers are connected and a WebRTC/TURN error occurred
assert.deepEqual(
  resolveTransportPillPresentation({
    state: "ready",
    peerIds: [],
    openRelayCount: 2,
    lastError: "could not connect to peer X after exchanging SDP; verify TURN server URLs and credentials",
  }),
  { tone: "warn", dotColor: "#f59e0b", label: "0 Peers" }
);
assert.deepEqual(
  resolveTransportPillPresentation({
    state: "ready",
    peerIds: [],
    openRelayCount: 2,
  }),
  { tone: "waiting", dotColor: "#60a5fa", label: "0 Peers" }
);
assert.deepEqual(
  resolveTransportPillPresentation({
    state: "ready",
    peerIds: ["peer-a"],
    openRelayCount: 2,
  }),
  { tone: "ok", dotColor: "#4ade80", label: "1 Peer" }
);
assert.deepEqual(
  resolveTransportPillPresentation({
    state: "error",
    peerIds: [],
    openRelayCount: 0,
    lastError: "Signaling failed",
  }),
  { tone: "error", dotColor: "#ff6b6b", label: "0 Peers" }
);
assert.deepEqual(
  resolveTransportPillPresentation({
    state: "gated",
    peerIds: [],
    openRelayCount: 0,
  }),
  { tone: "offline", dotColor: "#8b95ab", label: "Offline · Join P2P" }
);

/*//////////////////////////////////////////////////////////////
      2. CHAT SIGNED ENVELOPES, P2P-SYNC & EPHEMERAL TESTS
//////////////////////////////////////////////////////////////*/

const ownerPk =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ownerAccount = privateKeyToAccount(ownerPk);

const aliceWalletIdentity = await createNodeTestIdentity(APP_ADDR, 31337, ownerPk);
const bobGuestIdentity = await createNodeTestIdentity(APP_ADDR, 31337);
const eveWrongAppIdentity = await createNodeTestIdentity(
  "0x9999999999999999999999999999999999999999",
  31337
);

const syncMesh = createInMemoryMesh(computeDeterministicRoomId(31337, APP_ADDR));
const aliceTransport = syncMesh.connectPeer("peer-alice");

let persistedSnapshots: SignedEnvelope<ChatMessagePayload>[][] = [];
let loadCount = 0;
const spyPersistence: ChatPersistenceAdapter = {
  async load() {
    loadCount++;
    return persistedSnapshots.at(-1) || [];
  },
  async saveAll(envelopes) {
    persistedSnapshots.push([...envelopes]);
  },
  async clear() {
    persistedSnapshots = [];
  },
};

const aliceChat = createChatStore({
  identity: aliceWalletIdentity,
  transport: aliceTransport,
  config: { historyMode: "p2p-sync", maxMessages: 10 },
  persistence: spyPersistence,
});
await aliceChat.ready;
assert.equal(loadCount, 1);

// Alice sends 12 messages (bounded maxMessages=10 must retain the latest 10)
for (let i = 1; i <= 12; i++) {
  await aliceChat.sendMessage(`Msg #${i} from EIP-712 wallet`);
}
assert.equal(aliceChat.getMessages().length, 10);
assert.equal(aliceChat.getMessages()[0].envelope.payload.text, "Msg #3 from EIP-712 wallet");
assert.equal(
  aliceChat.getMessages()[0].sender.verifiedWallet?.toLowerCase(),
  ownerAccount.address.toLowerCase()
);
assert.equal(persistedSnapshots.at(-1)?.length, 10);

// Forged / wrong-app envelope injected over transport must be rejected by verifyEnvelope
const forgedEnv = await eveWrongAppIdentity.signEnvelope({
  id: "forged-1",
  text: "Cross-app replay attack",
});
const rawAttackChannel = syncMesh.connectPeer("peer-eve").createChannel("chat-msg");
await rawAttackChannel.send(forgedEnv as unknown as DataPayload);
await new Promise((r) => setTimeout(r, 25));
assert.equal(
  aliceChat.getMessages().some((m) => m.envelope.payload.id === "forged-1"),
  false
);

// Bob joins late in p2p-sync mode -> automatically receives bounded catch-up history from Alice!
const bobTransport = syncMesh.connectPeer("peer-bob");
const bobChat = createChatStore({
  identity: bobGuestIdentity,
  transport: bobTransport,
  config: { historyMode: "p2p-sync", maxMessages: 10 },
  persistence: {
    async load() {
      return [];
    },
    async saveAll() {},
    async clear() {},
  },
});
await bobChat.ready;
await bobChat.requestSync("peer-alice");
for (let i = 0; i < 40 && bobChat.getMessages().length < 10; i++) {
  await new Promise((r) => setTimeout(r, 20));
}

assert.equal(bobChat.getMessages().length, 10);
assert.equal(
  bobChat.getMessages()[9].envelope.payload.text,
  "Msg #12 from EIP-712 wallet"
);
assert.equal(
  bobChat.getMessages()[9].sender.verifiedWallet?.toLowerCase(),
  ownerAccount.address.toLowerCase()
);

// Ephemeral mode test: zero persistence calls and zero history sync to late joiners
let ephemeralLoadCalls = 0;
let ephemeralSaveCalls = 0;
const ephMesh = createInMemoryMesh("moduleth:31337:ephemeral");
const ephChatA = createChatStore({
  identity: bobGuestIdentity,
  transport: ephMesh.connectPeer("eph-a"),
  config: { historyMode: "ephemeral" },
  persistence: {
    async load() {
      ephemeralLoadCalls++;
      return [];
    },
    async saveAll() {
      ephemeralSaveCalls++;
    },
    async clear() {},
  },
});
await ephChatA.ready;
await ephChatA.sendMessage("Strictly ephemeral message");
assert.equal(ephemeralLoadCalls, 0);
assert.equal(ephemeralSaveCalls, 0);
assert.equal(ephChatA.getMessages().length, 1);

const ephChatB = createChatStore({
  identity: aliceWalletIdentity,
  transport: ephMesh.connectPeer("eph-b"),
  config: { historyMode: "ephemeral" },
});
await ephChatB.ready;
await ephChatB.requestSync();
await new Promise((r) => setTimeout(r, 25));
assert.equal(ephChatB.getMessages().length, 0);

aliceChat.destroy();
bobChat.destroy();
ephChatA.destroy();
ephChatB.destroy();

/*//////////////////////////////////////////////////////////////
       3. ADMIN ABI ENCODER / DECODER EQUIVALENCE TESTS
//////////////////////////////////////////////////////////////*/

const modIdA = ("0x" + "11".repeat(32)) as Hex;
const modIdB = ("0x" + "22".repeat(32)) as Hex;

assert.equal(
  encodeSetTitle("Updated Sovereign Space"),
  encodeFunctionData({
    abi: modulethAppAbi,
    functionName: "setTitle",
    args: ["Updated Sovereign Space"],
  })
);

// Title limit mirrors ModulethApp.MAX_TITLE_LENGTH and counts UTF-8 bytes, not UTF-16 code units
assert.equal(MAX_TITLE_BYTES, 128);
assert.equal(titleByteLength("a".repeat(128)), 128);
assert.equal(titleByteLength("\u00e9".repeat(64)), 128);
assert.equal(titleByteLength("\u00e9".repeat(65)), 130);

assert.equal(
  encodeSetModuleConfig(modIdA, '{"historyMode":"ephemeral"}', "0x1234"),
  encodeFunctionData({
    abi: modulethAppAbi,
    functionName: "setModuleConfig",
    args: [modIdA, '{"historyMode":"ephemeral"}', "0x1234"],
  })
);

assert.equal(
  encodeSetModules(
    [
      { moduleId: modIdA, version: 1 },
      { moduleId: modIdB, version: 2 },
    ],
    [
      {
        moduleId: modIdB,
        configJson: '{"historyMode":"p2p-sync","maxMessages":150}',
        extensionData: "0x",
      },
    ]
  ),
  encodeFunctionData({
    abi: modulethAppAbi,
    functionName: "setModules",
    args: [
      [
        { moduleId: modIdA, version: 1 },
        { moduleId: modIdB, version: 2 },
      ],
      [
        {
          moduleId: modIdB,
          configJson: '{"historyMode":"p2p-sync","maxMessages":150}',
          extensionData: "0x",
        },
      ],
    ],
  })
);

assert.equal(
  encodeFreeze(),
  encodeFunctionData({ abi: modulethAppAbi, functionName: "freeze" })
);
assert.equal(
  encodeRenounceAndFreeze(),
  encodeFunctionData({ abi: modulethAppAbi, functionName: "renounceAndFreeze" })
);
assert.equal(
  encodeGetModuleSummaries(0, 100),
  encodeFunctionData({
    abi: moduleRegistryAbi,
    functionName: "getModuleSummaries",
    args: [0n, 100n],
  })
);
assert.equal(
  encodeGetModuleVersion(modIdB, 2),
  encodeFunctionData({
    abi: moduleRegistryAbi,
    functionName: "getModuleVersion",
    args: [modIdB, 2],
  })
);
assert.equal(
  encodeValidateComposition([{ moduleId: modIdA, version: 1 }]),
  encodeFunctionData({
    abi: moduleRegistryAbi,
    functionName: "validateComposition",
    args: [[{ moduleId: modIdA, version: 1 }]],
  })
);
assert.equal(
  encodeReadModuleManifest(modIdB, 1),
  encodeFunctionData({
    abi: moduleRegistryAbi,
    functionName: "readModuleManifest",
    args: [modIdB, 1],
  })
);

// Verify ABI decoders against viem encodeFunctionResult
const encodedManifestResult = encodeFunctionResult({
  abi: moduleRegistryAbi,
  functionName: "readModuleManifest",
  result: '{"id":"official/chat","version":1}',
});
assert.equal(
  decodeStringResult(encodedManifestResult),
  '{"id":"official/chat","version":1}'
);

const encodedSummariesResult = encodeFunctionResult({
  abi: moduleRegistryAbi,
  functionName: "getModuleSummaries",
  result: [
    {
      moduleId: modIdA,
      namespace: "official",
      slug: "core",
      label: "Core Host Kernel",
      latestKind: 0,
      latestVersion: 1,
      official: true,
    },
    {
      moduleId: modIdB,
      namespace: "official",
      slug: "chat",
      label: "Chat",
      latestKind: 2,
      latestVersion: 3,
      official: true,
    },
  ],
});
assert.deepEqual(decodeModuleSummariesResult(encodedSummariesResult), [
  {
    moduleId: modIdA,
    namespace: "official",
    slug: "core",
    label: "Core Host Kernel",
    latestKind: "kernel",
    latestVersion: 1,
    official: true,
  },
  {
    moduleId: modIdB,
    namespace: "official",
    slug: "chat",
    label: "Chat",
    latestKind: "tab",
    latestVersion: 3,
    official: true,
  },
]);

const sampleChunkPtr = "0x2222222222222222222222222222222222222222";
const encodedVerResult = encodeFunctionResult({
  abi: moduleRegistryAbi,
  functionName: "getModuleVersion",
  result: {
    moduleId: modIdB,
    version: 1,
    namespace: "official",
    slug: "chat",
    kind: 2,
    label: "Chat",
    entrySpecifier: "@moduleth/chat",
    manifestPointers: [sampleChunkPtr],
    provides: [],
    requires: [("0x" + "aa".repeat(32)) as Hex],
    extension: "0x0000000000000000000000000000000000000000",
    official: true,
    publisher: ownerAccount.address,
    publishedAt: 1700000000n,
    assets: [],
    imports: [],
  },
});
const decodedVer = decodeModuleVersionMetadata(encodedVerResult);
assert.deepEqual(decodedVer.manifestPointers, [sampleChunkPtr]);
assert.equal(decodedVer.kind, "tab");
assert.equal(decodedVer.requires.length, 1);

// Verify EIP-3326 wallet_switchEthereumChain + 4902 wallet_addEthereumChain fallback
{
  const calls: Array<{ method: string; params?: unknown[] }> = [];
  await ensureWalletChain(
    {
      async request(req) {
        calls.push(req);
        if (req.method === "eth_chainId") return "0x1";
        if (req.method === "wallet_switchEthereumChain") {
          throw Object.assign(new Error("Unrecognized chain ID"), { code: 4902 });
        }
        return null;
      },
    },
    84532
  );
  assert.equal(calls.length, 3);
  assert.equal(calls[1].method, "wallet_switchEthereumChain");
  assert.equal(calls[2].method, "wallet_addEthereumChain");
  assert.equal(
    (calls[2].params?.[0] as { chainId: string; chainName: string }).chainName,
    "Base Sepolia"
  );
}

/*//////////////////////////////////////////////////////////////
     4. AUTOMERGE WASM CRDT SYNC & COLLABORATIVE WHITEBOARD
//////////////////////////////////////////////////////////////*/

// Dual WASM URL resolution: gateway relative path vs ERC-8244 standalone blob map vs CDN-WASM mode
assert.equal(resolveAutomergeWasmUrl({}), AUTOMERGE_WASM_GATEWAY_URL);
assert.equal(
  resolveAutomergeWasmUrl({
    __MODULETH_BLOB_ASSETS__: {
      [AUTOMERGE_WASM_ROUTE]: "blob:null/erc8244-automerge-wasm",
    },
  }),
  "blob:null/erc8244-automerge-wasm"
);
assert.deepEqual(
  resolveAutomergeWasmCandidates({
    __MODULETH_BLOB_ASSETS__: {
      "vendor/automerge@3.js": "blob:null/automerge-js-only",
    },
  }),
  [...AUTOMERGE_WASM_CDN_URLS]
);

// Binary CRDT frame wire encoding/decoding (Uint8Array + ArrayBuffer)
const rawSyncSample = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
const encodedSyncFrame = encodeCrdtSyncFrame("whiteboard", rawSyncSample);
const decodedSync = decodeCrdtFrame(encodedSyncFrame.buffer);
assert.equal(decodedSync?.type, "sync");
assert.equal(decodedSync?.docId, "whiteboard");
assert.deepEqual(
  Array.from(decodedSync && decodedSync.type === "sync" ? decodedSync.payload : []),
  [0xaa, 0xbb, 0xcc, 0xdd]
);

const decodedHello = decodeCrdtFrame(encodeCrdtHelloFrame("whiteboard"));
assert.deepEqual(decodedHello, { type: "hello", docId: "whiteboard" });

// Real Automerge WASM initialization + SHA-256 CDN verification + multi-peer whiteboard CRDT sync
const wasmBytes = new Uint8Array(
  readFileSync(resolve(__dirname, "../dist/automerge.wasm"))
);
assert.equal(await computeSha256Hex(wasmBytes), AUTOMERGE_WASM_SHA256);

// Verify gateway 404 -> tampered CDN rejection -> valid CDN failover
{
  const triedUrls: string[] = [];
  const tamperedWasm = new Uint8Array(wasmBytes);
  tamperedWasm[tamperedWasm.length - 1] ^= 0xff;

  const verified = await fetchVerifiedAutomergeWasmBytes({
    win: {},
    cdnUrls: ["https://cdn-bad.example/automerge.wasm", "https://cdn-good.example/automerge.wasm"],
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      triedUrls.push(url);
      if (url === AUTOMERGE_WASM_GATEWAY_URL) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.includes("cdn-bad")) {
        return new Response(tamperedWasm, { status: 200 });
      }
      return new Response(wasmBytes, { status: 200 });
    }) as typeof fetch,
  });
  assert.deepEqual(triedUrls, [
    AUTOMERGE_WASM_GATEWAY_URL,
    "https://cdn-bad.example/automerge.wasm",
    "https://cdn-good.example/automerge.wasm",
  ]);
  assert.equal(verified.url, "https://cdn-good.example/automerge.wasm");
  assert.equal(verified.bytes.byteLength, wasmBytes.byteLength);

  await assert.rejects(
    () =>
      fetchVerifiedAutomergeWasmBytes({
        win: { __MODULETH_BLOB_ASSETS__: {} },
        cdnUrls: ["https://cdn-bad.example/automerge.wasm"],
        fetchImpl: (async () =>
          new Response(tamperedWasm, { status: 200 })) as typeof fetch,
      }),
    /SHA-256 mismatch/
  );
}
const crdtMesh = createInMemoryMesh("moduleth:31337:whiteboard-crdt");
const crdtPeerA = crdtMesh.connectPeer("wb-alice", { startOnline: false });
const crdtPeerB = crdtMesh.connectPeer("wb-bob", { startOnline: false });

const sharedAlicePersistence = createMemoryCrdtPersistence();
const crdtAlice = createCrdtService({
  transport: crdtPeerA,
  persistence: sharedAlicePersistence,
  wasmInput: wasmBytes,
});
const crdtBob = createCrdtService({
  transport: crdtPeerB,
  persistence: createMemoryCrdtPersistence(),
  wasmInput: wasmBytes,
});

const wbAlice = await crdtAlice.openDocument<WhiteboardDoc>("whiteboard", {
  genesisBytes: WHITEBOARD_GENESIS_BYTES,
});
const wbBob = await crdtBob.openDocument<WhiteboardDoc>("whiteboard", {
  genesisBytes: WHITEBOARD_GENESIS_BYTES,
});
assert.deepEqual(
  wbAlice.getHeads(),
  wbBob.getHeads(),
  "Offline peers loading WHITEBOARD_GENESIS_BYTES must share identical root heads"
);

// Both Alice and Bob draw offline while gated (0 sockets open), then enter the P2P room
const sAlice1 = addStrokeToDoc(wbAlice, {
  id: "s-alice-1",
  kind: "pen",
  color: "#5b8cff",
  width: 4,
  points: [10, 10, 10.4, 10.3, 40, 50, 80, 90],
  authorKey: "pub-alice",
  authorLabel: "0xf39F…2266",
  createdAt: 1000,
});
addStrokeToDoc(wbBob, {
  id: "s-bob-1",
  kind: "rect",
  color: "#4ade80",
  width: 6,
  points: [100, 100, 220, 180],
  authorKey: "pub-bob",
  authorLabel: "guest:bob",
  createdAt: 1005,
});

// Connect both peers -> deterministic genesis + binary sync merges BOTH offline strokes cleanly!
crdtPeerA.goOnline();
crdtPeerB.goOnline();
await new Promise((r) => setTimeout(r, 60));

assert.deepEqual(
  getOrderedStrokes(wbAlice.getDoc()).map((s) => s.id),
  ["s-alice-1", "s-bob-1"]
);
assert.deepEqual(
  getOrderedStrokes(wbBob.getDoc()).map((s) => s.id),
  ["s-alice-1", "s-bob-1"]
);

//Alice adds a second stroke; per-author Undo removes ONLY Alice's newest stroke (keeping Bob's rect!)
addStrokeToDoc(wbAlice, {
  id: "s-alice-2",
  kind: "ellipse",
  color: "#f59e0b",
  width: 8,
  points: [20, 20, 60, 60],
  authorKey: "pub-alice",
  authorLabel: "0xf39F…2266",
  createdAt: 1010,
});
await new Promise((r) => setTimeout(r, 40));
assert.equal(getOrderedStrokes(wbBob.getDoc()).length, 3);

const undoneId = undoLastAuthorStroke(wbAlice, "pub-alice");
assert.equal(undoneId, "s-alice-2");
await new Promise((r) => setTimeout(r, 40));
assert.deepEqual(
  getOrderedStrokes(wbBob.getDoc()).map((s) => s.id),
  ["s-alice-1", "s-bob-1"]
);

// Hit-test & erase check
assert.equal(hitTestStroke(sAlice1, 40, 50), true);
assert.equal(hitTestStroke(sAlice1, 500, 500), false);
assert.equal(eraseStrokeById(wbBob, "s-alice-1"), true);
await new Promise((r) => setTimeout(r, 40));
assert.deepEqual(
  getOrderedStrokes(wbAlice.getDoc()).map((s) => s.id),
  ["s-bob-1"]
);

// Disconnect Bob, draw while disconnected, reconnect -> syncs cleanly
crdtPeerB.goOffline();
addStrokeToDoc(wbBob, {
  id: "s-bob-offline",
  kind: "line",
  color: "#ff6b6b",
  width: 2,
  points: [0, 0, 300, 300],
  authorKey: "pub-bob",
  authorLabel: "guest:bob",
  createdAt: 1020,
});
assert.equal(getOrderedStrokes(wbAlice.getDoc()).length, 1);
crdtPeerB.goOnline();
await new Promise((r) => setTimeout(r, 60));
assert.deepEqual(
  getOrderedStrokes(wbAlice.getDoc()).map((s) => s.id),
  ["s-bob-1", "s-bob-offline"]
);

// Binary snapshot persistence reload check
await wbAlice.flushPersistence();
const crdtAliceReloaded = createCrdtService({
  transport: crdtMesh.connectPeer("wb-alice-reloaded", { startOnline: false }),
  persistence: sharedAlicePersistence,
  wasmInput: wasmBytes,
});
const wbReloaded = await crdtAliceReloaded.openDocument<WhiteboardDoc>(
  "whiteboard",
  { genesisBytes: WHITEBOARD_GENESIS_BYTES }
);
assert.deepEqual(
  getOrderedStrokes(wbReloaded.getDoc()).map((s) => s.id),
  ["s-bob-1", "s-bob-offline"]
);

// Clear board propagates across peers
clearWhiteboardDoc(wbAlice);
await new Promise((r) => setTimeout(r, 40));
assert.equal(getOrderedStrokes(wbBob.getDoc()).length, 0);

crdtAlice.destroy();
crdtBob.destroy();
crdtAliceReloaded.destroy();

/*//////////////////////////////////////////////////////////////
      5. OFFICIAL/RPC ROUND-ROBIN FAILOVER & OVERRIDE TESTS
//////////////////////////////////////////////////////////////*/

for (const cid of [31337, 8453, 84532, 1, 11155111]) {
  assert(
    Array.isArray(DEFAULT_PUBLIC_RPC_POOLS[cid]) &&
      DEFAULT_PUBLIC_RPC_POOLS[cid].length >= 1,
    `Missing default RPC pool for chain #${cid}`
  );
}
assert.equal(DEFAULT_PUBLIC_RPC_POOLS[31337][0], "http://127.0.0.1:8545");
assert.equal(
  DEFAULT_PUBLIC_RPC_POOLS[8453][0],
  "https://base-rpc.publicnode.com"
);
assert.equal(
  DEFAULT_PUBLIC_RPC_POOLS[8453].at(-1),
  "https://mainnet.base.org"
);
assert.equal(
  DEFAULT_PUBLIC_RPC_POOLS[84532][0],
  "https://base-sepolia-rpc.publicnode.com"
);
assert.equal(
  DEFAULT_PUBLIC_RPC_POOLS[84532].at(-1),
  "https://sepolia.base.org"
);

assert.deepEqual(
  resolveRpcEndpointPool({
    chainId: 8453,
    customRpcUrl: "https://my-private-base.example.com/",
    strictCustomOnly: true,
  }),
  { endpoints: ["https://my-private-base.example.com"], source: "local" }
);

const memStorageMap = new Map<string, string>();
const memStorage: RpcStorageLike = {
  getItem: (k) => memStorageMap.get(k) ?? null,
  setItem: (k, v) => memStorageMap.set(k, v),
  removeItem: (k) => memStorageMap.delete(k),
};

const hitOrder: string[] = [];
let failPrimary = false;
const mockRpcFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  hitOrder.push(url);
  const body = JSON.parse(String(init?.body || "{}")) as {
    id: number;
    method: string;
  };

  if (url === "https://rpc-a.example.com" && failPrimary) {
    return new Response("Service Unavailable", { status: 503 });
  }
  if (body.method === "eth_chainId") {
    return Response.json({ jsonrpc: "2.0", id: body.id, result: "0x2105" }); // 8453
  }
  if (body.method === "eth_call_revert") {
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      error: { code: 3, message: "execution reverted: UnauthorizedPoster" },
    });
  }
  return Response.json({
    jsonrpc: "2.0",
    id: body.id,
    result: "0x10",
  });
};

const rpcSvc = createRpcService({
  chainId: 8453,
  storage: memStorage,
  fetchImpl: mockRpcFetch,
  defaultPools: {
    8453: ["https://rpc-a.example.com", "https://rpc-b.example.com"],
  },
});

// Round-robin rotation across healthy endpoints
assert.equal(await rpcSvc.getBlockNumber(), 16n);
assert.equal(await rpcSvc.getBlockNumber(), 16n);
assert.deepEqual(hitOrder, [
  "https://rpc-a.example.com",
  "https://rpc-b.example.com",
]);

// Failover when rpc-a returns 503
hitOrder.length = 0;
failPrimary = true;
assert.equal(await rpcSvc.getBlockNumber(), 16n);
assert.deepEqual(hitOrder, [
  "https://rpc-a.example.com",
  "https://rpc-b.example.com",
]);
assert.equal(rpcSvc.getStatus().activeEndpoint, "https://rpc-b.example.com");

// Deterministic EVM revert throws RpcExecutionError immediately without retrying next node
hitOrder.length = 0;
failPrimary = false;
await assert.rejects(
  () => rpcSvc.request("eth_call_revert", []),
  (err: unknown) => err instanceof RpcExecutionError
);
assert.equal(hitOrder.length, 1);

// Custom localStorage RPC override + shared ERC-8244 legacy key sync
await rpcSvc.setCustomRpc("https://custom-node.example.com/", true);
assert.equal(
  memStorage.getItem("moduleth:rpc:8453"),
  "https://custom-node.example.com"
);
assert.deepEqual(rpcSvc.getStatus().endpoints, [
  "https://custom-node.example.com",
]);

/*//////////////////////////////////////////////////////////////
      6. OFFICIAL/BOARD & EXTENSION CALLDATA ABI EQUIVALENCE
//////////////////////////////////////////////////////////////*/

assert.equal(
  encodeBoardPolicyExtensionData("owner-only"),
  encodeAbiParameters(parseAbiParameters("uint8"), [0])
);
assert.equal(
  encodeBoardPolicyExtensionData("anyone"),
  encodeAbiParameters(parseAbiParameters("uint8"), [1])
);
assert.equal(
  deriveExtensionCalldata("official/board", '{"postingPolicy":"anyone"}'),
  encodeAbiParameters(parseAbiParameters("uint8"), [1])
);
assert.equal(
  deriveExtensionCalldata("official/board", '{"postingPolicy":"owner-only"}'),
  encodeAbiParameters(parseAbiParameters("uint8"), [0])
);

assert.equal(
  encodeBoards(APP_ADDR),
  encodeFunctionData({
    abi: boardExtensionAbi,
    functionName: "boards",
    args: [APP_ADDR],
  })
);
assert.equal(
  encodePostCount(APP_ADDR),
  encodeFunctionData({
    abi: boardExtensionAbi,
    functionName: "postCount",
    args: [APP_ADDR],
  })
);
assert.equal(
  encodeGetPosts(APP_ADDR, 0, 25),
  encodeFunctionData({
    abi: boardExtensionAbi,
    functionName: "getPosts",
    args: [APP_ADDR, 0n, 25n],
  })
);
assert.equal(
  encodeCreatePost(APP_ADDR, "Permanent announcement on Base!", true),
  encodeFunctionData({
    abi: boardExtensionAbi,
    functionName: "createPost",
    args: [APP_ADDR, "Permanent announcement on Base!", true],
  })
);

const encodedBoardsRes = encodeFunctionResult({
  abi: boardExtensionAbi,
  functionName: "boards",
  result: [true, 1],
});
assert.deepEqual(decodeBoardsResult(encodedBoardsRes), {
  installed: true,
  policy: "anyone",
});

const encodedPostCountRes = encodeFunctionResult({
  abi: boardExtensionAbi,
  functionName: "postCount",
  result: 42n,
});
assert.equal(decodePostCountResult(encodedPostCountRes), 42);

const encodedPostsRes = encodeFunctionResult({
  abi: boardExtensionAbi,
  functionName: "getPosts",
  result: [
    {
      id: 0n,
      author: ownerAccount.address,
      createdAt: 1700000100n,
      pinned: true,
      content: "Genesis Pinned Post",
    },
    {
      id: 1n,
      author: APP_ADDR,
      createdAt: 1700000200n,
      pinned: false,
      content: "Community reply #1",
    },
    {
      id: 2n,
      author: APP_ADDR,
      createdAt: 1700000300n,
      pinned: false,
      content: "Community reply #2",
    },
  ],
});
const decodedPosts = decodeGetPostsResult(encodedPostsRes);
assert.equal(decodedPosts.length, 3);
const sortedPosts = sortBoardPosts(decodedPosts);
assert.deepEqual(
  sortedPosts.map((p) => p.id),
  [0, 2, 1]
);

/*//////////////////////////////////////////////////////////////
              7. COLLABORATIVE DOCS CRDT + MARKDOWN TESTS
//////////////////////////////////////////////////////////////*/

assert.deepEqual(computeTextSplice("hello world", "hello brave world"), {
  index: 6,
  deleteCount: 0,
  insertText: "brave ",
});
assert.deepEqual(computeTextSplice("hello brave world", "hello world"), {
  index: 6,
  deleteCount: 6,
  insertText: "",
});
assert.equal(computeTextSplice("same", "same"), null);

// Surrogate-pair safety when two emojis share a high (0xD83D) or low (0xDF00) surrogate
assert.deepEqual(computeTextSplice("😀", "😁"), {
  index: 0,
  deleteCount: 2,
  insertText: "😁",
});
assert.deepEqual(computeTextSplice("🌀", "🜀"), {
  index: 0,
  deleteCount: 2,
  insertText: "🜀",
});

// Cursor remapping when remote peer inserts/deletes before vs after caret (including emoji)
assert.deepEqual(
  remapCursorAfterRemoteDiff("hello world", "PREFIX hello world", 6, 11),
  { start: 13, end: 18 }
);
assert.deepEqual(
  remapCursorAfterRemoteDiff("hello world", "hello world SUFFIX", 0, 5),
  { start: 0, end: 5 }
);
assert.deepEqual(
  remapCursorAfterRemoteDiff("A🚀B", "A🛸B", 3, 4),
  { start: 3, end: 4 }
);

// Toolbar formatting (including empty-line placeholder selection) & checklist toggle (including CRLF)
{
  const bolded = applyToolbarAction("hello world", 6, 11, "bold");
  assert.equal(bolded.nextText, "hello **world**");
  assert.equal(bolded.nextStart, 8);
  assert.equal(bolded.nextEnd, 13);

  const heading = applyToolbarAction("Title\nBody", 0, 5, "h1");
  assert.equal(heading.nextText, "# Title\nBody");

  const emptyH1 = applyToolbarAction("", 0, 0, "h1");
  assert.equal(emptyH1.nextText, "# Heading");
  assert.equal(
    emptyH1.nextText.slice(emptyH1.nextStart, emptyH1.nextEnd),
    "Heading"
  );

  const emptyTask = applyToolbarAction("", 0, 0, "checklist");
  assert.equal(emptyTask.nextText, "- [ ] Task item");
  assert.equal(
    emptyTask.nextText.slice(emptyTask.nextStart, emptyTask.nextEnd),
    "Task item"
  );

  const toggled1 = toggleChecklistLine("- [ ] Ship docs\n- [x] Ship board", 0);
  assert.equal(toggled1, "- [x] Ship docs\n- [x] Ship board");
  const toggled2 = toggleChecklistLine(toggled1, 1);
  assert.equal(toggled2, "- [x] Ship docs\n- [ ] Ship board");

  const crlfToggled = toggleChecklistLine("- [ ] CRLF item\r\n- [ ]NoSpace\r\n", 0);
  assert.equal(crlfToggled, "- [x] CRLF item\r\n- [ ]NoSpace\r\n");
  assert.equal(
    toggleChecklistLine(crlfToggled, 1),
    "- [x] CRLF item\r\n- [x]NoSpace\r\n"
  );
}

// Safe zero-dep Markdown parser + URL scheme sanitization (blocks javascript:/data:/malformed http:)
assert.equal(sanitizeMarkdownUrl("https://ethereum.org"), "https://ethereum.org");
assert.equal(sanitizeMarkdownUrl("mailto:hi@example.com"), "mailto:hi@example.com");
assert.equal(sanitizeMarkdownUrl("https:relative-trick"), null);
assert.equal(sanitizeMarkdownUrl("javascript:alert(1)"), null);
assert.equal(sanitizeMarkdownUrl("data:text/html,<script>alert(1)</script>"), null);

{
  const inline = parseInlineTokens(
    "Hello **bold** *em* `code` [ok](https://example.com) [xss](javascript:alert(1))"
  );
  assert.equal(inline.some((t) => t.type === "bold"), true);
  assert.equal(inline.some((t) => t.type === "italic"), true);
  assert.equal(inline.some((t) => t.type === "code" && t.text === "code"), true);
  assert.equal(
    inline.some((t) => t.type === "link" && t.href === "https://example.com"),
    true
  );
  assert.equal(
    inline.some((t) => t.type === "link" && t.href.includes("javascript:")),
    false
  );

  // Space-surrounded `*` operator must not swallow subsequent `**bold**`
  const mathInline = parseInlineTokens("5 * 3 and **bold**");
  assert.equal(mathInline.some((t) => t.type === "italic"), false);
  assert.equal(mathInline.some((t) => t.type === "bold"), true);

  // Nested `**bold**` inside `*italic*`
  const nestedInline = parseInlineTokens("*outer **inner** end*");
  assert.equal(nestedInline.length, 1);
  assert.equal(nestedInline[0].type, "italic");
  if (nestedInline[0].type === "italic") {
    assert.equal(
      nestedInline[0].children.some((c) => c.type === "bold"),
      true
    );
  }

  const blocks = parseMarkdownBlocks(
    "# Roadmap\n\n- [ ] Task A\n- [x] Task B\n\n> Quoted line\n\n```ts\nconst x = 1;\n```\n\n---\n\n###### Deep Heading"
  );
  assert.equal(blocks[0].type, "heading");
  assert.equal(blocks[1].type, "list");
  if (blocks[1].type === "list") {
    assert.equal(blocks[1].items.length, 2);
    assert.equal(blocks[1].items[0].checked, false);
    assert.equal(blocks[1].items[1].checked, true);
  }
  assert.equal(blocks[2].type, "quote");
  assert.equal(blocks[3].type, "code");
  assert.equal(blocks[4].type, "hr");
  assert.deepEqual(blocks[5], {
    type: "heading",
    level: 6,
    text: "Deep Heading",
  });

  // Regression: partial/empty Markdown block prefixes typed interactively (e.g. "# ") must never stall or loop
  assert.deepEqual(parseMarkdownBlocks("# "), [
    { type: "heading", level: 1, text: "" },
  ]);
  assert.deepEqual(parseMarkdownBlocks("###   \nhello\n## "), [
    { type: "heading", level: 3, text: "" },
    { type: "paragraph", text: "hello" },
    { type: "heading", level: 2, text: "" },
  ]);
  for (const partial of [
    "#",
    "# ",
    "###### ",
    "- ",
    "* ",
    "- [ ] ",
    "1. ",
    ">",
    "> ",
    "```",
    "---",
  ]) {
    const parsed = parseMarkdownBlocks(partial);
    assert(Array.isArray(parsed) && parsed.length >= 1);
  }

  assert.equal(countWords("one two\nthree"), 3);
}

// Verify `openDocument` fallback `init` (without genesisBytes) never overwrites persisted snapshots across reloads
{
  const fallbackPersistence = createMemoryCrdtPersistence();
  const fallbackHub = createInMemoryMesh("moduleth:31337:fallback-init");

  const svcInitial = createCrdtService({
    transport: fallbackHub.connectPeer("fb-0", { startOnline: false }),
    persistence: fallbackPersistence,
    wasmInput: wasmBytes,
  });
  const docInitial = await svcInitial.openDocument<{ items: Record<string, string> }>(
    "custom-fallback",
    {
      init(draft) {
        draft.items = {};
      },
    }
  );
  docInitial.change((draft) => {
    draft.items["k1"] = "persisted-value";
  });
  await docInitial.flushPersistence();
  svcInitial.destroy();

  // Reload 12 times with fresh random actor IDs to guarantee zero LWW root-key overwrites
  for (let attempt = 1; attempt <= 12; attempt++) {
    const svcReload = createCrdtService({
      transport: fallbackHub.connectPeer(`fb-${attempt}`, { startOnline: false }),
      persistence: fallbackPersistence,
      wasmInput: wasmBytes,
    });
    const docReload = await svcReload.openDocument<{ items: Record<string, string> }>(
      "custom-fallback",
      {
        init(draft) {
          draft.items = {};
        },
      }
    );
    assert.equal(
      docReload.getDoc().items?.["k1"],
      "persisted-value",
      `Fallback init reload #${attempt} wiped persisted snapshot`
    );
    svcReload.destroy();
  }
}

// Live two-peer Automerge WASM CRDT character-level splice convergence + debounced persistence
{
  let docsSaveCalls = 0;
  let lastSavedDocsBytes: Uint8Array | null = null;
  const spyDocsPersistence = {
    async load() {
      return lastSavedDocsBytes;
    },
    async save(_docId: string, binary: Uint8Array) {
      docsSaveCalls++;
      lastSavedDocsBytes = new Uint8Array(binary);
    },
    async clear() {
      lastSavedDocsBytes = null;
    },
  };

  const docsHub = createInMemoryMesh("moduleth:31337:docs-crdt");
  const peerA = docsHub.connectPeer("docs-peer-a");
  const peerB = docsHub.connectPeer("docs-peer-b");

  const crdtA = createCrdtService({
    transport: peerA,
    persistence: spyDocsPersistence,
    wasmInput: wasmBytes,
    persistDebounceMs: 60,
  });
  const crdtB = createCrdtService({
    transport: peerB,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    persistDebounceMs: 60,
  });

  const handleA = await crdtA.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });
  const handleB = await crdtB.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });
  assert.deepEqual(
    handleA.getHeads(),
    handleB.getHeads(),
    "Offline peers loading DOCS_GENESIS_BYTES must share identical root heads"
  );

  // Rapid per-keystroke Automerge.change() calls coalesce into 1 debounced full-snapshot save
  const typedBurst = "Automerge RLE compresses per-keystroke CRDT edits cleanly.";
  let buf = "";
  for (const ch of typedBurst) {
    buf += ch;
    const snap = buf;
    handleA.change((draft) => {
      spliceDocField(draft, "content", snap, "alice");
    });
  }
  assert.equal(
    docsSaveCalls,
    0,
    "Full Automerge.save() snapshot must be debounced during rapid keystroke bursts"
  );
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(
    docsSaveCalls,
    1,
    "Rapid keystroke burst must coalesce into a single persisted snapshot"
  );
  assert(
    lastSavedDocsBytes && lastSavedDocsBytes.byteLength < 600,
    `Expected compact RLE snapshot without per-keystroke metadata bloat, got ${lastSavedDocsBytes?.byteLength}B`
  );

  handleA.change((draft) => {
    spliceDocField(draft, "title", "Spec 🚀", "alice");
    spliceDocField(draft, "content", "Line 1\nLine 2", "alice");
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(readDocText(handleB.getDoc(), "title"), "Spec 🚀");
  assert.equal(readDocText(handleB.getDoc(), "content"), "Line 1\nLine 2");

  // Concurrent offline edits at different positions converge cleanly on reconnect
  await peerB.leaveRoom();
  handleA.change((draft) => {
    spliceDocField(draft, "content", "Line 1 (edited by A)\nLine 2", "alice");
  });
  handleB.change((draft) => {
    spliceDocField(draft, "content", "Line 1\nLine 2 (edited by B)", "bob");
  });

  await peerB.enterRoom();
  await handleB.syncNow();
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(
    readDocText(handleA.getDoc(), "content"),
    readDocText(handleB.getDoc(), "content")
  );
  assert.equal(
    readDocText(handleA.getDoc(), "content"),
    "Line 1 (edited by A)\nLine 2 (edited by B)"
  );

  crdtA.destroy();
  crdtB.destroy();
}

// Verify 50ms sync throttle + WebRTC `bufferedamountlow` backpressure coalescing
{
  let enableBackpressureStall = false;
  let slowDrainGate: (() => void) | null = null;
  let outboundSyncFramesFromSlowSender = 0;
  const listeners = new Map<string, Set<(d: DataPayload, from: string) => void>>();

  function makeBackpressureTransport(
    selfId: string,
    otherId: string,
    gateOutbound: boolean
  ): TransportService {
    const mySet = new Set<(d: DataPayload, from: string) => void>();
    listeners.set(selfId, mySet);
    const st: TransportStatus = {
      state: "ready",
      roomId: "moduleth:31337:backpressure",
      selfPeerId: selfId,
      peerIds: [otherId],
      relays: [],
      openRelayCount: 1,
      relaySource: "default",
      relayOnly: false,
      hasTurn: false,
      turnSourceSummary: "test",
    };
    return {
      roomId: st.roomId,
      getSelfPeerId: () => selfId,
      getPeers: () => [otherId],
      getStatus: () => st,
      getRoom: () => null,
      getLocalSettings: () => ({ customRelays: [], turnServers: [] }),
      async updateLocalSettings() {},
      async resetLocalSettings() {},
      async enterRoom() {},
      async leaveRoom() {},
      openGateModal() {},
      async reconnect() {},
      onStatusChange: (cb) => {
        cb(st);
        return () => {};
      },
      onPeerJoin: () => () => {},
      onPeerLeave: () => () => {},
      createChannel<T extends DataPayload = DataPayload>(
        name: string
      ): TransportChannel<T> {
        return {
          name,
          async send(data: T) {
            const bytes =
              data instanceof Uint8Array
                ? new Uint8Array(data)
                : (data as unknown as Uint8Array);
            if (gateOutbound && bytes[0] === 0x01) {
              outboundSyncFramesFromSlowSender++;
              if (enableBackpressureStall && slowDrainGate === null) {
                // Simulate WebRTC channel.bufferedAmount > 64KB waiting on `bufferedamountlow`
                await new Promise<void>((resolve) => {
                  slowDrainGate = resolve;
                });
              }
            }
            const peerSet = listeners.get(otherId);
            if (peerSet) {
              for (const fn of peerSet) fn(bytes as unknown as DataPayload, selfId);
            }
          },
          onReceive(handler) {
            const wrapped = (d: DataPayload, from: string) =>
              handler(d as T, from);
            mySet.add(wrapped);
            return () => mySet.delete(wrapped);
          },
        };
      },
    };
  }

  const crdtFastWriter = createCrdtService({
    transport: makeBackpressureTransport("writer", "reader", true),
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 50,
  });
  const crdtSlowReader = createCrdtService({
    transport: makeBackpressureTransport("reader", "writer", false),
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 50,
  });

  const writerDoc = await crdtFastWriter.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });
  const readerDoc = await crdtSlowReader.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });
  // Let initial hello handshake settle before engaging backpressure stall
  await new Promise((r) => setTimeout(r, 60));
  outboundSyncFramesFromSlowSender = 0;
  enableBackpressureStall = true;

  // Type 30 individual keystrokes while send #1 is stalled on WebRTC backpressure
  let acc = "";
  for (let i = 0; i < 30; i++) {
    acc += String.fromCharCode(65 + (i % 26));
    const nextVal = acc;
    writerDoc.change((draft) => {
      spliceDocField(draft, "content", nextVal, "writer");
    });
  }

  // Even after the 50ms throttle window elapses, 0 extra frames are queued while send #1 is draining!
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(
    outboundSyncFramesFromSlowSender,
    1,
    "Must not queue extra sync frames while WebRTC send is awaiting bufferedamountlow"
  );

  // Fire `bufferedamountlow` -> Automerge packs all 29 remaining keystrokes into the very next sync frame!
  enableBackpressureStall = false;
  assert(slowDrainGate !== null);
  const releaseDrain = slowDrainGate as () => void;
  slowDrainGate = null;
  releaseDrain();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(readDocText(readerDoc.getDoc(), "content"), acc);
  assert(
    outboundSyncFramesFromSlowSender <= 3,
    `Expected <= 3 total sync frames for 30 backpressured keystrokes, got ${outboundSyncFramesFromSlowSender}`
  );

  crdtFastWriter.destroy();
  crdtSlowReader.destroy();
}

// Verify native Automerge CRDT `OpId` cursor remapping across multi-hunk remote sync batches & EOF emoji
{
  const cursorMesh = createInMemoryMesh("moduleth:31337:docs-cursors");
  const pAlice = cursorMesh.connectPeer("cur-alice");
  const pBob = cursorMesh.connectPeer("cur-bob");

  const svcAlice = createCrdtService({
    transport: pAlice,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
  });
  const svcBob = createCrdtService({
    transport: pBob,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
  });

  const aliceHandle = await svcAlice.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });
  const bobHandle = await svcBob.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });

  aliceHandle.change((d) => {
    spliceDocField(d, "content", "🚀 Hello world", "alice");
  });
  await new Promise((r) => setTimeout(r, 30));

  // Snapshot Alice's doc while her selection covers "world" [9..14]
  const prevAliceDoc = aliceHandle.getDoc();
  const prevAliceText = readDocText(prevAliceDoc, "content");
  assert.equal(prevAliceText.slice(9, 14), "world");

  // Bob goes offline, edits BOTH before ("🛸 ") AND after ("!") Alice's selection, then syncs in one batch
  await pBob.leaveRoom();
  bobHandle.change((d) => {
    spliceDocField(d, "content", "🛸 🚀 Hello world", "bob");
  });
  bobHandle.change((d) => {
    spliceDocField(d, "content", "🛸 🚀 Hello world!", "bob");
  });
  await pBob.enterRoom();
  await bobHandle.syncNow();
  await new Promise((r) => setTimeout(r, 40));

  const nextAliceDoc = aliceHandle.getDoc();
  const nextAliceText = readDocText(nextAliceDoc, "content");
  assert.equal(nextAliceText, "🛸 🚀 Hello world!");

  const remappedMultiHunk = remapSelectionWithCrdtCursors(
    prevAliceDoc,
    nextAliceDoc,
    "content",
    prevAliceText,
    nextAliceText,
    9,
    14
  );
  assert.deepEqual(remappedMultiHunk, { start: 12, end: 17 });
  assert.equal(
    nextAliceText.slice(remappedMultiHunk.start, remappedMultiHunk.end),
    "world"
  );

  // EOF caret after trailing emoji ("Hello 🚀", pos = 8): stays pinned at 8 when Bob appends " world"
  aliceHandle.change((d) => {
    spliceDocField(d, "content", "Hello 🚀", "alice");
  });
  await new Promise((r) => setTimeout(r, 30));
  const eofPrevDoc = aliceHandle.getDoc();
  const eofPrevText = readDocText(eofPrevDoc, "content");
  assert.equal(eofPrevText.length, 8);

  bobHandle.change((d) => {
    spliceDocField(d, "content", "Hello 🚀 below", "bob");
  });
  await new Promise((r) => setTimeout(r, 30));
  const eofNextDoc = aliceHandle.getDoc();
  const eofNextText = readDocText(eofNextDoc, "content");
  assert.deepEqual(
    remapSelectionWithCrdtCursors(
      eofPrevDoc,
      eofNextDoc,
      "content",
      eofPrevText,
      eofNextText,
      8,
      8
    ),
    { start: 8, end: 8 }
  );

  svcAlice.destroy();
  svcBob.destroy();
}

/*//////////////////////////////////////////////////////////////
      8. AUTOMERGE NEXT / STORAGE / P2P WRITE-AUTH HARDENING
//////////////////////////////////////////////////////////////*/

// 8a. Binary Float32 Uint8Array stroke coordinates (1 scalar op instead of 2N RGA list ops) + clock-skew-safe Clear
{
  const pts = [10.4, 20.8, 145.2, 310.6, 400.0, 512.9];
  const packed = encodeStrokePoints(pts);
  assert(packed instanceof Uint8Array);
  assert.equal(packed.byteLength, pts.length * 4);
  assert.deepEqual(decodeStrokePoints(packed), pts);

  const wbMesh = createInMemoryMesh("moduleth:31337:wb-binary-skew");
  const pA = wbMesh.connectPeer("wb-skew-a");
  const pB = wbMesh.connectPeer("wb-skew-b");
  const sA = createCrdtService({
    transport: pA,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
  });
  const sB = createCrdtService({
    transport: pB,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
  });

  const hA = await sA.openDocument<WhiteboardDoc>("whiteboard", {
    genesisBytes: WHITEBOARD_GENESIS_BYTES,
    validator: isValidWhiteboardDoc,
  });
  const hB = await sB.openDocument<WhiteboardDoc>("whiteboard", {
    genesisBytes: WHITEBOARD_GENESIS_BYTES,
    validator: isValidWhiteboardDoc,
  });

  // Draw a 100-point pen curve (200 numbers) -> verify stored as Uint8Array scalar with < 20 total CRDT ops!
  const longCurve = Array.from({ length: 200 }, (_, i) => i * 3.1);
  addStrokeToDoc(hA, {
    id: "curve-1",
    kind: "pen",
    color: "#5b8cff",
    width: 4,
    points: longCurve,
    authorKey: "pub-a",
    authorLabel: "alice",
    createdAt: 50_000,
  });
  assert(hA.getDoc().strokes["curve-1"].points instanceof Uint8Array);
  const docStats = Automerge.stats(hA.getDoc() as Automerge.Doc<WhiteboardDoc>);
  assert(
    docStats.numOps < 25,
    `Expected binary Uint8Array stroke points to stay < 25 CRDT ops, got ${docStats.numOps}`
  );

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(getOrderedStrokes(hB.getDoc()).length, 1);

  // Alice clears board; Bob's clock is 60s behind (`createdAt: 1_000`) and draws immediately after clear
  clearWhiteboardDoc(hA);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(getOrderedStrokes(hB.getDoc()).length, 0);

  addStrokeToDoc(hB, {
    id: "post-clear-skewed",
    kind: "rect",
    color: "#4ade80",
    width: 3,
    points: [10, 10, 80, 80],
    authorKey: "pub-b",
    authorLabel: "bob",
    createdAt: 1_000,
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(
    getOrderedStrokes(hA.getDoc()).map((s) => s.id),
    ["post-clear-skewed"],
    "Post-clear stroke from clock-skewed peer must remain visible"
  );

  sA.destroy();
  sB.destroy();
}

// 8b. Multi-line `Automerge.updateText` merge + atomic `ImmutableString` `lastEditor`
{
  const baseLines = "Buy milk\nShip contracts\nWrite docs";
  let dAlice = Automerge.load<SharedDocsDoc>(DOCS_GENESIS_BYTES);
  dAlice = Automerge.change(dAlice, (d) => {
    spliceDocField(d, "content", baseLines, "alice");
  });
  let dBob = Automerge.merge(
    Automerge.load<SharedDocsDoc>(DOCS_GENESIS_BYTES),
    Automerge.clone(dAlice)
  );

  // Alice prefixes all 3 lines with "- [ ] " via toolbar while Bob concurrently edits line 2
  const { nextText: checklistLines } = applyToolbarAction(
    baseLines,
    0,
    baseLines.length,
    "checklist"
  );
  dAlice = Automerge.change(dAlice, (d) => {
    spliceDocField(d, "content", checklistLines, "alice");
  });
  dBob = Automerge.change(dBob, (d) => {
    spliceDocField(
      d,
      "content",
      "Buy milk\nShip frozen contracts\nWrite docs",
      "bob"
    );
  });

  const merged = Automerge.merge(Automerge.clone(dAlice), Automerge.clone(dBob));
  assert.equal(
    readDocText(merged, "content"),
    "- [ ] Buy milk\n- [ ] Ship frozen contracts\n- [ ] Write docs"
  );
  assert(["alice", "bob"].includes(readLastEditor(merged)));
  assert(Automerge.isImmutableString(merged.lastEditor));
}

// 8c. Multi-tab offline chunked persistence + compaction (zero clobber) & zero-socket BroadcastChannel live tab sync
{
  const sharedTabStorage = createMemoryCrdtPersistence();
  const offlineTabMesh = createInMemoryMesh("moduleth:31337:multi-tab-offline");

  // Tab 1 and Tab 2 open the same storage concurrently while completely offline (no BroadcastChannel)
  const tab1Svc = createCrdtService({
    transport: offlineTabMesh.connectPeer("tab-1", { startOnline: false }),
    persistence: sharedTabStorage,
    wasmInput: wasmBytes,
    persistDebounceMs: 0,
    enableBroadcastChannel: false,
  });
  const tab2Svc = createCrdtService({
    transport: offlineTabMesh.connectPeer("tab-2", { startOnline: false }),
    persistence: sharedTabStorage,
    wasmInput: wasmBytes,
    persistDebounceMs: 0,
    enableBroadcastChannel: false,
  });

  const t1Doc = await tab1Svc.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });
  const t2Doc = await tab2Svc.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });

  // Tab 1 writes 26 incremental edits (crossing COMPACT_INCREMENTAL_THRESHOLD=24) while Tab 2 writes to title!
  t2Doc.change((d) => {
    spliceDocField(d, "title", "Tab 2 Offline Title", "tab2");
  });
  await t2Doc.flushPersistence();

  let running = "";
  for (let i = 1; i <= 24; i++) {
    running += `word${i} `;
    const snap = running.trim();
    t1Doc.change((d) => {
      spliceDocField(d, "content", snap, "tab1");
    });
  }
  await t1Doc.flushPersistence();

  const storedAfterCompact = await sharedTabStorage.loadChunks!("docs");
  assert.equal(
    storedAfterCompact.length,
    1,
    "Expected compaction at 24 incremental chunks into 1 merged snapshot chunk"
  );
  assert.equal(storedAfterCompact[0].kind, "snapshot");

  // Two additional post-compaction edits append 2 incremental chunks on top of the compacted snapshot
  for (let i = 25; i <= 26; i++) {
    running += `word${i} `;
    const snap = running.trim();
    t1Doc.change((d) => {
      spliceDocField(d, "content", snap, "tab1");
    });
  }
  await t1Doc.flushPersistence();
  assert.equal((await sharedTabStorage.loadChunks!("docs")).length, 3);

  // Tab 3 reloads from shared storage -> preserves BOTH Tab 1's compacted content AND Tab 2's concurrent title!
  const tab3Svc = createCrdtService({
    transport: offlineTabMesh.connectPeer("tab-3", { startOnline: false }),
    persistence: sharedTabStorage,
    wasmInput: wasmBytes,
    enableBroadcastChannel: false,
  });
  const t3Doc = await tab3Svc.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });
  assert.equal(readDocText(t3Doc.getDoc(), "title"), "Tab 2 Offline Title");
  assert.equal(readDocText(t3Doc.getDoc(), "content"), running.trim());

  tab1Svc.destroy();
  tab2Svc.destroy();
  tab3Svc.destroy();

  // Zero-socket BroadcastChannel live sync across two gated/offline same-origin tabs
  const bcKey = `moduleth-crdt:31337:bc-test-${Date.now()}`;
  const liveTabA = createCrdtService({
    transport: offlineTabMesh.connectPeer("bc-a", { startOnline: false }),
    persistence: createMemoryCrdtPersistence(),
    dbKey: bcKey,
    wasmInput: wasmBytes,
    enableBroadcastChannel: true,
  });
  const liveTabB = createCrdtService({
    transport: offlineTabMesh.connectPeer("bc-b", { startOnline: false }),
    persistence: createMemoryCrdtPersistence(),
    dbKey: bcKey,
    wasmInput: wasmBytes,
    enableBroadcastChannel: true,
  });

  const bcDocA = await liveTabA.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });
  const bcDocB = await liveTabB.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });

  bcDocA.change((d) => {
    spliceDocField(d, "content", "Synced across gated tabs with 0 WebRTC peers!", "alice");
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(
    readDocText(bcDocB.getDoc(), "content"),
    "Synced across gated tabs with 0 WebRTC peers!"
  );

  liveTabA.destroy();
  liveTabB.destroy();
}

// 8d. Malformed frame rejection, schema validator guard, `wallet-required` & `owner-only` P2P write auth (with offline guest relaying!)
{
  // Oversized frame > MAX_CRDT_FRAME_BYTES rejected by decodeCrdtFrame
  const oversized = new Uint8Array(MAX_CRDT_FRAME_BYTES + 16);
  oversized[0] = 0x01;
  oversized[1] = 4;
  assert.equal(decodeCrdtFrame(oversized), null);

  // Second non-owner linked wallet for authorization checks
  const nonOwnerWalletPk =
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
  const nonOwnerWalletIdentity = await createNodeTestIdentity(
    APP_ADDR,
    31337,
    nonOwnerWalletPk
  );

  // --- `wallet-required` (`readOnlyForGuests: true`) test ---
  const walletMesh = createInMemoryMesh("moduleth:31337:wallet-policy");
  const wPeerOwner = walletMesh.connectPeer("wp-owner");
  const wPeerGuest = walletMesh.connectPeer("wp-guest");
  const wPeerRogueGuest = walletMesh.connectPeer("wp-rogue-guest");

  const wSvcOwner = createCrdtService({
    transport: wPeerOwner,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    identity: aliceWalletIdentity,
    appOwner: ownerAccount.address,
    syncThrottleMs: 0,
  });
  const wSvcGuest = createCrdtService({
    transport: wPeerGuest,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    identity: bobGuestIdentity,
    appOwner: ownerAccount.address,
    syncThrottleMs: 0,
  });
  // Rogue client runs `writePolicy: "anyone"` locally to bypass UI/local check and transmit unauthorized CRDT edits
  const wSvcRogue = createCrdtService({
    transport: wPeerRogueGuest,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    identity: bobGuestIdentity,
    appOwner: ownerAccount.address,
    syncThrottleMs: 0,
  });

  const wDocOwner = await wSvcOwner.openDocument<WhiteboardDoc>("whiteboard", {
    genesisBytes: WHITEBOARD_GENESIS_BYTES,
    validator: isValidWhiteboardDoc,
    writePolicy: "wallet-required",
  });
  const wDocGuest = await wSvcGuest.openDocument<WhiteboardDoc>("whiteboard", {
    genesisBytes: WHITEBOARD_GENESIS_BYTES,
    validator: isValidWhiteboardDoc,
    writePolicy: "wallet-required",
  });
  const wDocRogue = await wSvcRogue.openDocument<WhiteboardDoc>("whiteboard", {
    genesisBytes: WHITEBOARD_GENESIS_BYTES,
    writePolicy: "anyone",
  });
  await new Promise((r) => setTimeout(r, 40));

  // Unlinked guest cannot call `.change()` locally on a wallet-required handle
  assert.throws(
    () =>
      addStrokeToDoc(wDocGuest, {
        id: "guest-local-blocked",
        kind: "line",
        color: "#fff",
        width: 2,
        points: [0, 0, 10, 10],
        authorKey: "g",
        authorLabel: "g",
      }),
    /wallet-required/
  );

  // Linked wallet draws -> unlinked guest viewer STILL receives live stroke in real time!
  addStrokeToDoc(wDocOwner, {
    id: "verified-wallet-stroke",
    kind: "rect",
    color: "#5b8cff",
    width: 4,
    points: [10, 10, 50, 50],
    authorKey: aliceWalletIdentity.sessionPubKey,
    authorLabel: aliceWalletIdentity.getDisplayName(),
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(
    getOrderedStrokes(wDocGuest.getDoc()).map((s) => s.id),
    ["verified-wallet-stroke"]
  );
  assert(
    wDocOwner.getSyncStatus().syncedPeerIds.includes("wp-guest"),
    "hasOurChanges must mark wp-guest synced after round-trip confirmation"
  );

  // Rogue unlinked guest sends malformed frame + valid Automerge mutation over the wire -> BOTH rejected!
  const rawSyncAttack = wPeerRogueGuest.createChannel<Uint8Array>("am-sync");
  await rawSyncAttack.send(
    encodeCrdtSyncFrame("whiteboard", new Uint8Array([0xff, 0x00, 0x99]))
  );
  addStrokeToDoc(wDocRogue, {
    id: "rogue-guest-stroke",
    kind: "pen",
    color: "#ff0000",
    width: 8,
    points: [0, 0, 99, 99],
    authorKey: "rogue",
    authorLabel: "rogue",
  });
  await wDocRogue.syncNow();
  await new Promise((r) => setTimeout(r, 50));

  assert.deepEqual(
    getOrderedStrokes(wDocOwner.getDoc()).map((s) => s.id),
    ["verified-wallet-stroke"],
    "Unauthenticated guest sync changes must be rejected on wallet-required doc"
  );
  assert.deepEqual(
    getOrderedStrokes(wDocGuest.getDoc()).map((s) => s.id),
    ["verified-wallet-stroke"]
  );

  wSvcOwner.destroy();
  wSvcGuest.destroy();
  wSvcRogue.destroy();

  // --- `owner-only` (`readOnly: true`) + offline guest-to-guest relay + schema validator test ---
  const ownerMesh = createInMemoryMesh("moduleth:31337:owner-only-relay");
  const oPeerOwner = ownerMesh.connectPeer("oo-owner");
  const oPeerRelayerGuest = ownerMesh.connectPeer("oo-relayer-guest");

  const oSvcOwner = createCrdtService({
    transport: oPeerOwner,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    identity: aliceWalletIdentity,
    appOwner: ownerAccount.address,
    syncThrottleMs: 0,
  });
  const oSvcRelayer = createCrdtService({
    transport: oPeerRelayerGuest,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    identity: bobGuestIdentity,
    appOwner: ownerAccount.address,
    syncThrottleMs: 0,
  });

  const oDocOwner = await oSvcOwner.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
    validator: isValidDocsDoc,
    writePolicy: "owner-only",
  });
  const oDocRelayer = await oSvcRelayer.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
    validator: isValidDocsDoc,
    writePolicy: "owner-only",
  });
  await new Promise((r) => setTimeout(r, 40));

  // Owner publishes canonical doc -> Guest A (relayer) receives doc + owner's EIP-712 head attestation
  oDocOwner.change((d) => {
    spliceDocField(
      d,
      "content",
      "# Canonical Manifesto\nVerified by owner SHA-256 heads.",
      "owner"
    );
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(
    readDocText(oDocRelayer.getDoc(), "content"),
    "# Canonical Manifesto\nVerified by owner SHA-256 heads."
  );

  // Owner goes COMPLETELY OFFLINE! Late Guest B joins and syncs from Guest A!
  oPeerOwner.goOffline();
  const oPeerLateViewer = ownerMesh.connectPeer("oo-late-viewer");
  const oSvcLateViewer = createCrdtService({
    transport: oPeerLateViewer,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    identity: bobGuestIdentity,
    appOwner: ownerAccount.address,
    syncThrottleMs: 0,
  });
  const oDocLateViewer = await oSvcLateViewer.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
    validator: isValidDocsDoc,
    writePolicy: "owner-only",
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(
    readDocText(oDocLateViewer.getDoc(), "content"),
    "# Canonical Manifesto\nVerified by owner SHA-256 heads.",
    "Late viewer must verify and accept owner-attested heads relayed by an offline-owner guest"
  );

  // Non-owner linked wallet tries to push unauthorized edits onto `owner-only` doc -> REJECTED!
  const oPeerRogueWallet = ownerMesh.connectPeer("oo-rogue-wallet");
  const oSvcRogueWallet = createCrdtService({
    transport: oPeerRogueWallet,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    identity: nonOwnerWalletIdentity,
    appOwner: ownerAccount.address,
    syncThrottleMs: 0,
  });
  const oDocRogueWallet = await oSvcRogueWallet.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
    writePolicy: "anyone",
  });
  await new Promise((r) => setTimeout(r, 40));
  oDocRogueWallet.change((d) => {
    spliceDocField(d, "content", "VANDALIZED BY NON-OWNER WALLET", "attacker");
  });
  await oDocRogueWallet.syncNow();
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(
    readDocText(oDocLateViewer.getDoc(), "content"),
    "# Canonical Manifesto\nVerified by owner SHA-256 heads.",
    "Non-owner wallet edits must be rejected on owner-only CRDT doc"
  );

  // Structural validator test: even in `anyone` mode, schema-corrupting op (`content = 999`) is rejected!
  const valMesh = createInMemoryMesh("moduleth:31337:validator-guard");
  const vHonest = createCrdtService({
    transport: valMesh.connectPeer("v-honest"),
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
  });
  const vCorrupt = createCrdtService({
    transport: valMesh.connectPeer("v-corrupt"),
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
  });
  const hHonest = await vHonest.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
    validator: isValidDocsDoc,
  });
  const hCorrupt = await vCorrupt.openDocument<Record<string, unknown>>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });
  hHonest.change((d) => {
    spliceDocField(d, "content", "Safe text", "honest");
  });
  await new Promise((r) => setTimeout(r, 30));
  hCorrupt.change((d) => {
    d.content = 99999; // Schema-corrupting mutation
  });
  await hCorrupt.syncNow();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(readDocText(hHonest.getDoc(), "content"), "Safe text");

  oSvcOwner.destroy();
  oSvcRelayer.destroy();
  oSvcLateViewer.destroy();
  oSvcRogueWallet.destroy();
  vHonest.destroy();
  vCorrupt.destroy();
}

// 8e. Cookbook deterministic schema `migrations` + `epoch` docId namespace rotation
{
  let migDoc = Automerge.load<
    SharedDocsDoc & { pinnedBanner?: Automerge.ImmutableString }
  >(DOCS_GENESIS_BYTES, { actor: "00000000000000000000000000000099" });
  migDoc = Automerge.change(migDoc, { message: "migrate v1->v2", time: 0 }, (d) => {
    d.schemaVersion = 2;
    d.pinnedBanner = new Automerge.ImmutableString("Welcome");
  });
  const v1ToV2Migration = Automerge.getLastLocalChange(migDoc)!;
  assert(v1ToV2Migration instanceof Uint8Array);

  const migMesh = createInMemoryMesh("moduleth:31337:migrations");
  const svcV1 = createCrdtService({
    transport: migMesh.connectPeer("peer-v1", { startOnline: false }),
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
  });
  const svcV2 = createCrdtService({
    transport: migMesh.connectPeer("peer-v2", { startOnline: false }),
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
  });

  // Offline v1 peer (e.g. standalone app.html) and offline v2 peer (with migration) edit independently, then merge!
  const docV1 = await svcV1.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
  });
  const docV2 = await svcV2.openDocument<
    SharedDocsDoc & { pinnedBanner?: Automerge.ImmutableString }
  >("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
    migrations: [v1ToV2Migration],
  });
  assert.equal(docV2.getDoc().schemaVersion, 2);
  assert.equal(String(docV2.getDoc().pinnedBanner), "Welcome");

  docV1.change((d) => {
    spliceDocField(d, "title", "Written from v1 standalone", "v1");
  });
  docV2.change((d) => {
    spliceDocField(d, "content", "Written from v2 gateway", "v2");
  });

  await svcV1.destroy();
  await svcV2.destroy();

  assert.equal(resolveDocsDocId({}), "docs");
  assert.equal(resolveDocsDocId({ epoch: 1 }), "docs");
  assert.equal(resolveDocsDocId({ epoch: 2 }), "docs:v2");
  assert.equal(resolveWhiteboardDocId({}), "whiteboard");
  assert.equal(resolveWhiteboardDocId({ epoch: 3 }), "whiteboard:v3");
}

// 8f. Automerge sync stall recovery (dropped changes frame, send failure rollback, bounded DoS guard)
{
  function makeFaultyTwoPeerTransport(opts: {
    shouldDrop?: (from: "A" | "B", frameBytes: Uint8Array) => boolean;
    shouldThrow?: (from: "A" | "B", frameBytes: Uint8Array) => boolean;
  }) {
    const peers = { A: new Set<string>(), B: new Set<string>() };
    const handlers = {
      A: [] as Array<(data: Uint8Array, peerId: string) => void>,
      B: [] as Array<(data: Uint8Array, peerId: string) => void>,
    };
    const joinCbs = {
      A: [] as Array<(peerId: string) => void>,
      B: [] as Array<(peerId: string) => void>,
    };
    const leaveCbs = {
      A: [] as Array<(peerId: string) => void>,
      B: [] as Array<(peerId: string) => void>,
    };
    let totalSent = 0;

    function build(me: "A" | "B", other: "A" | "B"): TransportService {
      return {
        roomId: "moduleth:31337:faulty-sync",
        getSelfPeerId: () => me,
        getPeers: () => Array.from(peers[me]),
        getStatus: () => ({
          state: "ready",
          roomId: "moduleth:31337:faulty-sync",
          peerCount: peers[me].size,
          relays: [],
          openRelayCount: 1,
          relaySource: "default",
          hasTurn: false,
          relayOnly: false,
          turnSourceSummary: "Direct",
        }),
        onPeerJoin(cb) {
          joinCbs[me].push(cb);
          return () => {};
        },
        onPeerLeave(cb) {
          leaveCbs[me].push(cb);
          return () => {};
        },
        onStatusChange() {
          return () => {};
        },
        async enterRoom() {},
        async leaveRoom() {},
        async reconnect() {},
        createChannel<T = Uint8Array>() {
          return {
            name: "mth-crdt",
            async send(data: T) {
              const copy = new Uint8Array(data as unknown as Uint8Array);
              totalSent++;
              if (opts.shouldThrow?.(me, copy)) {
                throw new Error("Simulated transient WebRTC send failure");
              }
              if (opts.shouldDrop?.(me, copy)) {
                return;
              }
              setTimeout(() => {
                if (peers[me].has(other)) {
                  for (const h of handlers[other]) h(copy, me);
                }
              }, 5);
            },
            onReceive(handler: (data: T, peerId: string) => void) {
              handlers[me].push(
                handler as unknown as (data: Uint8Array, peerId: string) => void
              );
              return () => {};
            },
          };
        },
      };
    }

    return {
      tA: build("A", "B"),
      tB: build("B", "A"),
      getTotalSent: () => totalSent,
      connect() {
        peers.A.add("B");
        peers.B.add("A");
        for (const cb of joinCbs.A) cb("B");
        for (const cb of joinCbs.B) cb("A");
      },
    };
  }

  function hasSyncChanges(frameBytes: Uint8Array): boolean {
    const fr = decodeCrdtFrame(frameBytes);
    if (!fr || fr.type !== "sync") return false;
    try {
      return Automerge.decodeSyncMessage(fr.payload).changes.length > 0;
    } catch {
      return false;
    }
  }

  // Case 1: Peer A's first outgoing changes frame is silently dropped -> stall detector resets SyncState & converges both peers!
  let droppedOnce = false;
  const dropPair = makeFaultyTwoPeerTransport({
    shouldDrop(from, bytes) {
      if (from === "A" && !droppedOnce && hasSyncChanges(bytes)) {
        droppedOnce = true;
        return true;
      }
      return false;
    },
  });
  const sDropA = createCrdtService({
    transport: dropPair.tA,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
    persistDebounceMs: 0,
    enableBroadcastChannel: false,
  });
  const sDropB = createCrdtService({
    transport: dropPair.tB,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
    persistDebounceMs: 0,
    enableBroadcastChannel: false,
  });
  const dDropA = await sDropA.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
    validator: isValidDocsDoc,
  });
  const dDropB = await sDropB.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
    validator: isValidDocsDoc,
  });
  dDropA.change((d) =>
    spliceDocField(d, "content", "fresh five words from incog\n", "guest:incog")
  );
  dDropB.change((d) =>
    spliceDocField(
      d,
      "content",
      "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen\n",
      "guest:d9dea9"
    )
  );
  dropPair.connect();
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(droppedOnce, true, "Expected to drop A's first changes frame");
  assert.deepEqual(
    dDropA.getHeads(),
    dDropB.getHeads(),
    "Both peers must converge after a dropped changes frame via bounded stall recovery"
  );
  assert.equal(
    countWords(readDocText(dDropB.getDoc(), "content")),
    20,
    "Peer B must receive Peer A's 5 words plus its own 15 words"
  );
  assert.equal(
    readDocText(dDropA.getDoc(), "content"),
    readDocText(dDropB.getDoc(), "content")
  );
  assert(
    dropPair.getTotalSent() < 30,
    `Sync must settle cleanly without ping-ponging (sent=${dropPair.getTotalSent()})`
  );
  sDropA.destroy();
  sDropB.destroy();

  // Case 2: Transient `syncChannel.send` throw rolls back `prevState` so `syncNow()` delivers the changes
  let threwOnce = false;
  const throwPair = makeFaultyTwoPeerTransport({
    shouldThrow(from, bytes) {
      if (from === "A" && !threwOnce && hasSyncChanges(bytes)) {
        threwOnce = true;
        return true;
      }
      return false;
    },
  });
  const sThrowA = createCrdtService({
    transport: throwPair.tA,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
    persistDebounceMs: 0,
    enableBroadcastChannel: false,
  });
  const sThrowB = createCrdtService({
    transport: throwPair.tB,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
    persistDebounceMs: 0,
    enableBroadcastChannel: false,
  });
  const dThrowA = await sThrowA.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
    validator: isValidDocsDoc,
  });
  const dThrowB = await sThrowB.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
    validator: isValidDocsDoc,
  });
  dThrowA.change((d) =>
    spliceDocField(d, "content", "recovered after throw", "guest:a")
  );
  throwPair.connect();
  await new Promise((r) => setTimeout(r, 80));
  await dThrowA.syncNow();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(threwOnce, true);
  assert.deepEqual(dThrowA.getHeads(), dThrowB.getHeads());
  assert.equal(
    readDocText(dThrowB.getDoc(), "content"),
    "recovered after throw"
  );
  sThrowA.destroy();
  sThrowB.destroy();

  // Case 3: Permanently dropping A's changes frames must stay bounded (no infinite ping-pong DoS)
  const dosPair = makeFaultyTwoPeerTransport({
    shouldDrop(from, bytes) {
      return from === "A" && hasSyncChanges(bytes);
    },
  });
  const sDosA = createCrdtService({
    transport: dosPair.tA,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
    persistDebounceMs: 0,
    enableBroadcastChannel: false,
  });
  const sDosB = createCrdtService({
    transport: dosPair.tB,
    persistence: createMemoryCrdtPersistence(),
    wasmInput: wasmBytes,
    syncThrottleMs: 0,
    persistDebounceMs: 0,
    enableBroadcastChannel: false,
  });
  const dDosA = await sDosA.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
    validator: isValidDocsDoc,
  });
  const dDosB = await sDosB.openDocument<SharedDocsDoc>("docs", {
    genesisBytes: DOCS_GENESIS_BYTES,
    validator: isValidDocsDoc,
  });
  dDosA.change((d) => spliceDocField(d, "content", "always dropped", "guest:a"));
  dDosB.change((d) => spliceDocField(d, "content", "peer b text", "guest:b"));
  dosPair.connect();
  await new Promise((r) => setTimeout(r, 300));
  const sentBeforeQuiet = dosPair.getTotalSent();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(
    dosPair.getTotalSent(),
    sentBeforeQuiet,
    "Stall recovery must terminate cleanly after MAX_SYNC_STALL_RECOVERIES without infinite ping-pong"
  );
  assert(
    sentBeforeQuiet < 40,
    `Bounded stall recovery must stay low-volume (sent=${sentBeforeQuiet})`
  );
  sDosA.destroy();
  sDosB.destroy();
}

console.log(
  "modules unit tests (trystero + chat + admin + automerge v3/storage/auth/whiteboard/docs + rpc failover + board ABI) passed"
);
