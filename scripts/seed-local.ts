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

export async function seedLocal(rpcUrl = "http://127.0.0.1:8545") {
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

  // 3. Deploy ModuleRegistry, BoardExtension, and ModulethFactory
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

  // 4. Upload built gzipped ESM bundles to EthFS FileStore
  const assetsToUpload = [
    {
      filename: "vendor/preact@10.js.gz",
      diskPath: resolve(rootDir, "packages/core/dist/preact.js.gz"),
      contentType: "application/javascript",
    },
    {
      filename: "vendor/eth-crypto@1.js.gz",
      diskPath: resolve(rootDir, "packages/core/dist/eth-crypto.js.gz"),
      contentType: "application/javascript",
    },
    {
      filename: "official/core@1.js.gz",
      diskPath: resolve(rootDir, "packages/core/dist/core.js.gz"),
      contentType: "application/javascript",
    },
    {
      filename: "official/inspector@1.js.gz",
      diskPath: resolve(rootDir, "packages/modules/dist/inspector.js.gz"),
      contentType: "application/javascript",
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
      contentEncoding: "gzip",
    });
  }

  // 5. Register official/core and official/inspector in ModuleRegistry
  const capKernel = computeCapabilityId("kernel");
  const zeroAddress = "0x0000000000000000000000000000000000000000" as Address;

  const coreTx = await walletClient.writeContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "publishModule",
    args: [
      {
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
      },
    ],
  });
  await publicClient.waitForTransactionReceipt({ hash: coreTx });

  const inspectorTx = await walletClient.writeContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "publishModule",
    args: [
      {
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
          {
            routePath: "vendor/preact@10.js",
            ethfsFilename: "vendor/preact@10.js.gz",
            contentType: "application/javascript",
            gzipped: true,
          },
          {
            routePath: "modules/official/inspector@1.js",
            ethfsFilename: "official/inspector@1.js.gz",
            contentType: "application/javascript",
            gzipped: true,
          },
        ],
        imports: [
          { specifier: "preact", routePath: "vendor/preact@10.js" },
          { specifier: "preact/hooks", routePath: "vendor/preact@10.js" },
          { specifier: "preact/jsx-runtime", routePath: "vendor/preact@10.js" },
          {
            specifier: "@moduleth/inspector",
            routePath: "modules/official/inspector@1.js",
          },
        ],
      },
    ],
  });
  await publicClient.waitForTransactionReceipt({ hash: inspectorTx });

  const coreId = await publicClient.readContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "computeModuleId",
    args: ["official", "core"],
  });
  const inspectorId = await publicClient.readContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "computeModuleId",
    args: ["official", "inspector"],
  });

  // 6. Register starter template & spawn Genesis sample app
  const tplTx = await walletClient.writeContract({
    address: factory,
    abi: modulethFactoryAbi,
    functionName: "createTemplate",
    args: [
      {
        slug: "spine-starter",
        title: "Spine Starter",
        description: "Core ~4KB Host Kernel + EthFS Preact Inspector",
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
  await publicClient.waitForTransactionReceipt({ hash: tplTx });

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
    args: [0n, "Moduleth Genesis App", [], [], salt, false],
  });
  await publicClient.waitForTransactionReceipt({ hash: spawnTx });

  const manifest = {
    chainId: 31337,
    rpcUrl,
    owner: account.address,
    fileStore: CANONICAL_FILESTORE_ADDRESS,
    registry,
    boardExtension,
    factory,
    sampleApp,
  };
  writeFileSync(
    resolve(rootDir, ".local-deploy.json"),
    JSON.stringify(manifest, null, 2)
  );
  return manifest;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = await seedLocal(process.env.ANVIL_RPC_URL || "http://127.0.0.1:8545");
  console.log("[seed:local] Deployed & seeded successfully:");
  console.log(JSON.stringify(result, null, 2));
}
