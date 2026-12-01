import assert from "node:assert/strict";
import { encodeFunctionData, encodeFunctionResult, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { shortAddress, type IdentityService, type SignedEnvelope } from "@moduleth/core";
import {
  buildDelegationTypedData,
  recoverSessionDelegationSigner,
} from "@moduleth/core/eth-crypto";
import {
  fileStoreAbi,
  moduleRegistryAbi,
  modulethAppAbi,
} from "../../ethfs-utils/src/index.ts";
import {
  buildJoinRoomOptions,
  canConnectWithPrivacySettings,
  computeDeterministicRoomId,
  parseTurnCredentialsPayload,
  resolveRelayOnly,
  resolveRelays,
  shouldAutoConnectOnBoot,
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
  encodeFreeze,
  encodeGetModuleSummaries,
  encodeGetModuleVersion,
  encodeReadFile,
  encodeRenounceAndFreeze,
  encodeSetModuleConfig,
  encodeSetModules,
  encodeSetTitle,
  encodeValidateComposition,
} from "../src/admin-abi.ts";
import type { DataPayload } from "trystero";
import type { TransportChannel, TransportService, TransportStatus } from "../src/types.ts";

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

function createInMemoryMesh(roomId: string) {
  const peers = new Map<
    string,
    {
      joinCbs: Set<(peerId: string) => void>;
      channels: Map<string, Set<(data: DataPayload, fromPeer: string) => void>>;
    }
  >();

  function connectPeer(peerId: string): TransportService {
    const node = {
      joinCbs: new Set<(id: string) => void>(),
      channels: new Map<string, Set<(data: DataPayload, from: string) => void>>(),
    };
    const existingIds = Array.from(peers.keys());
    peers.set(peerId, node);

    // Notify existing peers of the newcomer
    for (const oldId of existingIds) {
      const oldNode = peers.get(oldId)!;
      for (const cb of oldNode.joinCbs) cb(peerId);
    }

    const dummyStatus: TransportStatus = {
      state: "ready",
      roomId,
      selfPeerId: peerId,
      peerIds: existingIds,
      relays: ["wss://relay.example.com"],
      openRelayCount: 1,
      relaySource: "default",
      relayOnly: false,
      hasTurn: false,
      turnSourceSummary: "STUN only",
    };

    return {
      roomId,
      getSelfPeerId: () => peerId,
      getPeers: () => Array.from(peers.keys()).filter((id) => id !== peerId),
      getStatus: () => ({
        ...dummyStatus,
        peerIds: Array.from(peers.keys()).filter((id) => id !== peerId),
      }),
      getRoom: () => null,
      getLocalSettings: () => ({ customRelays: [], turnServers: [] }),
      async updateLocalSettings() {},
      async resetLocalSettings() {},
      async enterRoom() {},
      async leaveRoom() {},
      openGateModal() {},
      async reconnect() {},
      onStatusChange: (cb) => {
        cb(dummyStatus);
        return () => {};
      },
      onPeerJoin: (cb) => {
        node.joinCbs.add(cb);
        return () => node.joinCbs.delete(cb);
      },
      onPeerLeave: () => () => {},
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
            const targets = targetPeers
              ? Array.isArray(targetPeers)
                ? targetPeers
                : [targetPeers]
              : Array.from(peers.keys()).filter((id) => id !== peerId);
            for (const tid of targets) {
              if (tid === peerId) continue;
              const targetNode = peers.get(tid);
              const targetListeners = targetNode?.channels.get(name);
              if (targetListeners) {
                const cloned = JSON.parse(JSON.stringify(data)) as DataPayload;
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
await new Promise((r) => setTimeout(r, 40));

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
  encodeReadFile("official/chat@1.manifest.json"),
  encodeFunctionData({
    abi: fileStoreAbi,
    functionName: "readFile",
    args: ["official/chat@1.manifest.json"],
  })
);

// Verify ABI decoders against viem encodeFunctionResult
const encodedManifestResult = encodeFunctionResult({
  abi: fileStoreAbi,
  functionName: "readFile",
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
    manifestEthfsFile: "official/chat@1.manifest.json",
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
assert.equal(decodedVer.manifestEthfsFile, "official/chat@1.manifest.json");
assert.equal(decodedVer.kind, "tab");
assert.equal(decodedVer.requires.length, 1);

console.log(
  "modules unit tests (trystero + signed chat p2p-sync/ephemeral + admin ABI) passed"
);
