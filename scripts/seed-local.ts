import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Address,
  type Hex,
  concatHex,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  http,
  parseAbiParameters,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { anvil } from "viem/chains";
import {
  CANONICAL_FILESTORE_ADDRESS,
  SAFE_SINGLETON_FACTORY,
  SAFE_SINGLETON_FACTORY_BYTECODE,
  boardExtensionAbi,
  computeCapabilityId,
  moduleRegistryAbi,
  modulethFactoryAbi,
  uploadFileToEthFS,
} from "../packages/ethfs-utils/src/index.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

const ANVIL_DEFAULT_PK =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

function readFoundryArtifactBytecode(relPath: string): Hex {
  const full = resolve(rootDir, relPath);
  const json = JSON.parse(readFileSync(full, "utf8"));
  const obj: string = json.bytecode?.object || json.bytecode;
  return (obj.startsWith("0x") ? obj : `0x${obj}`) as Hex;
}

export async function seedLocal(
  rpcUrl = "http://127.0.0.1:8545",
  opts?: { manifestPath?: string }
) {
  const account = privateKeyToAccount(ANVIL_DEFAULT_PK);
  const transport = http(rpcUrl);
  const publicClient = createPublicClient({ chain: anvil, transport });
  const testClient = createTestClient({ chain: anvil, mode: "anvil", transport });
  const walletClient = createWalletClient({ account, chain: anvil, transport });

  // 1. Ensure Safe Singleton Factory at 0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7
  const factoryCode = await publicClient.getCode({ address: SAFE_SINGLETON_FACTORY });
  if (!factoryCode || factoryCode === "0x") {
    await testClient.setCode({
      address: SAFE_SINGLETON_FACTORY,
      bytecode: SAFE_SINGLETON_FACTORY_BYTECODE,
    });
  }

  // 2. Ensure canonical EthFS FileStore at 0xFe1411d6864592549AdE050215482e4385dFa0FB
  const existingFileStore = await publicClient.getCode({
    address: CANONICAL_FILESTORE_ADDRESS,
  });
  if (!existingFileStore || existingFileStore === "0x") {
    const fileStoreArtifact = readFoundryArtifactBytecode(
      "contracts/out/FileStore.sol/FileStore.json"
    );
    const deployHash = await walletClient.sendTransaction({
      data: concatHex([
        fileStoreArtifact,
        encodeAbiParameters(parseAbiParameters("address"), [SAFE_SINGLETON_FACTORY]),
      ]),
    });
    const deployReceipt = await publicClient.waitForTransactionReceipt({
      hash: deployHash,
    });
    if (!deployReceipt.contractAddress) {
      throw new Error("Failed to deploy FileStore template");
    }
    const runtimeBytecode = await publicClient.getCode({
      address: deployReceipt.contractAddress,
    });
    if (!runtimeBytecode) {
      throw new Error("Empty FileStore runtime bytecode");
    }
    await testClient.setCode({
      address: CANONICAL_FILESTORE_ADDRESS,
      bytecode: runtimeBytecode,
    });
  }

  // 3. Deploy ModuleRegistry, BoardExtension, ModulethRenderer, ModulethApp, and ModulethFactory
  async function deployContract(artifactRel: string, argsEncoded: Hex = "0x") {
    const bytecode = readFoundryArtifactBytecode(artifactRel);
    const hash = await walletClient.sendTransaction({
      data: argsEncoded === "0x" ? bytecode : concatHex([bytecode, argsEncoded]),
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (!receipt.contractAddress) {
      throw new Error(`Failed to deploy ${artifactRel}`);
    }
    return receipt.contractAddress;
  }

  const registry = await deployContract(
    "contracts/out/ModuleRegistry.sol/ModuleRegistry.json",
    encodeAbiParameters(parseAbiParameters("address, address"), [
      CANONICAL_FILESTORE_ADDRESS,
      account.address,
    ])
  );

  const boardExtension = await deployContract(
    "contracts/out/BoardExtension.sol/BoardExtension.json"
  );

  const renderer = await deployContract(
    "contracts/out/ModulethRenderer.sol/ModulethRenderer.json",
    encodeAbiParameters(parseAbiParameters("address"), [registry])
  );

  const appImplementation = await deployContract(
    "contracts/out/ModulethApp.sol/ModulethApp.json",
    encodeAbiParameters(parseAbiParameters("address, address, address"), [
      registry,
      CANONICAL_FILESTORE_ADDRESS,
      renderer,
    ])
  );

  const factory = await deployContract(
    "contracts/out/ModulethFactory.sol/ModulethFactory.json",
    encodeAbiParameters(parseAbiParameters("address, address, address, address"), [
      registry,
      CANONICAL_FILESTORE_ADDRESS,
      appImplementation,
      account.address,
    ])
  );

  // 4. Upload built gzipped ESM bundles + UTF-8 JSON manifests to canonical EthFS FileStore
  const assetsToUpload: Array<{
    filename: string;
    diskPath: string;
    contentType: string;
    contentEncoding?: string;
  }> = [
    {
      filename: "vendor/preact@10.js.gz",
      diskPath: resolve(rootDir, "packages/core/dist/preact.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
    {
      filename: "vendor/eth-crypto@1.js.gz",
      diskPath: resolve(rootDir, "packages/core/dist/eth-crypto.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
    {
      filename: "vendor/trystero-nostr@1.js.gz",
      diskPath: resolve(rootDir, "packages/modules/dist/trystero-nostr.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
    {
      filename: "vendor/automerge@2.js.gz",
      diskPath: resolve(rootDir, "packages/modules/dist/automerge-vendor.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
    {
      filename: "vendor/automerge@2.wasm.gz",
      diskPath: resolve(rootDir, "packages/modules/dist/automerge.wasm.gz"),
      contentType: "application/wasm",
      contentEncoding: "gzip",
    },
    {
      filename: "official/core@1.js.gz",
      diskPath: resolve(rootDir, "packages/core/dist/core.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
    {
      filename: "official/admin@1.js.gz",
      diskPath: resolve(rootDir, "packages/modules/dist/admin.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
    {
      filename: "official/trystero@1.js.gz",
      diskPath: resolve(rootDir, "packages/modules/dist/trystero.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
    {
      filename: "official/trystero@1.manifest.json",
      diskPath: resolve(rootDir, "packages/modules/dist/trystero.manifest.json"),
      contentType: "application/json",
    },
    {
      filename: "official/chat@1.js.gz",
      diskPath: resolve(rootDir, "packages/modules/dist/chat.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
    {
      filename: "official/chat@1.manifest.json",
      diskPath: resolve(rootDir, "packages/modules/dist/chat.manifest.json"),
      contentType: "application/json",
    },
    {
      filename: "official/automerge@1.js.gz",
      diskPath: resolve(rootDir, "packages/modules/dist/automerge.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
    {
      filename: "official/automerge@1.manifest.json",
      diskPath: resolve(rootDir, "packages/modules/dist/automerge.manifest.json"),
      contentType: "application/json",
    },
    {
      filename: "official/whiteboard@1.js.gz",
      diskPath: resolve(rootDir, "packages/modules/dist/whiteboard.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
    {
      filename: "official/whiteboard@1.manifest.json",
      diskPath: resolve(rootDir, "packages/modules/dist/whiteboard.manifest.json"),
      contentType: "application/json",
    },
    {
      filename: "official/rpc@1.js.gz",
      diskPath: resolve(rootDir, "packages/modules/dist/rpc.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
    {
      filename: "official/rpc@1.manifest.json",
      diskPath: resolve(rootDir, "packages/modules/dist/rpc.manifest.json"),
      contentType: "application/json",
    },
    {
      filename: "official/board@1.js.gz",
      diskPath: resolve(rootDir, "packages/modules/dist/board.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
    {
      filename: "official/board@1.manifest.json",
      diskPath: resolve(rootDir, "packages/modules/dist/board.manifest.json"),
      contentType: "application/json",
    },
    {
      filename: "official/inspector@1.js.gz",
      diskPath: resolve(rootDir, "packages/modules/dist/inspector.js.gz"),
      contentType: "application/javascript",
      contentEncoding: "gzip",
    },
  ];

  for (const item of assetsToUpload) {
    const bytes = new Uint8Array(readFileSync(item.diskPath));
    await uploadFileToEthFS({
      publicClient,
      walletClient,
      fileStoreAddress: CANONICAL_FILESTORE_ADDRESS,
      filename: item.filename,
      data: bytes,
      contentType: item.contentType,
      contentEncoding: item.contentEncoding,
    });
  }

  // 5. Register official modules in ModuleRegistry
  const capKernel = computeCapabilityId("kernel");
  const capTransport = computeCapabilityId("transport");
  const capCrdt = computeCapabilityId("crdt");
  const capRpc = computeCapabilityId("rpc");
  const zeroAddress = "0x0000000000000000000000000000000000000000" as Address;

  const preactAsset = {
    routePath: "vendor/preact@10.js",
    ethfsFilename: "vendor/preact@10.js.gz",
    contentType: "application/javascript",
    gzipped: true,
  };
  const preactImports = [
    { specifier: "preact", routePath: "vendor/preact@10.js" },
    { specifier: "preact/hooks", routePath: "vendor/preact@10.js" },
    { specifier: "preact/jsx-runtime", routePath: "vendor/preact@10.js" },
  ];

  async function publish(
    input: Parameters<typeof walletClient.writeContract>[0]["args"] extends readonly [
      infer T,
    ]
      ? T
      : never
  ) {
    const tx = await walletClient.writeContract({
      address: registry,
      abi: moduleRegistryAbi,
      functionName: "publishModule",
      args: [input as never],
    });
    await publicClient.waitForTransactionReceipt({ hash: tx });
  }

  // 5a. official/core (Kernel)
  await publish({
    namespace: "official",
    slug: "core",
    kind: 0, // Kernel
    label: "Core Host Kernel",
    entrySpecifier: "@moduleth/core",
    manifestEthfsFile: "",
    provides: [capKernel],
    requires: [],
    extension: zeroAddress,
    assets: [
      {
        routePath: "modules/official/core@1.js",
        ethfsFilename: "official/core@1.js.gz",
        contentType: "application/javascript",
        gzipped: true,
      },
      {
        routePath: "vendor/eth-crypto@1.js",
        ethfsFilename: "vendor/eth-crypto@1.js.gz",
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      { specifier: "@moduleth/core", routePath: "modules/official/core@1.js" },
      { specifier: "@moduleth/eth-crypto", routePath: "vendor/eth-crypto@1.js" },
    ],
  });

  // 5b. official/admin (Implicit Owner Drawer Service)
  await publish({
    namespace: "official",
    slug: "admin",
    kind: 1, // Service (lazy-loaded via boot.adminEntry when owner clicks Manage App)
    label: "Owner Admin Drawer",
    entrySpecifier: "@moduleth/admin",
    manifestEthfsFile: "",
    provides: [],
    requires: [],
    extension: zeroAddress,
    assets: [
      preactAsset,
      {
        routePath: "modules/official/admin@1.js",
        ethfsFilename: "official/admin@1.js.gz",
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      { specifier: "@moduleth/admin", routePath: "modules/official/admin@1.js" },
    ],
  });

  // 5c. official/trystero (P2P WebRTC/Nostr Transport Service)
  await publish({
    namespace: "official",
    slug: "trystero",
    kind: 1, // Service
    label: "Trystero Connectivity",
    entrySpecifier: "@moduleth/trystero",
    manifestEthfsFile: "official/trystero@1.manifest.json",
    provides: [capTransport],
    requires: [],
    extension: zeroAddress,
    assets: [
      preactAsset,
      {
        routePath: "vendor/trystero-nostr@1.js",
        ethfsFilename: "vendor/trystero-nostr@1.js.gz",
        contentType: "application/javascript",
        gzipped: true,
      },
      {
        routePath: "modules/official/trystero@1.js",
        ethfsFilename: "official/trystero@1.js.gz",
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      { specifier: "trystero/nostr", routePath: "vendor/trystero-nostr@1.js" },
      { specifier: "trystero", routePath: "vendor/trystero-nostr@1.js" },
      {
        specifier: "@moduleth/trystero",
        routePath: "modules/official/trystero@1.js",
      },
    ],
  });

  // 5d. official/chat (Signed P2P Chat Tab)
  await publish({
    namespace: "official",
    slug: "chat",
    kind: 2, // Tab
    label: "Chat",
    entrySpecifier: "@moduleth/chat",
    manifestEthfsFile: "official/chat@1.manifest.json",
    provides: [],
    requires: [capTransport],
    extension: zeroAddress,
    assets: [
      preactAsset,
      {
        routePath: "modules/official/chat@1.js",
        ethfsFilename: "official/chat@1.js.gz",
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      { specifier: "@moduleth/chat", routePath: "modules/official/chat@1.js" },
    ],
  });

  // 5e. official/inspector (On-Chain Spine Inspector Tab)
  await publish({
    namespace: "official",
    slug: "inspector",
    kind: 2, // Tab
    label: "Inspector",
    entrySpecifier: "@moduleth/inspector",
    manifestEthfsFile: "",
    provides: [],
    requires: [],
    extension: zeroAddress,
    assets: [
      preactAsset,
      {
        routePath: "modules/official/inspector@1.js",
        ethfsFilename: "official/inspector@1.js.gz",
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      {
        specifier: "@moduleth/inspector",
        routePath: "modules/official/inspector@1.js",
      },
    ],
  });

  // 5f. official/automerge (Automerge WASM CRDT Sync Service)
  await publish({
    namespace: "official",
    slug: "automerge",
    kind: 1, // Service
    label: "Automerge CRDT Sync",
    entrySpecifier: "@moduleth/automerge",
    manifestEthfsFile: "official/automerge@1.manifest.json",
    provides: [capCrdt],
    requires: [capTransport],
    extension: zeroAddress,
    assets: [
      {
        routePath: "vendor/automerge@2.js",
        ethfsFilename: "vendor/automerge@2.js.gz",
        contentType: "application/javascript",
        gzipped: true,
      },
      {
        routePath: "vendor/automerge@2.wasm",
        ethfsFilename: "vendor/automerge@2.wasm.gz",
        contentType: "application/wasm",
        gzipped: true,
      },
      {
        routePath: "modules/official/automerge@1.js",
        ethfsFilename: "official/automerge@1.js.gz",
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      { specifier: "@automerge/automerge/slim", routePath: "vendor/automerge@2.js" },
      { specifier: "@automerge/automerge", routePath: "vendor/automerge@2.js" },
      {
        specifier: "@moduleth/automerge",
        routePath: "modules/official/automerge@1.js",
      },
    ],
  });

  // 5g. official/whiteboard (Collaborative Automerge Canvas Tab)
  await publish({
    namespace: "official",
    slug: "whiteboard",
    kind: 2, // Tab
    label: "Whiteboard",
    entrySpecifier: "@moduleth/whiteboard",
    manifestEthfsFile: "official/whiteboard@1.manifest.json",
    provides: [],
    requires: [capCrdt],
    extension: zeroAddress,
    assets: [
      preactAsset,
      {
        routePath: "modules/official/whiteboard@1.js",
        ethfsFilename: "official/whiteboard@1.js.gz",
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      {
        specifier: "@moduleth/whiteboard",
        routePath: "modules/official/whiteboard@1.js",
      },
    ],
  });

  // 5h. official/rpc (Round-Robin Public JSON-RPC Failover Service)
  await publish({
    namespace: "official",
    slug: "rpc",
    kind: 1, // Service
    label: "JSON-RPC Failover",
    entrySpecifier: "@moduleth/rpc",
    manifestEthfsFile: "official/rpc@1.manifest.json",
    provides: [capRpc],
    requires: [],
    extension: zeroAddress,
    assets: [
      preactAsset,
      {
        routePath: "modules/official/rpc@1.js",
        ethfsFilename: "official/rpc@1.js.gz",
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      { specifier: "@moduleth/rpc", routePath: "modules/official/rpc@1.js" },
    ],
  });

  // 5i. official/board (On-Chain Bulletin Board Tab backed by BoardExtension)
  await publish({
    namespace: "official",
    slug: "board",
    kind: 2, // Tab
    label: "Board",
    entrySpecifier: "@moduleth/board",
    manifestEthfsFile: "official/board@1.manifest.json",
    provides: [],
    requires: [capRpc],
    extension: boardExtension,
    assets: [
      preactAsset,
      {
        routePath: "modules/official/board@1.js",
        ethfsFilename: "official/board@1.js.gz",
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      { specifier: "@moduleth/board", routePath: "modules/official/board@1.js" },
    ],
  });

  const coreId = await publicClient.readContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "computeModuleId",
    args: ["official", "core"],
  });
  const trysteroId = await publicClient.readContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "computeModuleId",
    args: ["official", "trystero"],
  });
  const chatId = await publicClient.readContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "computeModuleId",
    args: ["official", "chat"],
  });
  const automergeId = await publicClient.readContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "computeModuleId",
    args: ["official", "automerge"],
  });
  const whiteboardId = await publicClient.readContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "computeModuleId",
    args: ["official", "whiteboard"],
  });
  const rpcId = await publicClient.readContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "computeModuleId",
    args: ["official", "rpc"],
  });
  const boardId = await publicClient.readContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "computeModuleId",
    args: ["official", "board"],
  });
  const inspectorId = await publicClient.readContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "computeModuleId",
    args: ["official", "inspector"],
  });

  // 6a. Register Template #0: Standard P2P Space (core + trystero + chat)
  const stdTplTx = await walletClient.writeContract({
    address: factory,
    abi: modulethFactoryAbi,
    functionName: "createTemplate",
    args: [
      {
        slug: "p2p-space",
        title: "Standard P2P Space",
        description:
          "Serverless WebRTC/Nostr P2P Space with Trystero connectivity, signed guest/EIP-712 Chat, and Owner Admin drawer",
        baseModules: [
          { moduleId: coreId, version: 1 },
          { moduleId: trysteroId, version: 1 },
          { moduleId: chatId, version: 1 },
        ],
        defaultConfigs: [
          {
            moduleId: chatId,
            configJson: JSON.stringify({
              historyMode: "p2p-sync",
              maxMessages: 200,
              welcomeBanner:
                "Serverless EthFS P2P room — messages are verified locally via WebCrypto P-256 & EIP-712 wallet delegations.",
            }),
            extensionData: "0x",
          },
        ],
      },
    ],
  });
  await publicClient.waitForTransactionReceipt({ hash: stdTplTx });

  // 6b. Register Template #1: Minimal Spine Starter (core + inspector, zero external network caps)
  const spineTplTx = await walletClient.writeContract({
    address: factory,
    abi: modulethFactoryAbi,
    functionName: "createTemplate",
    args: [
      {
        slug: "spine-starter",
        title: "Spine Starter",
        description: "Core Host Kernel + EthFS Preact Inspector (strict self-only CSP)",
        baseModules: [
          { moduleId: coreId, version: 1 },
          { moduleId: inspectorId, version: 1 },
        ],
        defaultConfigs: [
          {
            moduleId: inspectorId,
            configJson: JSON.stringify({
              welcomeNote:
                "Served 100% from EthFS (0xFe1411...fa0FB) SSTORE2 bytecode via ERC-5219 + ERC-7618 gzip!",
              showImportmap: true,
            }),
            extensionData: "0x",
          },
        ],
      },
    ],
  });
  await publicClient.waitForTransactionReceipt({ hash: spineTplTx });

  // 6c. Register Template #2: Collaborative Workspace (core + trystero + automerge + chat + whiteboard + rpc + board)
  const collabTplTx = await walletClient.writeContract({
    address: factory,
    abi: modulethFactoryAbi,
    functionName: "createTemplate",
    args: [
      {
        slug: "collab-workspace",
        title: "Collaborative Workspace",
        description:
          "Full-stack EthFS workspace combining Trystero P2P Chat, Automerge WASM Whiteboard, resilient JSON-RPC pool, and permanent On-Chain Board",
        baseModules: [
          { moduleId: coreId, version: 1 },
          { moduleId: trysteroId, version: 1 },
          { moduleId: automergeId, version: 1 },
          { moduleId: rpcId, version: 1 },
          { moduleId: chatId, version: 1 },
          { moduleId: whiteboardId, version: 1 },
          { moduleId: boardId, version: 1 },
        ],
        defaultConfigs: [
          {
            moduleId: chatId,
            configJson: JSON.stringify({
              historyMode: "p2p-sync",
              maxMessages: 200,
              welcomeBanner:
                "Collaborative Workspace Chat — signed locally via WebCrypto P-256 & EIP-712 wallet delegations.",
            }),
            extensionData: "0x",
          },
          {
            moduleId: whiteboardId,
            configJson: JSON.stringify({
              defaultTool: "pen",
              defaultColor: "#5b8cff",
              defaultStrokeWidth: 4,
              showGrid: true,
            }),
            extensionData: "0x",
          },
          {
            moduleId: boardId,
            configJson: JSON.stringify({
              postingPolicy: "owner-only",
              pageSize: 25,
              boardDescription:
                "Permanent on-chain workspace announcements stored in BoardExtension.sol (readable with zero wallet via official/rpc).",
            }),
            extensionData: encodeAbiParameters(parseAbiParameters("uint8"), [0]),
          },
        ],
      },
    ],
  });
  await publicClient.waitForTransactionReceipt({ hash: collabTplTx });

  // 7a. Spawn Standard P2P Space sample app (Template #0)
  const salt = ("0x" + "01".repeat(32)) as Hex;
  const sampleApp = await publicClient.readContract({
    address: factory,
    abi: modulethFactoryAbi,
    functionName: "predictAppAddress",
    args: [account.address, salt],
  });

  const spawnTx = await walletClient.writeContract({
    address: factory,
    abi: modulethFactoryAbi,
    functionName: "createApp",
    args: [0n, "Moduleth Standard P2P Space", [], [], salt, false],
  });
  await publicClient.waitForTransactionReceipt({ hash: spawnTx });

  // 7b. Spawn Collaborative Workspace app (Template #2) + seed a pinned post on BoardExtension
  const workspaceSalt = ("0x" + "03".repeat(32)) as Hex;
  const workspaceApp = await publicClient.readContract({
    address: factory,
    abi: modulethFactoryAbi,
    functionName: "predictAppAddress",
    args: [account.address, workspaceSalt],
  });

  const spawnWorkspaceTx = await walletClient.writeContract({
    address: factory,
    abi: modulethFactoryAbi,
    functionName: "createApp",
    args: [2n, "Moduleth Collaborative Workspace", [], [], workspaceSalt, false],
  });
  await publicClient.waitForTransactionReceipt({ hash: spawnWorkspaceTx });

  const seedPostTx = await walletClient.writeContract({
    address: boardExtension,
    abi: boardExtensionAbi,
    functionName: "createPost",
    args: [
      workspaceApp,
      "Welcome to the Moduleth Collaborative Workspace! Every JS + Automerge WASM bundle is served directly from EthFS, and this pinned post lives permanently on BoardExtension.",
      true,
    ],
  });
  await publicClient.waitForTransactionReceipt({ hash: seedPostTx });

  const manifest = {
    chainId: 31337,
    rpcUrl,
    owner: account.address,
    fileStore: CANONICAL_FILESTORE_ADDRESS,
    registry,
    boardExtension,
    factory,
    sampleApp,
    workspaceApp,
  };
  writeFileSync(
    opts?.manifestPath || resolve(rootDir, ".local-deploy.json"),
    JSON.stringify(manifest, null, 2)
  );
  return manifest;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = await seedLocal(process.env.ANVIL_RPC_URL || "http://127.0.0.1:8545");
  console.log("[seed:local] Deployed & seeded successfully:");
  console.log(JSON.stringify(result, null, 2));
}
