import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Address,
  type Chain,
  type Hex,
  concatHex,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  formatEther,
  http,
  parseAbiParameters,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { anvil, base, baseSepolia, mainnet, sepolia } from "viem/chains";
import {
  CHUNK_SALT,
  SAFE_SINGLETON_FACTORY,
  SAFE_SINGLETON_FACTORY_BYTECODE,
  boardExtensionAbi,
  computeCapabilityId,
  moduleRegistryAbi,
  modulethFactoryAbi,
  predictChunkPointer,
  splitIntoSSTORE2Chunks,
  uploadChunksToSSTORE2,
} from "../packages/sstore2-utils/src/index.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

export interface NetworkPreset {
  key: string;
  chain: Chain;
  rpcEnvVars: string[];
  defaultRpcUrl?: string;
  defaultManifestRel: string;
  explorerUrl?: string;
}

export const NETWORK_PRESETS: Record<string, NetworkPreset> = {
  anvil: {
    key: "anvil",
    chain: anvil,
    rpcEnvVars: ["ANVIL_RPC_URL"],
    defaultRpcUrl: "http://127.0.0.1:8545",
    defaultManifestRel: ".local-deploy.json",
  },
  sepolia: {
    key: "sepolia",
    chain: sepolia,
    rpcEnvVars: ["SEPOLIA_RPC_URL", "RPC_URL"],
    defaultRpcUrl: "https://ethereum-sepolia-rpc.publicnode.com",
    defaultManifestRel: "deployments/sepolia.json",
    explorerUrl: "https://sepolia.etherscan.io",
  },
  "base-sepolia": {
    key: "base-sepolia",
    chain: baseSepolia,
    rpcEnvVars: ["BASE_SEPOLIA_RPC_URL", "RPC_URL"],
    defaultRpcUrl: "https://sepolia.base.org",
    defaultManifestRel: "deployments/base-sepolia.json",
    explorerUrl: "https://sepolia.basescan.org",
  },
  base: {
    key: "base",
    chain: base,
    rpcEnvVars: ["BASE_RPC_URL", "RPC_URL"],
    defaultRpcUrl: "https://mainnet.base.org",
    defaultManifestRel: "deployments/base.json",
    explorerUrl: "https://basescan.org",
  },
  mainnet: {
    key: "mainnet",
    chain: mainnet,
    rpcEnvVars: ["ETH_RPC_URL", "RPC_URL"],
    defaultRpcUrl: "https://ethereum-rpc.publicnode.com",
    defaultManifestRel: "deployments/mainnet.json",
    explorerUrl: "https://etherscan.io",
  },
};

export interface DeployManifest {
  network: string;
  chainId: number;
  rpcUrl?: string;
  owner: Address;
  chunkDeployer: Address;
  wasmMode?: "onchain" | "cdn" | "skipped";
  registry: Address;
  boardExtension: Address;
  renderer: Address;
  appImplementation: Address;
  factory: Address;
  sampleApp?: Address;
  workspaceApp?: Address;
  deployedAt: string;
}

export interface DeploySuiteOptions {
  network?: string;
  rpcUrl?: string;
  privateKey?: Hex;
  manifestPath?: string;
  onchainWasm?: boolean;
  skipAutomerge?: boolean;
  spawnSampleApps?: boolean;
  fresh?: boolean;
  dryRun?: boolean;
  verify?: boolean;
  quiet?: boolean;
}

interface AssetSpec {
  key: string;
  diskRelPath: string;
  requiresAutomerge?: boolean;
  requiresOnchainWasm?: boolean;
}

const ASSET_SPECS: AssetSpec[] = [
  { key: "vendor/preact", diskRelPath: "packages/core/dist/preact.js.gz" },
  { key: "vendor/eth-crypto", diskRelPath: "packages/core/dist/eth-crypto.js.gz" },
  { key: "vendor/trystero-nostr", diskRelPath: "packages/modules/dist/trystero-nostr.js.gz" },
  {
    key: "vendor/automerge-js",
    diskRelPath: "packages/modules/dist/automerge-vendor.js.gz",
    requiresAutomerge: true,
  },
  {
    key: "vendor/automerge-wasm",
    diskRelPath: "packages/modules/dist/automerge.wasm.gz",
    requiresAutomerge: true,
    requiresOnchainWasm: true,
  },
  { key: "official/core", diskRelPath: "packages/core/dist/core.js.gz" },
  { key: "official/admin", diskRelPath: "packages/modules/dist/admin.js.gz" },
  { key: "official/trystero", diskRelPath: "packages/modules/dist/trystero.js.gz" },
  {
    key: "official/trystero.manifest",
    diskRelPath: "packages/modules/dist/trystero.manifest.json",
  },
  { key: "official/chat", diskRelPath: "packages/modules/dist/chat.js.gz" },
  {
    key: "official/chat.manifest",
    diskRelPath: "packages/modules/dist/chat.manifest.json",
  },
  {
    key: "official/automerge",
    diskRelPath: "packages/modules/dist/automerge.js.gz",
    requiresAutomerge: true,
  },
  {
    key: "official/automerge.manifest",
    diskRelPath: "packages/modules/dist/automerge.manifest.json",
    requiresAutomerge: true,
  },
  {
    key: "official/whiteboard",
    diskRelPath: "packages/modules/dist/whiteboard.js.gz",
    requiresAutomerge: true,
  },
  {
    key: "official/whiteboard.manifest",
    diskRelPath: "packages/modules/dist/whiteboard.manifest.json",
    requiresAutomerge: true,
  },
  {
    key: "official/docs",
    diskRelPath: "packages/modules/dist/docs.js.gz",
    requiresAutomerge: true,
  },
  {
    key: "official/docs.manifest",
    diskRelPath: "packages/modules/dist/docs.manifest.json",
    requiresAutomerge: true,
  },
  { key: "official/rpc", diskRelPath: "packages/modules/dist/rpc.js.gz" },
  {
    key: "official/rpc.manifest",
    diskRelPath: "packages/modules/dist/rpc.manifest.json",
  },
  { key: "official/board", diskRelPath: "packages/modules/dist/board.js.gz" },
  {
    key: "official/board.manifest",
    diskRelPath: "packages/modules/dist/board.manifest.json",
  },
  { key: "official/inspector", diskRelPath: "packages/modules/dist/inspector.js.gz" },
];

function loadDotEnvFiles() {
  for (const name of [".env.local", ".env"]) {
    const full = resolve(rootDir, name);
    if (!existsSync(full)) continue;
    const raw = readFileSync(full, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
}

function readFoundryArtifactBytecode(relPath: string): Hex {
  const full = resolve(rootDir, relPath);
  if (!existsSync(full)) {
    throw new Error(
      `Missing Foundry artifact ${relPath}. Run \`forge build --root contracts\` first.`
    );
  }
  const json = JSON.parse(readFileSync(full, "utf8"));
  const obj: string = json.bytecode?.object || json.bytecode;
  return (obj.startsWith("0x") ? obj : `0x${obj}`) as Hex;
}

function assertBuildOutputsExist(activeAssets: AssetSpec[]) {
  const requiredContracts = [
    "contracts/out/ModuleRegistry.sol/ModuleRegistry.json",
    "contracts/out/BoardExtension.sol/BoardExtension.json",
    "contracts/out/ModulethRenderer.sol/ModulethRenderer.json",
    "contracts/out/ModulethApp.sol/ModulethApp.json",
    "contracts/out/ModulethFactory.sol/ModulethFactory.json",
  ];
  for (const rel of requiredContracts) {
    if (!existsSync(resolve(rootDir, rel))) {
      throw new Error(
        `Missing compiled contract ${rel}. Run \`forge build --root contracts\` before deploying.`
      );
    }
  }
  for (const asset of activeAssets) {
    if (!existsSync(resolve(rootDir, asset.diskRelPath))) {
      throw new Error(
        `Missing built bundle ${asset.diskRelPath}. Run \`pnpm build\` before deploying.`
      );
    }
  }
}

function normalizePrivateKey(raw: string | undefined): Hex {
  if (!raw || !raw.trim()) {
    throw new Error(
      "Missing deployer private key. Set DEPLOYER_PRIVATE_KEY (or PRIVATE_KEY) in your environment or .env."
    );
  }
  const clean = raw.trim();
  const hex = (clean.startsWith("0x") ? clean : `0x${clean}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("Invalid private key format (expected 32-byte hex string).");
  }
  return hex;
}

export async function deployModulethSuite(
  opts: DeploySuiteOptions = {}
): Promise<DeployManifest> {
  const networkKey = (opts.network || "sepolia").toLowerCase();
  const preset = NETWORK_PRESETS[networkKey];
  if (!preset) {
    throw new Error(
      `Unknown network "${networkKey}". Supported: ${Object.keys(NETWORK_PRESETS).join(", ")}`
    );
  }

  const log = (...args: unknown[]) => {
    if (!opts.quiet) console.log(...args);
  };

  let rpcUrl = opts.rpcUrl;
  if (!rpcUrl) {
    for (const envName of preset.rpcEnvVars) {
      if (process.env[envName]?.trim()) {
        rpcUrl = process.env[envName]!.trim();
        break;
      }
    }
  }
  if (!rpcUrl) {
    rpcUrl = preset.defaultRpcUrl;
  }
  if (!rpcUrl) {
    throw new Error(`No RPC URL provided for network "${networkKey}".`);
  }

  const useOnchainWasm =
    !opts.skipAutomerge && (opts.onchainWasm ?? preset.chain.id === 31337);
  const wasmMode: "onchain" | "cdn" | "skipped" = opts.skipAutomerge
    ? "skipped"
    : useOnchainWasm
    ? "onchain"
    : "cdn";

  const activeAssets = ASSET_SPECS.filter((a) => {
    if (opts.skipAutomerge && a.requiresAutomerge) return false;
    if (!useOnchainWasm && a.requiresOnchainWasm) return false;
    return true;
  });
  assertBuildOutputsExist(activeAssets);

  const pk =
    opts.privateKey ||
    normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY || process.env.PRIVATE_KEY);
  const account = privateKeyToAccount(pk);
  const transport = http(rpcUrl);
  const publicClient = createPublicClient({ chain: preset.chain, transport });
  const walletClient = createWalletClient({
    account,
    chain: preset.chain,
    transport,
  });

  const remoteChainId = await publicClient.getChainId();
  if (remoteChainId !== preset.chain.id) {
    throw new Error(
      `RPC chainId mismatch for "${networkKey}": expected ${preset.chain.id}, got ${remoteChainId}`
    );
  }

  const balance = await publicClient.getBalance({ address: account.address });
  log(`[deploy:${networkKey}] Chain ID  : ${remoteChainId}`);
  log(
    `[deploy:${networkKey}] WASM Mode : ${
      wasmMode === "cdn"
        ? "cdn (SHA-256 pinned, skips 646 KB WASM upload; pass --onchain-wasm for full SSTORE2 WASM)"
        : wasmMode
    }`
  );
  log(`[deploy:${networkKey}] Deployer  : ${account.address} (${formatEther(balance)} ETH)`);

  // 1. Ensure canonical Safe Singleton Factory (0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7)
  const existingDeployerCode = await publicClient.getCode({
    address: SAFE_SINGLETON_FACTORY,
  });
  if (!existingDeployerCode || existingDeployerCode === "0x") {
    if (remoteChainId === 31337) {
      const testClient = createTestClient({
        chain: anvil,
        mode: "anvil",
        transport,
      });
      await testClient.setCode({
        address: SAFE_SINGLETON_FACTORY,
        bytecode: SAFE_SINGLETON_FACTORY_BYTECODE,
      });
    } else {
      throw new Error(
        `Canonical Safe Singleton Factory (${SAFE_SINGLETON_FACTORY}) has no code on chain ${remoteChainId}.`
      );
    }
  }

  // Dry-run mode: inspect on-chain chunk status & exit cleanly without sending transactions
  if (opts.dryRun) {
    let totalBytes = 0;
    let totalChunks = 0;
    let missingChunks = 0;
    for (const item of activeAssets) {
      const bytes = new Uint8Array(readFileSync(resolve(rootDir, item.diskRelPath)));
      totalBytes += bytes.length;
      const chunks = splitIntoSSTORE2Chunks(bytes);
      for (const ch of chunks) {
        totalChunks++;
        const ptr = predictChunkPointer(ch, SAFE_SINGLETON_FACTORY, CHUNK_SALT);
        const code = await publicClient.getCode({ address: ptr });
        if (!code || code === "0x") missingChunks++;
      }
    }
    const cachedChunks = totalChunks - missingChunks;
    log(
      `[deploy:${networkKey}] Dry run complete: ${(totalBytes / 1024).toFixed(1)} KB across ${totalChunks} SSTORE2 chunks (${cachedChunks} already on-chain, ${missingChunks} new to deploy).`
    );
    return {
      network: networkKey,
      chainId: remoteChainId,
      owner: account.address,
      chunkDeployer: SAFE_SINGLETON_FACTORY,
      wasmMode,
      registry: "0x0000000000000000000000000000000000000000",
      boardExtension: "0x0000000000000000000000000000000000000000",
      renderer: "0x0000000000000000000000000000000000000000",
      appImplementation: "0x0000000000000000000000000000000000000000",
      factory: "0x0000000000000000000000000000000000000000",
      deployedAt: new Date().toISOString(),
    };
  }

  const manifestFile =
    opts.manifestPath || resolve(rootDir, preset.defaultManifestRel);
  mkdirSync(dirname(manifestFile), { recursive: true });

  let checkpoint: Partial<DeployManifest> = {};
  if (!opts.fresh && existsSync(manifestFile)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestFile, "utf8")) as Partial<DeployManifest>;
      if (parsed.chainId === remoteChainId) {
        checkpoint = parsed;
      }
    } catch {}
  }

  function saveCheckpoint() {
    const out: Partial<DeployManifest> = {
      ...checkpoint,
      network: networkKey,
      chainId: remoteChainId,
      ...(remoteChainId === 31337 ? { rpcUrl } : {}),
      owner: account.address,
      chunkDeployer: SAFE_SINGLETON_FACTORY,
      wasmMode,
      deployedAt: new Date().toISOString(),
    };
    writeFileSync(manifestFile, JSON.stringify(out, null, 2) + "\n");
  }

  // 2. Upload SSTORE2 chunks (content-addressed via CREATE2; automatically deduplicated & resumable)
  const pointerMap = new Map<string, Address[]>();
  for (const item of activeAssets) {
    const bytes = new Uint8Array(readFileSync(resolve(rootDir, item.diskRelPath)));
    const res = await uploadChunksToSSTORE2({
      publicClient,
      walletClient,
      data: bytes,
      deployer: SAFE_SINGLETON_FACTORY,
      salt: CHUNK_SALT,
      label: item.key,
      onChunkProgress: (ev) => {
        if (ev.totalChunks > 1 && !ev.alreadyDeployed) {
          log(
            `  [${item.key}] chunk ${ev.chunkIndex + 1}/${ev.totalChunks} -> ${ev.pointer}`
          );
        }
      },
    });
    pointerMap.set(item.key, res.pointers);
    log(
      `[chunks] ${item.key.padEnd(28)} ${(res.byteLength / 1024).toFixed(1).padStart(6)} KB | ${res.deployedChunks} deployed, ${res.reusedChunks} reused`
    );
  }

  function ptrs(key: string): Address[] {
    const found = pointerMap.get(key);
    if (!found || found.length === 0) {
      throw new Error(`Missing uploaded chunk pointers for ${key}`);
    }
    return found;
  }

  // 3. Deploy (or resume existing) core contracts
  async function ensureContract(
    field: "registry" | "boardExtension" | "renderer" | "appImplementation" | "factory",
    artifactRel: string,
    argsEncoded: Hex = "0x"
  ): Promise<Address> {
    const saved = checkpoint[field];
    if (saved) {
      const code = await publicClient.getCode({ address: saved });
      if (code && code !== "0x") {
        log(`[contracts] Reusing ${field}: ${saved}`);
        return saved;
      }
    }
    const bytecode = readFoundryArtifactBytecode(artifactRel);
    const hash = await walletClient.sendTransaction({
      data: argsEncoded === "0x" ? bytecode : concatHex([bytecode, argsEncoded]),
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success" || !receipt.contractAddress) {
      throw new Error(`Failed to deploy ${field} (${artifactRel})`);
    }
    checkpoint[field] = receipt.contractAddress;
    saveCheckpoint();
    log(`[contracts] Deployed ${field}: ${receipt.contractAddress}`);
    return receipt.contractAddress;
  }

  const registry = await ensureContract(
    "registry",
    "contracts/out/ModuleRegistry.sol/ModuleRegistry.json",
    encodeAbiParameters(parseAbiParameters("address"), [account.address])
  );

  const boardExtension = await ensureContract(
    "boardExtension",
    "contracts/out/BoardExtension.sol/BoardExtension.json"
  );

  const renderer = await ensureContract(
    "renderer",
    "contracts/out/ModulethRenderer.sol/ModulethRenderer.json",
    encodeAbiParameters(parseAbiParameters("address"), [registry])
  );

  const appImplementation = await ensureContract(
    "appImplementation",
    "contracts/out/ModulethApp.sol/ModulethApp.json",
    encodeAbiParameters(parseAbiParameters("address, address"), [registry, renderer])
  );

  const factory = await ensureContract(
    "factory",
    "contracts/out/ModulethFactory.sol/ModulethFactory.json",
    encodeAbiParameters(parseAbiParameters("address, address, address"), [
      registry,
      appImplementation,
      account.address,
    ])
  );

  // 4. Register official modules in ModuleRegistry (skips already-published v1 on resume)
  const capKernel = computeCapabilityId("kernel");
  const capTransport = computeCapabilityId("transport");
  const capCrdt = computeCapabilityId("crdt");
  const capRpc = computeCapabilityId("rpc");
  const zeroAddress = "0x0000000000000000000000000000000000000000" as Address;

  const preactAsset = {
    routePath: "vendor/preact@10.js",
    pointers: ptrs("vendor/preact"),
    contentType: "application/javascript",
    gzipped: true,
  };
  const preactImports = [
    { specifier: "preact", routePath: "vendor/preact@10.js" },
    { specifier: "preact/hooks", routePath: "vendor/preact@10.js" },
    { specifier: "preact/jsx-runtime", routePath: "vendor/preact@10.js" },
  ];

  async function ensurePublished(input: {
    namespace: string;
    slug: string;
    kind: number;
    label: string;
    entrySpecifier: string;
    manifestPointers: readonly Address[];
    provides: readonly Hex[];
    requires: readonly Hex[];
    extension: Address;
    assets: ReadonlyArray<{
      routePath: string;
      pointers: readonly Address[];
      contentType: string;
      gzipped: boolean;
    }>;
    imports: ReadonlyArray<{ specifier: string; routePath: string }>;
  }): Promise<Hex> {
    const modId = await publicClient.readContract({
      address: registry,
      abi: moduleRegistryAbi,
      functionName: "computeModuleId",
      args: [input.namespace, input.slug],
    });
    const curVer = await publicClient.readContract({
      address: registry,
      abi: moduleRegistryAbi,
      functionName: "latestVersion",
      args: [modId],
    });
    if (curVer >= 1) {
      log(`[registry] Reusing ${input.namespace}/${input.slug}@${curVer}`);
      return modId;
    }
    const tx = await walletClient.writeContract({
      address: registry,
      abi: moduleRegistryAbi,
      functionName: "publishModule",
      args: [input],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
    if (receipt.status !== "success") {
      throw new Error(`publishModule reverted for ${input.namespace}/${input.slug}`);
    }
    log(`[registry] Published ${input.namespace}/${input.slug}@1`);
    return modId;
  }

  const coreId = await ensurePublished({
    namespace: "official",
    slug: "core",
    kind: 0,
    label: "Core Host Kernel",
    entrySpecifier: "@moduleth/core",
    manifestPointers: [],
    provides: [capKernel],
    requires: [],
    extension: zeroAddress,
    assets: [
      {
        routePath: "modules/official/core@1.js",
        pointers: ptrs("official/core"),
        contentType: "application/javascript",
        gzipped: true,
      },
      {
        routePath: "vendor/eth-crypto@1.js",
        pointers: ptrs("vendor/eth-crypto"),
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      { specifier: "@moduleth/core", routePath: "modules/official/core@1.js" },
      { specifier: "@moduleth/eth-crypto", routePath: "vendor/eth-crypto@1.js" },
    ],
  });

  await ensurePublished({
    namespace: "official",
    slug: "admin",
    kind: 1,
    label: "Owner Admin Drawer",
    entrySpecifier: "@moduleth/admin",
    manifestPointers: [],
    provides: [],
    requires: [],
    extension: zeroAddress,
    assets: [
      preactAsset,
      {
        routePath: "modules/official/admin@1.js",
        pointers: ptrs("official/admin"),
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      { specifier: "@moduleth/admin", routePath: "modules/official/admin@1.js" },
    ],
  });

  const trysteroId = await ensurePublished({
    namespace: "official",
    slug: "trystero",
    kind: 1,
    label: "Trystero Connectivity",
    entrySpecifier: "@moduleth/trystero",
    manifestPointers: ptrs("official/trystero.manifest"),
    provides: [capTransport],
    requires: [],
    extension: zeroAddress,
    assets: [
      preactAsset,
      {
        routePath: "vendor/trystero-nostr@1.js",
        pointers: ptrs("vendor/trystero-nostr"),
        contentType: "application/javascript",
        gzipped: true,
      },
      {
        routePath: "modules/official/trystero@1.js",
        pointers: ptrs("official/trystero"),
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      { specifier: "trystero/nostr", routePath: "vendor/trystero-nostr@1.js" },
      { specifier: "trystero", routePath: "vendor/trystero-nostr@1.js" },
      { specifier: "@moduleth/trystero", routePath: "modules/official/trystero@1.js" },
    ],
  });

  const chatId = await ensurePublished({
    namespace: "official",
    slug: "chat",
    kind: 2,
    label: "Chat",
    entrySpecifier: "@moduleth/chat",
    manifestPointers: ptrs("official/chat.manifest"),
    provides: [],
    requires: [capTransport],
    extension: zeroAddress,
    assets: [
      preactAsset,
      {
        routePath: "modules/official/chat@1.js",
        pointers: ptrs("official/chat"),
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      { specifier: "@moduleth/chat", routePath: "modules/official/chat@1.js" },
    ],
  });

  const inspectorId = await ensurePublished({
    namespace: "official",
    slug: "inspector",
    kind: 2,
    label: "Inspector",
    entrySpecifier: "@moduleth/inspector",
    manifestPointers: [],
    provides: [],
    requires: [],
    extension: zeroAddress,
    assets: [
      preactAsset,
      {
        routePath: "modules/official/inspector@1.js",
        pointers: ptrs("official/inspector"),
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      { specifier: "@moduleth/inspector", routePath: "modules/official/inspector@1.js" },
    ],
  });

  let automergeId: Hex | undefined;
  let whiteboardId: Hex | undefined;
  let docsId: Hex | undefined;
  if (!opts.skipAutomerge) {
    automergeId = await ensurePublished({
      namespace: "official",
      slug: "automerge",
      kind: 1,
      label: "Automerge CRDT Sync",
      entrySpecifier: "@moduleth/automerge",
      manifestPointers: ptrs("official/automerge.manifest"),
      provides: [capCrdt],
      requires: [capTransport],
      extension: zeroAddress,
      assets: [
        {
          routePath: "vendor/automerge@2.js",
          pointers: ptrs("vendor/automerge-js"),
          contentType: "application/javascript",
          gzipped: true,
        },
        ...(useOnchainWasm
          ? [
              {
                routePath: "vendor/automerge@2.wasm",
                pointers: ptrs("vendor/automerge-wasm"),
                contentType: "application/wasm",
                gzipped: true,
              },
            ]
          : []),
        {
          routePath: "modules/official/automerge@1.js",
          pointers: ptrs("official/automerge"),
          contentType: "application/javascript",
          gzipped: true,
        },
      ],
      imports: [
        { specifier: "@automerge/automerge/slim", routePath: "vendor/automerge@2.js" },
        { specifier: "@automerge/automerge", routePath: "vendor/automerge@2.js" },
        { specifier: "@moduleth/automerge", routePath: "modules/official/automerge@1.js" },
      ],
    });

    whiteboardId = await ensurePublished({
      namespace: "official",
      slug: "whiteboard",
      kind: 2,
      label: "Whiteboard",
      entrySpecifier: "@moduleth/whiteboard",
      manifestPointers: ptrs("official/whiteboard.manifest"),
      provides: [],
      requires: [capCrdt],
      extension: zeroAddress,
      assets: [
        preactAsset,
        {
          routePath: "modules/official/whiteboard@1.js",
          pointers: ptrs("official/whiteboard"),
          contentType: "application/javascript",
          gzipped: true,
        },
      ],
      imports: [
        ...preactImports,
        { specifier: "@moduleth/whiteboard", routePath: "modules/official/whiteboard@1.js" },
      ],
    });

    docsId = await ensurePublished({
      namespace: "official",
      slug: "docs",
      kind: 2,
      label: "Docs",
      entrySpecifier: "@moduleth/docs",
      manifestPointers: ptrs("official/docs.manifest"),
      provides: [],
      requires: [capCrdt],
      extension: zeroAddress,
      assets: [
        preactAsset,
        {
          routePath: "vendor/automerge@2.js",
          pointers: ptrs("vendor/automerge-js"),
          contentType: "application/javascript",
          gzipped: true,
        },
        {
          routePath: "modules/official/docs@1.js",
          pointers: ptrs("official/docs"),
          contentType: "application/javascript",
          gzipped: true,
        },
      ],
      imports: [
        ...preactImports,
        { specifier: "@automerge/automerge/slim", routePath: "vendor/automerge@2.js" },
        { specifier: "@moduleth/docs", routePath: "modules/official/docs@1.js" },
      ],
    });
  }

  const rpcId = await ensurePublished({
    namespace: "official",
    slug: "rpc",
    kind: 1,
    label: "JSON-RPC Failover",
    entrySpecifier: "@moduleth/rpc",
    manifestPointers: ptrs("official/rpc.manifest"),
    provides: [capRpc],
    requires: [],
    extension: zeroAddress,
    assets: [
      preactAsset,
      {
        routePath: "modules/official/rpc@1.js",
        pointers: ptrs("official/rpc"),
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      { specifier: "@moduleth/rpc", routePath: "modules/official/rpc@1.js" },
    ],
  });

  const boardId = await ensurePublished({
    namespace: "official",
    slug: "board",
    kind: 2,
    label: "Board",
    entrySpecifier: "@moduleth/board",
    manifestPointers: ptrs("official/board.manifest"),
    provides: [],
    requires: [capRpc],
    extension: boardExtension,
    assets: [
      preactAsset,
      {
        routePath: "modules/official/board@1.js",
        pointers: ptrs("official/board"),
        contentType: "application/javascript",
        gzipped: true,
      },
    ],
    imports: [
      ...preactImports,
      { specifier: "@moduleth/board", routePath: "modules/official/board@1.js" },
    ],
  });

  // 5. Register starter templates on ModulethFactory (idempotent by slug)
  const existingTemplates = await publicClient.readContract({
    address: factory,
    abi: modulethFactoryAbi,
    functionName: "getTemplates",
    args: [0n, 50n],
  });
  const tplIdBySlug = new Map<string, bigint>(
    existingTemplates.map((t) => [t.slug, t.templateId])
  );

  async function ensureTemplate(input: {
    slug: string;
    title: string;
    description: string;
    baseModules: ReadonlyArray<{ moduleId: Hex; version: number }>;
    defaultConfigs: ReadonlyArray<{
      moduleId: Hex;
      configJson: string;
      extensionData: Hex;
    }>;
  }): Promise<bigint> {
    const existingId = tplIdBySlug.get(input.slug);
    if (existingId !== undefined) {
      log(`[factory] Reusing template "${input.slug}" (#${existingId})`);
      return existingId;
    }
    const tx = await walletClient.writeContract({
      address: factory,
      abi: modulethFactoryAbi,
      functionName: "createTemplate",
      args: [input],
    });
    const rec = await publicClient.waitForTransactionReceipt({ hash: tx });
    if (rec.status !== "success") {
      throw new Error(`createTemplate reverted for ${input.slug}`);
    }
    const updated = await publicClient.readContract({
      address: factory,
      abi: modulethFactoryAbi,
      functionName: "getTemplates",
      args: [0n, 50n],
    });
    const created = updated.find((t) => t.slug === input.slug);
    if (!created) throw new Error(`Template ${input.slug} not found after creation`);
    tplIdBySlug.set(created.slug, created.templateId);
    log(`[factory] Registered template "${input.slug}" (#${created.templateId})`);
    return created.templateId;
  }

  const p2pTplId = await ensureTemplate({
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
            "Serverless SSTORE2 P2P room — messages are verified locally via WebCrypto P-256 & EIP-712 wallet delegations.",
        }),
        extensionData: "0x",
      },
    ],
  });

  await ensureTemplate({
    slug: "spine-starter",
    title: "Spine Starter",
    description: "Core Host Kernel + On-Chain Preact Inspector (strict self-only CSP)",
    baseModules: [
      { moduleId: coreId, version: 1 },
      { moduleId: inspectorId, version: 1 },
    ],
    defaultConfigs: [
      {
        moduleId: inspectorId,
        configJson: JSON.stringify({
          welcomeNote:
            "Served 100% from SSTORE2 bytecode chunks via ERC-5219 + ERC-7618 gzip!",
          showImportmap: true,
        }),
        extensionData: "0x",
      },
    ],
  });

  let collabTplId: bigint | undefined;
  if (!opts.skipAutomerge && automergeId && whiteboardId && docsId) {
    collabTplId = await ensureTemplate({
      slug: "collab-workspace",
      title: "Collaborative Workspace",
      description:
        "Full-stack on-chain workspace combining Trystero P2P Chat, Automerge CRDT Docs & Whiteboard, resilient JSON-RPC pool, and permanent On-Chain Board",
      baseModules: [
        { moduleId: coreId, version: 1 },
        { moduleId: trysteroId, version: 1 },
        { moduleId: automergeId, version: 1 },
        { moduleId: rpcId, version: 1 },
        { moduleId: chatId, version: 1 },
        { moduleId: docsId, version: 1 },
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
          moduleId: docsId,
          configJson: JSON.stringify({
            defaultMode: "split",
            defaultTitle: "Workspace Notes",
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
    });
  }

  // 6. Spawn sample apps (unless --no-sample-apps)
  const shouldSpawnApps = opts.spawnSampleApps ?? true;
  if (shouldSpawnApps) {
    const sampleSalt = ("0x" + "01".repeat(32)) as Hex;
    const sampleApp = await publicClient.readContract({
      address: factory,
      abi: modulethFactoryAbi,
      functionName: "predictAppAddress",
      args: [account.address, sampleSalt],
    });
    const sampleCode = await publicClient.getCode({ address: sampleApp });
    if (!sampleCode || sampleCode === "0x") {
      const spawnTx = await walletClient.writeContract({
        address: factory,
        abi: modulethFactoryAbi,
        functionName: "createApp",
        args: [p2pTplId, "Moduleth Standard P2P Space", [], [], sampleSalt, false],
      });
      await publicClient.waitForTransactionReceipt({ hash: spawnTx });
      log(`[apps] Spawned Standard P2P Space: ${sampleApp}`);
    } else {
      log(`[apps] Reusing Standard P2P Space: ${sampleApp}`);
    }
    checkpoint.sampleApp = sampleApp;
    saveCheckpoint();

    if (collabTplId !== undefined) {
      const workspaceSalt = ("0x" + "03".repeat(32)) as Hex;
      const workspaceApp = await publicClient.readContract({
        address: factory,
        abi: modulethFactoryAbi,
        functionName: "predictAppAddress",
        args: [account.address, workspaceSalt],
      });
      const wsCode = await publicClient.getCode({ address: workspaceApp });
      if (!wsCode || wsCode === "0x") {
        const spawnWsTx = await walletClient.writeContract({
          address: factory,
          abi: modulethFactoryAbi,
          functionName: "createApp",
          args: [
            collabTplId,
            "Moduleth Collaborative Workspace",
            [],
            [],
            workspaceSalt,
            false,
          ],
        });
        await publicClient.waitForTransactionReceipt({ hash: spawnWsTx });
        log(`[apps] Spawned Collaborative Workspace: ${workspaceApp}`);
      } else {
        log(`[apps] Reusing Collaborative Workspace: ${workspaceApp}`);
      }

      const existingPosts = await publicClient.readContract({
        address: boardExtension,
        abi: boardExtensionAbi,
        functionName: "postCount",
        args: [workspaceApp],
      });
      if (existingPosts === 0n) {
        const seedPostTx = await walletClient.writeContract({
          address: boardExtension,
          abi: boardExtensionAbi,
          functionName: "createPost",
          args: [
            workspaceApp,
            "Welcome to the Moduleth Collaborative Workspace! Every JS + Automerge WASM bundle is served directly from SSTORE2 bytecode chunks, and this pinned post lives permanently on BoardExtension.",
            true,
          ],
        });
        await publicClient.waitForTransactionReceipt({ hash: seedPostTx });
        log(`[apps] Seeded genesis pinned post on BoardExtension`);
      }
      checkpoint.workspaceApp = workspaceApp;
      saveCheckpoint();
    }
  }

  const finalManifest: DeployManifest = {
    network: networkKey,
    chainId: remoteChainId,
    ...(remoteChainId === 31337 ? { rpcUrl } : {}),
    owner: account.address,
    chunkDeployer: SAFE_SINGLETON_FACTORY,
    wasmMode,
    registry,
    boardExtension,
    renderer,
    appImplementation,
    factory,
    ...(checkpoint.sampleApp ? { sampleApp: checkpoint.sampleApp } : {}),
    ...(checkpoint.workspaceApp ? { workspaceApp: checkpoint.workspaceApp } : {}),
    deployedAt: new Date().toISOString(),
  };
  writeFileSync(manifestFile, JSON.stringify(finalManifest, null, 2) + "\n");

  // 7. Optional Etherscan / Basescan contract verification
  if (opts.verify && remoteChainId !== 31337) {
    verifyDeployedContracts(finalManifest, log);
  }

  return finalManifest;
}

function verifyDeployedContracts(
  manifest: DeployManifest,
  log: (...args: unknown[]) => void
) {
  const apiKey = process.env.ETHERSCAN_API_KEY?.trim();
  if (!apiKey) {
    log(
      "[verify] Skipping automatic Etherscan verification because ETHERSCAN_API_KEY is not set."
    );
    return;
  }

  const targets: Array<{ name: string; path: string; address: Address; argsHex: Hex }> = [
    {
      name: "ModuleRegistry",
      path: "src/ModuleRegistry.sol:ModuleRegistry",
      address: manifest.registry,
      argsHex: encodeAbiParameters(parseAbiParameters("address"), [manifest.owner]),
    },
    {
      name: "BoardExtension",
      path: "src/extensions/BoardExtension.sol:BoardExtension",
      address: manifest.boardExtension,
      argsHex: "0x",
    },
    {
      name: "ModulethRenderer",
      path: "src/ModulethRenderer.sol:ModulethRenderer",
      address: manifest.renderer,
      argsHex: encodeAbiParameters(parseAbiParameters("address"), [manifest.registry]),
    },
    {
      name: "ModulethApp",
      path: "src/ModulethApp.sol:ModulethApp",
      address: manifest.appImplementation,
      argsHex: encodeAbiParameters(parseAbiParameters("address, address"), [
        manifest.registry,
        manifest.renderer,
      ]),
    },
    {
      name: "ModulethFactory",
      path: "src/ModulethFactory.sol:ModulethFactory",
      address: manifest.factory,
      argsHex: encodeAbiParameters(parseAbiParameters("address, address, address"), [
        manifest.registry,
        manifest.appImplementation,
        manifest.owner,
      ]),
    },
  ];

  for (const t of targets) {
    log(`[verify] Verifying ${t.name} (${t.address}) on chain ${manifest.chainId}…`);
    const args = [
      "verify-contract",
      "--root",
      resolve(rootDir, "contracts"),
      "--chain-id",
      String(manifest.chainId),
      "--etherscan-api-key",
      apiKey,
      "--watch",
      ...(t.argsHex !== "0x" ? ["--constructor-args", t.argsHex] : []),
      t.address,
      t.path,
    ];
    const res = spawnSync("forge", args, { stdio: "inherit" });
    if (res.status !== 0) {
      log(`[verify] Warning: forge verify-contract exited with status ${res.status} for ${t.name}`);
    }
  }
}

function parseCliArgs(argv: string[]): DeploySuiteOptions & { help?: boolean } {
  const out: DeploySuiteOptions & { help?: boolean } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--network" || arg === "-n") {
      out.network = argv[++i];
    } else if (arg.startsWith("--network=")) {
      out.network = arg.slice("--network=".length);
    } else if (arg === "--rpc-url") {
      out.rpcUrl = argv[++i];
    } else if (arg.startsWith("--rpc-url=")) {
      out.rpcUrl = arg.slice("--rpc-url=".length);
    } else if (arg === "--manifest") {
      out.manifestPath = resolve(process.cwd(), argv[++i]);
    } else if (arg === "--onchain-wasm") {
      out.onchainWasm = true;
    } else if (arg === "--cdn-wasm") {
      out.onchainWasm = false;
    } else if (arg === "--skip-automerge" || arg === "--lite") {
      out.skipAutomerge = true;
    } else if (arg === "--no-sample-apps") {
      out.spawnSampleApps = false;
    } else if (arg === "--fresh") {
      out.fresh = true;
    } else if (arg === "--dry-run") {
      out.dryRun = true;
    } else if (arg === "--verify") {
      out.verify = true;
    }
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  loadDotEnvFiles();
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log(`Usage: pnpm deploy -- [options]

Options:
  --network <name>     sepolia (default) | base-sepolia | base | mainnet | anvil
  --rpc-url <url>      Override RPC URL (otherwise reads SEPOLIA_RPC_URL / BASE_SEPOLIA_RPC_URL / RPC_URL)
  --manifest <path>    Output/checkpoint manifest file (default: deployments/<network>.json)
  --cdn-wasm           Use SHA-256-verified CDN for automerge.wasm (default on Sepolia/Base/Mainnet; saves 27 chunks)
  --onchain-wasm       Upload 646 KB automerge.wasm.gz across 27 SSTORE2 chunks (default on local Anvil)
  --skip-automerge     Skip Automerge + Whiteboard bundles & Collaborative Workspace template entirely
  --no-sample-apps     Register templates only without spawning sample app instances
  --fresh              Deploy new contracts instead of resuming from existing manifest (chunks still reuse on-chain bytecode)
  --verify             Verify deployed contracts on Etherscan/Basescan using ETHERSCAN_API_KEY
  --dry-run            Check RPC, deployer balance, and cached vs missing SSTORE2 chunks without broadcasting
`);
    process.exit(0);
  }

  const network = cli.network || "sepolia";
  const preset = NETWORK_PRESETS[network.toLowerCase()];
  const manifestRel = preset?.defaultManifestRel || `deployments/${network}.json`;

  const result = await deployModulethSuite({ ...cli, network });
  if (!cli.dryRun) {
    console.log("\n============================================================");
    console.log(`Moduleth Deployed on ${result.network} (Chain #${result.chainId})`);
    console.log(`  Manifest          : ${cli.manifestPath || manifestRel}`);
    console.log(`  ModuleRegistry    : ${result.registry}`);
    console.log(`  BoardExtension    : ${result.boardExtension}`);
    console.log(`  ModulethRenderer  : ${result.renderer}`);
    console.log(`  ModulethApp Impl  : ${result.appImplementation}`);
    console.log(`  ModulethFactory   : ${result.factory}`);
    if (result.sampleApp) {
      console.log(`  Standard Space    : ${result.sampleApp}`);
    }
    if (result.workspaceApp) {
      console.log(`  Collab Workspace  : ${result.workspaceApp}`);
    }
    if (preset?.explorerUrl) {
      console.log(`  Explorer Factory  : ${preset.explorerUrl}/address/${result.factory}`);
    }
    console.log(`\nRun local gateway against this deploy:`);
    console.log(
      `  DEPLOY_MANIFEST=${cli.manifestPath || manifestRel} pnpm dev:host`
    );
    console.log("============================================================\n");
  }
}
