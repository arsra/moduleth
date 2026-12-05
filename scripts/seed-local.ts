import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Address } from "viem";
import { deployModulethSuite, type DeployManifest } from "./deploy.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

const ANVIL_DEFAULT_PK =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

export type SeededLocalManifest = DeployManifest & {
  sampleApp: Address;
  workspaceApp: Address;
};

export async function seedLocal(
  rpcUrl = "http://127.0.0.1:8545",
  opts?: { manifestPath?: string; quiet?: boolean }
): Promise<SeededLocalManifest> {
  const res = await deployModulethSuite({
    network: "anvil",
    rpcUrl,
    privateKey: ANVIL_DEFAULT_PK,
    manifestPath: opts?.manifestPath || resolve(rootDir, ".local-deploy.json"),
    fresh: true,
    quiet: opts?.quiet ?? true,
  });
  if (!res.sampleApp || !res.workspaceApp) {
    throw new Error("Expected sampleApp and workspaceApp in seedLocal result");
  }
  return res as SeededLocalManifest;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = await seedLocal(
    process.env.ANVIL_RPC_URL || "http://127.0.0.1:8545",
    { quiet: false }
  );
  console.log("[seed:local] Deployed & seeded successfully:");
  console.log(JSON.stringify(result, null, 2));
}
