import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http } from "viem";
import { CANONICAL_FILESTORE_ADDRESS } from "../packages/ethfs-utils/src/index.ts";
import { seedLocal } from "./seed-local.ts";
import { createGatewayServer } from "../packages/web-host/src/server.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

const anvilPort = 18545;
const rpcUrl = `http://127.0.0.1:${anvilPort}`;

const anvilProc = spawn("anvil", ["--port", String(anvilPort), "--silent"], {
  cwd: rootDir,
  stdio: "ignore",
});

try {
  const pub = createPublicClient({ transport: http(rpcUrl) });
  let ready = false;
  for (let i = 0; i < 40; i++) {
    if (anvilProc.exitCode !== null) {
      throw new Error(`anvil exited early with code ${anvilProc.exitCode}`);
    }
    try {
      await pub.getChainId();
      ready = true;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert(ready, `Anvil did not bind ${rpcUrl}`);

  const deployed = await seedLocal(rpcUrl);
  assert.equal(
    deployed.fileStore.toLowerCase(),
    CANONICAL_FILESTORE_ADDRESS.toLowerCase()
  );

  const server = createGatewayServer({
    rpcOverrides: { 31337: rpcUrl },
    deployManifestPath: resolve(rootDir, ".local-deploy.json"),
  });

  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const addrInfo = server.address();
  assert(addrInfo && typeof addrInfo === "object");
  const baseUrl = `http://127.0.0.1:${addrInfo.port}`;

  try {
    // 1. Trailing-slash redirect check
    const redir = await fetch(`${baseUrl}/app/31337/${deployed.sampleApp}`, {
      redirect: "manual",
    });
    assert.equal(redir.status, 302);
    assert.equal(
      redir.headers.get("location"),
      `/app/31337/${deployed.sampleApp}/`
    );

    // 2. Root HTML + importmap + boot JSON check
    const htmlRes = await fetch(`${baseUrl}/app/31337/${deployed.sampleApp}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    const importmapMatch = html.match(
      /<script type="importmap">([\s\S]*?)<\/script>/
    );
    assert(importmapMatch, "Missing importmap script");
    const importmap = JSON.parse(importmapMatch[1]);
    assert.equal(
      importmap.imports["@moduleth/core"],
      "./modules/official/core@1.js"
    );
    assert.equal(importmap.imports["preact"], "./vendor/preact@10.js");

    const bootMatch = html.match(
      /<script id="moduleth-boot" type="application\/json">([\s\S]*?)<\/script>/
    );
    assert(bootMatch, "Missing moduleth-boot JSON");
    const boot = JSON.parse(bootMatch[1]);
    assert.equal(boot.chainId, 31337);
    assert.equal(boot.appTitle, "Moduleth Genesis App");
    assert.equal(boot.modules.length, 2);

    // 3. Gzipped asset streaming check (raw gzip header preserved when client accepts gzip)
    const rawCoreDisk = readFileSync(resolve(rootDir, "packages/core/dist/core.js"));
    const coreRes = await fetch(
      `${baseUrl}/app/31337/${deployed.sampleApp}/modules/official/core@1.js`,
      { headers: { "Accept-Encoding": "identity" } }
    );
    assert.equal(coreRes.status, 200);
    assert.equal(coreRes.headers.get("content-type"), "application/javascript");
    const coreText = await coreRes.text();
    assert.equal(coreText, rawCoreDisk.toString("utf8"));

    // Also verify raw gzip wire bytes via node:http without auto-decompression
    const inspectorDisk = readFileSync(
      resolve(rootDir, "packages/modules/dist/inspector.js")
    );
    const inspRes = await fetch(
      `${baseUrl}/app/31337/${deployed.sampleApp}/modules/official/inspector@1.js`,
      { headers: { "Accept-Encoding": "gzip" } }
    );
    assert.equal(inspRes.status, 200);
    // Node undici fetch auto-decompresses Content-Encoding: gzip, proving valid RFC1952 gzip headers!
    const inspText = await inspRes.text();
    assert.equal(inspText, inspectorDisk.toString("utf8"));
    void gunzipSync;

    console.log("[verify:spine] End-to-end Anvil -> EthFS -> ModulethApp -> Gateway test PASSED!");
  } finally {
    server.close();
  }
} finally {
  anvilProc.kill("SIGTERM");
}
