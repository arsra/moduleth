import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Hex, createPublicClient, http } from "viem";
import {
  CANONICAL_FILESTORE_ADDRESS,
  modulethAppAbi,
} from "../packages/ethfs-utils/src/index.ts";
import { seedLocal } from "./seed-local.ts";
import {
  createGatewayServer,
  parseSubdomainTarget,
} from "../packages/web-host/src/server.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

function httpGetWithHost(
  port: number,
  hostHeader: string,
  path: string
): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: {
          Host: hostHeader,
          "Accept-Encoding": "identity",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () =>
          resolveReq({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        );
      }
    );
    req.on("error", rejectReq);
    req.end();
  });
}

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

  // Unit check for subdomain parser
  const parsedSub = parseSubdomainTarget(
    `${deployed.sampleApp.toUpperCase()}.31337.localhost:3000`,
    8453
  );
  assert.deepEqual(parsedSub, {
    prefix: "app",
    chainId: 31337,
    targetAddress: deployed.sampleApp.toLowerCase(),
  });

  const server = createGatewayServer({
    rpcOverrides: { 31337: rpcUrl },
    deployManifestPath: resolve(rootDir, ".local-deploy.json"),
  });

  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const addrInfo = server.address();
  assert(addrInfo && typeof addrInfo === "object");
  const baseUrl = `http://127.0.0.1:${addrInfo.port}`;

  try {
    // 1. Trailing-slash redirect check on path fallback
    const redir = await fetch(`${baseUrl}/app/31337/${deployed.sampleApp}`, {
      redirect: "manual",
    });
    assert.equal(redir.status, 302);
    assert.equal(
      redir.headers.get("location"),
      `/app/31337/${deployed.sampleApp}/`
    );

    // 2. Root HTML + importmap + boot JSON + strict on-chain CSP sha256 verification
    const htmlRes = await fetch(`${baseUrl}/app/31337/${deployed.sampleApp}/`);
    assert.equal(htmlRes.status, 200);
    const cspHeader = htmlRes.headers.get("content-security-policy") || "";
    assert(cspHeader.includes("frame-ancestors 'none'"), "Missing frame-ancestors CSP");
    assert(cspHeader.includes("connect-src 'self'"), "Expected strict connect-src 'self'");

    const html = await htmlRes.text();
    const importmapMatch = html.match(
      /<script type="importmap">([\s\S]*?)<\/script>/
    );
    assert(importmapMatch, "Missing importmap script");
    const importmapRaw = importmapMatch[1];
    const importmapSha = createHash("sha256").update(importmapRaw, "utf8").digest("base64");
    assert(
      cspHeader.includes(`'sha256-${importmapSha}'`),
      `CSP header missing exact importmap sha256-${importmapSha}`
    );

    const modScriptMatch = html.match(
      /<script type="module">([\s\S]*?)<\/script>/
    );
    assert(modScriptMatch, "Missing module entry script");
    const modScriptSha = createHash("sha256")
      .update(modScriptMatch[1], "utf8")
      .digest("base64");
    assert(
      cspHeader.includes(`'sha256-${modScriptSha}'`),
      `CSP header missing exact entry module sha256-${modScriptSha}`
    );

    const importmap = JSON.parse(importmapRaw);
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

    // 3. Subdomain Origin Isolation check (`<0xAddr>.31337.localhost:<port>`)
    const subHost = `${deployed.sampleApp.toLowerCase()}.31337.localhost:${addrInfo.port}`;
    const subRoot = await httpGetWithHost(addrInfo.port, subHost, "/");
    assert.equal(subRoot.statusCode, 200);
    assert.equal(subRoot.body.toString("utf8"), html);

    const rawCoreDisk = readFileSync(resolve(rootDir, "packages/core/dist/core.js"));
    const subCore = await httpGetWithHost(
      addrInfo.port,
      subHost,
      "/modules/official/core@1.js"
    );
    assert.equal(subCore.statusCode, 200);
    assert.equal(subCore.body.toString("utf8"), rawCoreDisk.toString("utf8"));

    // 4. Gzipped asset streaming check
    const inspectorDisk = readFileSync(
      resolve(rootDir, "packages/modules/dist/inspector.js")
    );
    const inspRes = await fetch(
      `${baseUrl}/app/31337/${deployed.sampleApp}/modules/official/inspector@1.js`,
      { headers: { "Accept-Encoding": "gzip" } }
    );
    assert.equal(inspRes.status, 200);
    const inspText = await inspRes.text();
    assert.equal(inspText, inspectorDisk.toString("utf8"));

    // 5. ERC-8244 Standalone `html()` + `rawAsset()` + Web DecompressionStream('gzip') check
    const standaloneRes = await fetch(
      `${baseUrl}/standalone/31337/${deployed.sampleApp}.html?download=1`
    );
    assert.equal(standaloneRes.status, 200);
    assert(
      (standaloneRes.headers.get("content-disposition") || "").includes("attachment;"),
      "Expected attachment Content-Disposition on standalone download"
    );
    const standaloneHtml = await standaloneRes.text();
    const bundleMapMatch = standaloneHtml.match(
      /<script id="moduleth-bundle-map" type="application\/json">([\s\S]*?)<\/script>/
    );
    assert(bundleMapMatch, "Missing moduleth-bundle-map in ERC-8244 html()");
    const bundleMap = JSON.parse(bundleMapMatch[1]);
    assert.equal(bundleMap.entry, "@moduleth/core");
    assert.equal(bundleMap.csp, "script-src blob:; connect-src 'none'");

    const coreAssetDesc = bundleMap.assets.find(
      (a: { path: string }) => a.path === "modules/official/core@1.js"
    );
    assert(coreAssetDesc && coreAssetDesc.gz === true);

    const coreGzHex = (await pub.readContract({
      address: deployed.sampleApp,
      abi: modulethAppAbi,
      functionName: "rawAsset",
      args: [coreAssetDesc.path],
    })) as Hex;
    const coreGzBytes = Buffer.from(coreGzHex.slice(2), "hex");
    const inflatedBuf = await new Response(
      new Blob([coreGzBytes]).stream().pipeThrough(new DecompressionStream("gzip"))
    ).arrayBuffer();
    assert.equal(
      Buffer.from(inflatedBuf).toString("utf8"),
      rawCoreDisk.toString("utf8")
    );

    console.log(
      "[verify:spine] End-to-end Anvil -> EthFS -> Subdomain Origin + CSP sha256 + ERC-8244 html() PASSED!"
    );
  } finally {
    server.close();
  }
} finally {
  anvilProc.kill("SIGTERM");
}
