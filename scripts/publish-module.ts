import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Address,
  type Hex,
  createPublicClient,
  createWalletClient,
  formatEther,
  http,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  CHUNK_SALT,
  SAFE_SINGLETON_FACTORY,
  moduleRegistryAbi,
  predictChunkPointer,
  splitIntoSSTORE2Chunks,
  uploadChunksToSSTORE2,
} from "../packages/sstore2-utils/src/index.ts";
import { type DeployManifest, NETWORK_PRESETS } from "./deploy.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

const ANVIL_DEFAULT_PK: Hex =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

interface OfficialModuleFiles {
  slug: string;
  bundleRelPath: string;
  manifestRelPath?: string;
}

const OFFICIAL_MODULES: Record<string, OfficialModuleFiles> = {
  core: {
    slug: "core",
    bundleRelPath: "packages/core/dist/core.js.gz",
  },
  admin: {
    slug: "admin",
    bundleRelPath: "packages/modules/dist/admin.js.gz",
  },
  trystero: {
    slug: "trystero",
    bundleRelPath: "packages/modules/dist/trystero.js.gz",
    manifestRelPath: "packages/modules/dist/trystero.manifest.json",
  },
  chat: {
    slug: "chat",
    bundleRelPath: "packages/modules/dist/chat.js.gz",
    manifestRelPath: "packages/modules/dist/chat.manifest.json",
  },
  inspector: {
    slug: "inspector",
    bundleRelPath: "packages/modules/dist/inspector.js.gz",
  },
  automerge: {
    slug: "automerge",
    bundleRelPath: "packages/modules/dist/automerge.js.gz",
    manifestRelPath: "packages/modules/dist/automerge.manifest.json",
  },
  whiteboard: {
    slug: "whiteboard",
    bundleRelPath: "packages/modules/dist/whiteboard.js.gz",
    manifestRelPath: "packages/modules/dist/whiteboard.manifest.json",
  },
  docs: {
    slug: "docs",
    bundleRelPath: "packages/modules/dist/docs.js.gz",
    manifestRelPath: "packages/modules/dist/docs.manifest.json",
  },
  rpc: {
    slug: "rpc",
    bundleRelPath: "packages/modules/dist/rpc.js.gz",
    manifestRelPath: "packages/modules/dist/rpc.manifest.json",
  },
  board: {
    slug: "board",
    bundleRelPath: "packages/modules/dist/board.js.gz",
    manifestRelPath: "packages/modules/dist/board.manifest.json",
  },
};

export interface PublishModuleOptions {
  moduleName: string;
  network?: string;
  rpcUrl?: string;
  manifestPath?: string;
  privateKey?: Hex;
  dryRun?: boolean;
  force?: boolean;
  quiet?: boolean;
}

export interface PublishModuleResult {
  moduleId: Hex;
  name: string;
  previousVersion: number;
  version: number;
  routePath: string;
  bundlePointers: Address[];
  manifestPointers: Address[];
  txHash?: Hex;
  skipped?: boolean;
}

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

function normalizePrivateKey(raw?: string): Hex | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return (trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`) as Hex;
}

function pointersEqual(a: readonly Address[], b: readonly Address[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].toLowerCase() !== b[i].toLowerCase()) return false;
  }
  return true;
}

function resolveOfficialSlug(rawName: string): OfficialModuleFiles {
  const cleaned = rawName.trim().toLowerCase().replace(/^official\//, "");
  const entry = OFFICIAL_MODULES[cleaned];
  if (!entry) {
    throw new Error(
      `Unknown official module "${rawName}". Supported: ${Object.keys(OFFICIAL_MODULES)
        .map((s) => `official/${s}`)
        .join(", ")}`
    );
  }
  return entry;
}

export async function publishOfficialModuleUpdate(
  opts: PublishModuleOptions
): Promise<PublishModuleResult> {
  const networkKey = (opts.network || "anvil").toLowerCase();
  const preset = NETWORK_PRESETS[networkKey];
  if (!preset) {
    throw new Error(
      `Unknown network "${networkKey}". Supported: ${Object.keys(NETWORK_PRESETS).join(", ")}`
    );
  }

  const log = (...args: unknown[]) => {
    if (!opts.quiet) console.log(...args);
  };

  const modSpec = resolveOfficialSlug(opts.moduleName);
  const fullName = `official/${modSpec.slug}`;

  const bundleAbs = resolve(rootDir, modSpec.bundleRelPath);
  if (!existsSync(bundleAbs)) {
    throw new Error(
      `Missing built bundle ${modSpec.bundleRelPath}. Run \`pnpm build\` first.`
    );
  }
  const bundleBytes = new Uint8Array(readFileSync(bundleAbs));

  let manifestBytes: Uint8Array | null = null;
  if (modSpec.manifestRelPath) {
    const manifestAbs = resolve(rootDir, modSpec.manifestRelPath);
    if (!existsSync(manifestAbs)) {
      throw new Error(
        `Missing built manifest ${modSpec.manifestRelPath}. Run \`pnpm build\` first.`
      );
    }
    manifestBytes = new Uint8Array(readFileSync(manifestAbs));
  }

  const manifestFile = opts.manifestPath
    ? resolve(opts.manifestPath)
    : resolve(rootDir, preset.defaultManifestRel);
  if (!existsSync(manifestFile)) {
    throw new Error(
      `Missing deploy manifest ${manifestFile}. Deploy the suite first or pass --manifest <path>.`
    );
  }
  const deployManifest = JSON.parse(
    readFileSync(manifestFile, "utf8")
  ) as DeployManifest;
  if (!deployManifest.registry) {
    throw new Error(`Deploy manifest ${manifestFile} is missing a registry address.`);
  }

  let rpcUrl = opts.rpcUrl;
  if (!rpcUrl) {
    for (const envName of preset.rpcEnvVars) {
      if (process.env[envName]?.trim()) {
        rpcUrl = process.env[envName]!.trim();
        break;
      }
    }
  }
  if (!rpcUrl) rpcUrl = deployManifest.rpcUrl || preset.defaultRpcUrl;
  if (!rpcUrl) {
    throw new Error(`No RPC URL provided for network "${networkKey}".`);
  }

  const pk =
    opts.privateKey ||
    (networkKey === "anvil"
      ? normalizePrivateKey(process.env.ANVIL_PRIVATE_KEY) || ANVIL_DEFAULT_PK
      : normalizePrivateKey(
          process.env.DEPLOYER_PRIVATE_KEY || process.env.PRIVATE_KEY
        ));
  if (!pk) {
    throw new Error(
      `Missing deployer private key for "${networkKey}". Set DEPLOYER_PRIVATE_KEY (or PRIVATE_KEY).`
    );
  }

  const account = privateKeyToAccount(pk);
  if (
    deployManifest.owner &&
    account.address.toLowerCase() !== deployManifest.owner.toLowerCase()
  ) {
    throw new Error(
      `Signer ${account.address} does not match registry owner ${deployManifest.owner} in ${manifestFile}.`
    );
  }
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
      `RPC chainId mismatch: expected ${preset.chain.id} (${preset.chain.name}), got ${remoteChainId}`
    );
  }

  const registry = deployManifest.registry;
  const deployer = deployManifest.chunkDeployer || SAFE_SINGLETON_FACTORY;
  const balance = await publicClient.getBalance({ address: account.address });

  const modId = await publicClient.readContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "computeModuleId",
    args: ["official", modSpec.slug],
  });
  const curVer = Number(
    await publicClient.readContract({
      address: registry,
      abi: moduleRegistryAbi,
      functionName: "latestVersion",
      args: [modId],
    })
  );
  if (curVer < 1) {
    throw new Error(
      `${fullName} has not been published to ${registry} yet (latestVersion=0). Run the full deploy script first.`
    );
  }

  const prev = await publicClient.readContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "getModuleVersion",
    args: [modId, curVer],
  });

  const entryImport = prev.imports.find((im) => im.specifier === prev.entrySpecifier);
  const prevEntryRoute =
    entryImport?.routePath || `modules/official/${modSpec.slug}@${curVer}.js`;
  const prevEntryAssetIdx = prev.assets.findIndex(
    (a) => a.routePath === prevEntryRoute
  );
  if (prevEntryAssetIdx === -1) {
    throw new Error(
      `Could not locate entry asset "${prevEntryRoute}" in ${fullName}@${curVer}.`
    );
  }

  const bundleChunks = splitIntoSSTORE2Chunks(bundleBytes);
  const predictedBundlePtrs = bundleChunks.map((c) =>
    predictChunkPointer(c, deployer, CHUNK_SALT)
  );
  const manifestChunks = manifestBytes ? splitIntoSSTORE2Chunks(manifestBytes) : [];
  const predictedManifestPtrs = manifestChunks.map((c) =>
    predictChunkPointer(c, deployer, CHUNK_SALT)
  );

  const bundleUnchanged = pointersEqual(
    prev.assets[prevEntryAssetIdx].pointers,
    predictedBundlePtrs
  );
  const manifestUnchanged = pointersEqual(
    prev.manifestPointers,
    predictedManifestPtrs
  );

  const nextVer = curVer + 1;
  const nextEntryRoute = `modules/official/${modSpec.slug}@${nextVer}.js`;

  log(`[publish:${networkKey}] Module   : ${fullName} (v${curVer} -> v${nextVer})`);
  log(`[publish:${networkKey}] Registry : ${registry}`);
  log(
    `[publish:${networkKey}] Deployer : ${account.address} (balance: ${formatEther(
      balance
    )} ETH)`
  );
  log(
    `[publish:${networkKey}] Bundle   : ${modSpec.bundleRelPath} (${(
      bundleBytes.length / 1024
    ).toFixed(1)} KB, ${bundleChunks.length} chunk${
      bundleChunks.length === 1 ? "" : "s"
    }) -> ${nextEntryRoute}`
  );

  if (bundleUnchanged && manifestUnchanged && !opts.force) {
    log(
      `[publish:${networkKey}] No changes vs ${fullName}@${curVer} (SSTORE2 chunk pointers identical). Pass --force to publish anyway.`
    );
    return {
      moduleId: modId,
      name: fullName,
      previousVersion: curVer,
      version: curVer,
      routePath: prevEntryRoute,
      bundlePointers: [...predictedBundlePtrs],
      manifestPointers: [...predictedManifestPtrs],
      skipped: true,
    };
  }

  const allNewPtrs = [...predictedBundlePtrs, ...predictedManifestPtrs];
  let cachedCount = 0;
  let missingCount = 0;
  for (const ptr of allNewPtrs) {
    const code = await publicClient.getCode({ address: ptr });
    if (code && code !== "0x") cachedCount++;
    else missingCount++;
  }

  if (opts.dryRun) {
    log(
      `[publish:${networkKey}] Dry run complete: ${allNewPtrs.length} chunk${
        allNewPtrs.length === 1 ? "" : "s"
      } (${cachedCount} already on-chain, ${missingCount} new to deploy) + 1 publishModule tx.`
    );
    return {
      moduleId: modId,
      name: fullName,
      previousVersion: curVer,
      version: nextVer,
      routePath: nextEntryRoute,
      bundlePointers: [...predictedBundlePtrs],
      manifestPointers: [...predictedManifestPtrs],
    };
  }

  const bundleUpload = await uploadChunksToSSTORE2({
    publicClient,
    walletClient,
    data: bundleBytes,
    deployer,
    salt: CHUNK_SALT,
    label: `${fullName}@${nextVer}`,
    onChunkProgress: (ev) => {
      if (ev.alreadyDeployed) {
        log(
          `[sstore2] ${fullName}@${nextVer} chunk ${ev.chunkIndex + 1}/${
            ev.totalChunks
          } cached (${ev.pointer})`
        );
      } else {
        log(
          `[sstore2] ${fullName}@${nextVer} chunk ${ev.chunkIndex + 1}/${
            ev.totalChunks
          } deployed -> ${ev.pointer}`
        );
      }
    },
  });
  const uploadedBundlePtrs = bundleUpload.pointers;

  const uploadedManifestPtrs = manifestBytes
    ? (
        await uploadChunksToSSTORE2({
          publicClient,
          walletClient,
          data: manifestBytes,
          deployer,
          salt: CHUNK_SALT,
          label: `${fullName}@${nextVer}.manifest`,
          onChunkProgress: (ev) => {
            if (ev.alreadyDeployed) {
              log(
                `[sstore2] ${fullName}@${nextVer}.manifest chunk ${
                  ev.chunkIndex + 1
                }/${ev.totalChunks} cached (${ev.pointer})`
              );
            } else {
              log(
                `[sstore2] ${fullName}@${nextVer}.manifest chunk ${
                  ev.chunkIndex + 1
                }/${ev.totalChunks} deployed -> ${ev.pointer}`
              );
            }
          },
        })
      ).pointers
    : [];

  const nextAssets = prev.assets.map((asset, idx) =>
    idx === prevEntryAssetIdx
      ? {
          routePath: nextEntryRoute,
          pointers: uploadedBundlePtrs,
          contentType: asset.contentType,
          gzipped: asset.gzipped,
        }
      : {
          routePath: asset.routePath,
          pointers: [...asset.pointers],
          contentType: asset.contentType,
          gzipped: asset.gzipped,
        }
  );

  const nextImports = prev.imports.map((im) =>
    im.specifier === prev.entrySpecifier || im.routePath === prevEntryRoute
      ? { specifier: im.specifier, routePath: nextEntryRoute }
      : { specifier: im.specifier, routePath: im.routePath }
  );

  const txHash = await walletClient.writeContract({
    address: registry,
    abi: moduleRegistryAbi,
    functionName: "publishModule",
    args: [
      {
        namespace: prev.namespace,
        slug: prev.slug,
        kind: prev.kind,
        label: prev.label,
        entrySpecifier: prev.entrySpecifier,
        manifestPointers: uploadedManifestPtrs,
        provides: [...prev.provides],
        requires: [...prev.requires],
        extension: prev.extension,
        assets: nextAssets,
        imports: nextImports,
      },
    ],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") {
    throw new Error(`publishModule reverted for ${fullName}@${nextVer} (${txHash})`);
  }

  log(`[registry] Published ${fullName}@${nextVer} (tx: ${txHash})`);
  if (modSpec.slug === "admin") {
    log(
      `[upgrade] All unfrozen apps automatically pick up implicit official/admin@${nextVer} on next reload.`
    );
  } else {
    log(
      `[upgrade] To upgrade an existing app, open the Admin drawer -> Modules -> switch ${fullName} from v${curVer} to v${nextVer} -> Apply Modules.`
    );
  }

  return {
    moduleId: modId,
    name: fullName,
    previousVersion: curVer,
    version: nextVer,
    routePath: nextEntryRoute,
    bundlePointers: uploadedBundlePtrs,
    manifestPointers: uploadedManifestPtrs,
    txHash,
  };
}

function parseCliArgs(
  argv: string[]
): Partial<PublishModuleOptions> & { help?: boolean } {
  const out: Partial<PublishModuleOptions> & { help?: boolean } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      continue;
    } else if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--module" || arg === "-m") {
      out.moduleName = argv[++i];
    } else if (arg.startsWith("--module=")) {
      out.moduleName = arg.slice("--module=".length);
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
    } else if (arg === "--dry-run") {
      out.dryRun = true;
    } else if (arg === "--force") {
      out.force = true;
    } else if (!arg.startsWith("-") && !out.moduleName) {
      out.moduleName = arg;
    }
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  loadDotEnvFiles();
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help || !cli.moduleName) {
    console.log(`Usage: pnpm publish:module -- <module> [options]

Publishes the next immutable version (vN -> vN+1) of an official Moduleth module
to an already-deployed ModuleRegistry, uploading only new SSTORE2 chunks and
bumping the entry routePath to modules/official/<slug>@<N+1>.js.

Modules:
  ${Object.keys(OFFICIAL_MODULES)
    .map((s) => `official/${s}`)
    .join(" | ")}
  (or shorthand slug, e.g. "docs")

Options:
  --module, -m <name>  Module to publish (also accepted as positional arg)
  --network, -n <net>  anvil (default) | sepolia | base-sepolia | base | mainnet
  --rpc-url <url>      Override RPC URL
  --manifest <path>    Deploy manifest path (default: deployments/<network>.json or .local-deploy.json)
  --dry-run            Inspect chunk diff and next version without broadcasting
  --force              Publish a new version even if chunk pointers match the latest version
`);
    process.exit(cli.help ? 0 : 1);
  }

  await publishOfficialModuleUpdate({
    moduleName: cli.moduleName,
    network: cli.network,
    rpcUrl: cli.rpcUrl,
    manifestPath: cli.manifestPath,
    dryRun: cli.dryRun,
    force: cli.force,
  });
}
