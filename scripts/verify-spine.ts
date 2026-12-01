import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Hex,
  createPublicClient,
  createWalletClient,
  http,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { anvil } from "viem/chains";
import {
  CANONICAL_FILESTORE_ADDRESS,
  moduleRegistryAbi,
  modulethAppAbi,
  modulethFactoryAbi,
} from "../packages/ethfs-utils/src/index.ts";
import {
  encodeRenounceAndFreeze,
  encodeSetModuleConfig,
  encodeSetModules,
  encodeSetTitle,
} from "../packages/modules/src/admin-abi.ts";
import { seedLocal } from "./seed-local.ts";
import {
  createGatewayServer,
  parseSubdomainTarget,
} from "../packages/web-host/src/server.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

const ANVIL_DEFAULT_PK =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

function httpGetWithHost(
  port: number,
  hostHeader: string,
  path: string
): Promise<{
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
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
        res.on("data", (c) =>
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
        );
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
  const transport = http(rpcUrl);
  const pub = createPublicClient({ chain: anvil, transport });
  const ownerAccount = privateKeyToAccount(ANVIL_DEFAULT_PK);
  const wallet = createWalletClient({
    account: ownerAccount,
    chain: anvil,
    transport,
  });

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

    // 2. Standard P2P Space root HTML + importmap + boot JSON + CAP_TRANSPORT CSP sha256 verification
    const htmlRes = await fetch(`${baseUrl}/app/31337/${deployed.sampleApp}/`);
    assert.equal(htmlRes.status, 200);
    const cspHeader = htmlRes.headers.get("content-security-policy") || "";
    assert(
      cspHeader.includes("frame-ancestors 'none'"),
      "Missing frame-ancestors CSP"
    );
    assert(
      cspHeader.includes("connect-src 'self' wss: https:"),
      `Expected CAP_TRANSPORT connect-src in CSP, got: ${cspHeader}`
    );
    assert(
      !cspHeader.includes("'wasm-unsafe-eval'"),
      "Unexpected wasm-unsafe-eval without WASM capability"
    );

    const html = await htmlRes.text();
    const importmapMatch = html.match(
      /<script type="importmap">([\s\S]*?)<\/script>/
    );
    assert(importmapMatch, "Missing importmap script");
    const importmapRaw = importmapMatch[1];
    const importmapSha = createHash("sha256")
      .update(importmapRaw, "utf8")
      .digest("base64");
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
    assert.equal(
      importmap.imports["trystero/nostr"],
      "./vendor/trystero-nostr@1.js"
    );
    assert.equal(
      importmap.imports["@moduleth/trystero"],
      "./modules/official/trystero@1.js"
    );
    assert.equal(
      importmap.imports["@moduleth/chat"],
      "./modules/official/chat@1.js"
    );
    assert.equal(
      importmap.imports["@moduleth/admin"],
      "./modules/official/admin@1.js"
    );

    const bootMatch = html.match(
      /<script id="moduleth-boot" type="application\/json">([\s\S]*?)<\/script>/
    );
    assert(bootMatch, "Missing moduleth-boot JSON");
    const boot = JSON.parse(bootMatch[1]);
    assert.equal(boot.chainId, 31337);
    assert.equal(boot.appTitle, "Moduleth Standard P2P Space");
    assert.equal(boot.frozen, false);
    assert.equal(boot.adminEntry, "@moduleth/admin");
    assert.equal(boot.modules.length, 3);

    // 3. Subdomain Origin Isolation check (`<0xAddr>.31337.localhost:<port>`)
    const subHost = `${deployed.sampleApp.toLowerCase()}.31337.localhost:${addrInfo.port}`;
    const subRoot = await httpGetWithHost(addrInfo.port, subHost, "/");
    assert.equal(subRoot.statusCode, 200);
    assert.equal(subRoot.body.toString("utf8"), html);

    const rawCoreDisk = readFileSync(
      resolve(rootDir, "packages/core/dist/core.js")
    );
    const subCore = await httpGetWithHost(
      addrInfo.port,
      subHost,
      "/modules/official/core@1.js"
    );
    assert.equal(subCore.statusCode, 200);
    assert.equal(subCore.body.toString("utf8"), rawCoreDisk.toString("utf8"));

    // 4. Multi-chunk vendor & module gzipped EthFS streaming checks (trystero-nostr, trystero, chat, admin)
    const assetsToVerify = [
      {
        route: "vendor/trystero-nostr@1.js",
        disk: "packages/modules/dist/trystero-nostr.js",
      },
      {
        route: "modules/official/trystero@1.js",
        disk: "packages/modules/dist/trystero.js",
      },
      {
        route: "modules/official/chat@1.js",
        disk: "packages/modules/dist/chat.js",
      },
      {
        route: "modules/official/admin@1.js",
        disk: "packages/modules/dist/admin.js",
      },
    ];
    for (const item of assetsToVerify) {
      const diskText = readFileSync(resolve(rootDir, item.disk), "utf8");
      const res = await fetch(
        `${baseUrl}/app/31337/${deployed.sampleApp}/${item.route}`,
        { headers: { "Accept-Encoding": "gzip" } }
      );
      assert.equal(res.status, 200, `Expected 200 for ${item.route}`);
      assert.equal(await res.text(), diskText, `Mismatch on ${item.route}`);
    }

    // 5. On-chain Manifest JSON serving check (`/manifests/official/chat.json` & `/manifests/official/trystero.json`)
    const chatManifestRes = await fetch(
      `${baseUrl}/app/31337/${deployed.sampleApp}/manifests/official/chat.json`
    );
    assert.equal(chatManifestRes.status, 200);
    const chatManifest = await chatManifestRes.json();
    assert.deepEqual(
      chatManifest.configSchema.properties.historyMode.enum,
      ["p2p-sync", "ephemeral"]
    );

    const trysteroManifestRes = await fetch(
      `${baseUrl}/app/31337/${deployed.sampleApp}/manifests/official/trystero.json`
    );
    assert.equal(trysteroManifestRes.status, 200);
    const trysteroManifest = await trysteroManifestRes.json();
    assert.equal(trysteroManifest.id, "official/trystero");

    // 6. ERC-8244 Standalone `html()` + multi-chunk `rawAsset()` + Web DecompressionStream('gzip') check
    const standaloneRes = await fetch(
      `${baseUrl}/standalone/31337/${deployed.sampleApp}.html?download=1`
    );
    assert.equal(standaloneRes.status, 200);
    assert(
      (standaloneRes.headers.get("content-disposition") || "").includes(
        "attachment;"
      ),
      "Expected attachment Content-Disposition on standalone download"
    );
    const standaloneHtml = await standaloneRes.text();
    const bundleMapMatch = standaloneHtml.match(
      /<script id="moduleth-bundle-map" type="application\/json">([\s\S]*?)<\/script>/
    );
    assert(bundleMapMatch, "Missing moduleth-bundle-map in ERC-8244 html()");
    const bundleMap = JSON.parse(bundleMapMatch[1]);
    assert.equal(bundleMap.entry, "@moduleth/core");
    assert(
      bundleMap.csp.startsWith("script-src blob:; connect-src wss: https:"),
      `Unexpected standalone CSP: ${bundleMap.csp}`
    );

    const trysteroVendorDesc = bundleMap.assets.find(
      (a: { path: string }) => a.path === "vendor/trystero-nostr@1.js"
    );
    assert(trysteroVendorDesc && trysteroVendorDesc.gz === true);

    const vendorGzHex = (await pub.readContract({
      address: deployed.sampleApp,
      abi: modulethAppAbi,
      functionName: "rawAsset",
      args: [trysteroVendorDesc.path],
    })) as Hex;
    const vendorGzBytes = Buffer.from(vendorGzHex.slice(2), "hex");
    const inflatedVendor = await new Response(
      new Blob([vendorGzBytes])
        .stream()
        .pipeThrough(new DecompressionStream("gzip"))
    ).arrayBuffer();
    assert.equal(
      Buffer.from(inflatedVendor).toString("utf8"),
      readFileSync(
        resolve(rootDir, "packages/modules/dist/trystero-nostr.js"),
        "utf8"
      )
    );

    // 7. Spawn Template #1 (Born-Frozen Spine Starter) & verify strict connect-src 'self' / 'none' CSP
    const spineSalt = ("0x" + "02".repeat(32)) as Hex;
    const spineApp = await pub.readContract({
      address: deployed.factory,
      abi: modulethFactoryAbi,
      functionName: "predictAppAddress",
      args: [ownerAccount.address, spineSalt],
    });
    const spawnSpineHash = await wallet.writeContract({
      address: deployed.factory,
      abi: modulethFactoryAbi,
      functionName: "createApp",
      args: [1n, "Born-Frozen Inspector", [], [], spineSalt, true],
    });
    await pub.waitForTransactionReceipt({ hash: spawnSpineHash });

    const spineRes = await fetch(`${baseUrl}/app/31337/${spineApp}/`);
    assert.equal(spineRes.status, 200);
    const spineCsp = spineRes.headers.get("content-security-policy") || "";
    assert(
      spineCsp.includes("connect-src 'self';"),
      `Expected strict connect-src 'self' on non-transport app, got: ${spineCsp}`
    );
    const spineStandalone = await (
      await fetch(`${baseUrl}/standalone/31337/${spineApp}.html`)
    ).text();
    assert(
      spineStandalone.includes("script-src blob:; connect-src 'none'"),
      "Expected connect-src 'none' on standalone non-transport app"
    );

    // 8. Exercise official/admin owner transactions on sampleApp (setTitle, setModuleConfig, setModules, renounceAndFreeze)
    const coreId = await pub.readContract({
      address: deployed.registry,
      abi: moduleRegistryAbi,
      functionName: "computeModuleId",
      args: ["official", "core"],
    });
    const trysteroId = await pub.readContract({
      address: deployed.registry,
      abi: moduleRegistryAbi,
      functionName: "computeModuleId",
      args: ["official", "trystero"],
    });
    const chatId = await pub.readContract({
      address: deployed.registry,
      abi: moduleRegistryAbi,
      functionName: "computeModuleId",
      args: ["official", "chat"],
    });
    const inspectorId = await pub.readContract({
      address: deployed.registry,
      abi: moduleRegistryAbi,
      functionName: "computeModuleId",
      args: ["official", "inspector"],
    });

    for (const calldata of [
      encodeSetTitle("Frozen Ephemeral Lounge") as Hex,
      encodeSetModuleConfig(
        chatId,
        JSON.stringify({ historyMode: "ephemeral" }),
        "0x"
      ) as Hex,
      encodeSetModules(
        [
          { moduleId: coreId, version: 1 },
          { moduleId: trysteroId, version: 1 },
          { moduleId: chatId, version: 1 },
          { moduleId: inspectorId, version: 1 },
        ],
        []
      ) as Hex,
      encodeRenounceAndFreeze() as Hex,
    ]) {
      const txHash = await wallet.sendTransaction({
        to: deployed.sampleApp,
        data: calldata,
      });
      const rec = await pub.waitForTransactionReceipt({ hash: txHash });
      assert.equal(rec.status, "success");
    }

    const postFreezeRes = await fetch(
      `${baseUrl}/app/31337/${deployed.sampleApp}/`
    );
    const postFreezeHtml = await postFreezeRes.text();
    const postBootMatch = postFreezeHtml.match(
      /<script id="moduleth-boot" type="application\/json">([\s\S]*?)<\/script>/
    );
    assert(postBootMatch);
    const postBoot = JSON.parse(postBootMatch[1]);
    assert.equal(postBoot.appTitle, "Frozen Ephemeral Lounge");
    assert.equal(postBoot.frozen, true);
    assert.equal(postBoot.owner, "0x0000000000000000000000000000000000000000");
    assert.equal(postBoot.adminEntry, undefined);
    assert.equal(postBoot.modules.length, 4);
    const chatBootEntry = postBoot.modules.find(
      (m: { name: string }) => m.name === "official/chat"
    );
    assert.deepEqual(JSON.parse(chatBootEntry.configJson), {
      historyMode: "ephemeral",
    });

    console.log(
      "[verify:spine] End-to-end Milestone 2 (Anvil -> EthFS -> Trystero/Chat/Admin -> Subdomain/CSP/ERC-8244/RenounceFreeze) PASSED!"
    );
  } finally {
    server.close();
  }
} finally {
  anvilProc.kill("SIGTERM");
}
