import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http } from "viem";
import { seedLocal } from "./seed-local.ts";
import { createGatewayServer } from "../packages/web-host/src/server.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

const anvilPort = Number(process.env.ANVIL_PORT || 8545);
const gatewayPort = Number(process.env.PORT || 3000);
const rpcUrl = `http://127.0.0.1:${anvilPort}`;

async function isRpcUp(): Promise<boolean> {
  try {
    const client = createPublicClient({ transport: http(rpcUrl) });
    await client.getChainId();
    return true;
  } catch {
    return false;
  }
}

async function waitForRpc(timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isRpcUp()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Anvil did not respond at ${rpcUrl} within ${timeoutMs}ms`);
}

let anvilProc: ChildProcess | null = null;
if (!(await isRpcUp())) {
  console.log(`[dev:spine] Starting local Anvil on ${rpcUrl}…`);
  anvilProc = spawn("anvil", ["--port", String(anvilPort), "--silent"], {
    cwd: rootDir,
    stdio: "inherit",
  });
  await waitForRpc();
} else {
  console.log(`[dev:spine] Reusing running RPC at ${rpcUrl}`);
}

if (!existsSync(resolve(rootDir, "contracts/out/ModulethFactory.sol/ModulethFactory.json"))) {
  throw new Error("Contracts not compiled yet. Run `forge build --root contracts` first.");
}

console.log("[dev:spine] Seeding canonical EthFS + Moduleth contracts…");
const deployed = await seedLocal(rpcUrl);

const server = createGatewayServer({
  port: gatewayPort,
  rpcOverrides: { 31337: rpcUrl },
  deployManifestPath: resolve(rootDir, ".local-deploy.json"),
});

server.listen(gatewayPort, "127.0.0.1", () => {
  console.log("\n============================================================");
  console.log(`Moduleth Spine Ready!`);
  console.log(`  Companion Home : http://127.0.0.1:${gatewayPort}/`);
  console.log(`  Standard Space : http://127.0.0.1:${gatewayPort}/app/31337/${deployed.sampleApp}/`);
  console.log(`  Collab Space   : http://127.0.0.1:${gatewayPort}/app/31337/${deployed.workspaceApp}/`);
  console.log(`  Native Web3 URL: web3://${deployed.workspaceApp}:31337/`);
  console.log("============================================================\n");
});

function shutdown() {
  server.close();
  if (anvilProc) anvilProc.kill("SIGTERM");
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
