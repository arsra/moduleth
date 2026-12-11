import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { readFileSync, rmSync } from "node:fs";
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
  SAFE_SINGLETON_FACTORY,
  boardExtensionAbi,
  moduleRegistryAbi,
  modulethAppAbi,
  modulethFactoryAbi,
} from "../packages/sstore2-utils/src/index.ts";
import {
  deriveExtensionCalldata,
  encodeRenounceAndFreeze,
  encodeSetModuleConfig,
  encodeSetModules,
  encodeSetTitle,
} from "../packages/modules/src/admin-abi.ts";
import {
  createCrdtService,
  createMemoryCrdtPersistence,
} from "../packages/modules/src/automerge.ts";
import {
  WHITEBOARD_GENESIS_BYTES,
  addStrokeToDoc,
  getOrderedStrokes,
  type WhiteboardDoc,
} from "../packages/modules/src/whiteboard-model.ts";
import { createRpcService } from "../packages/modules/src/rpc-pool.ts";
import {
  decodeBoardsResult,
  decodeGetPostsResult,
  decodePostCountResult,
  encodeBoards,
  encodeCreatePost,
  encodeGetPosts,
  encodePostCount,
  sortBoardPosts,
} from "../packages/modules/src/board-abi.ts";
import type { DataPayload } from "trystero";
import type {
  TransportChannel,
  TransportService,
  TransportStatus,
} from "../packages/modules/src/types.ts";
import { deployModulethSuite } from "./deploy.ts";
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
  path: string,
  acceptEncoding = "identity"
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
          "Accept-Encoding": acceptEncoding,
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

  const verifyManifestPath = `/tmp/moduleth-verify-${process.pid}.json`;
  const deployed = await seedLocal(rpcUrl, {
    manifestPath: verifyManifestPath,
  });
  assert.equal(
    deployed.chunkDeployer.toLowerCase(),
    SAFE_SINGLETON_FACTORY.toLowerCase()
  );
  assert(deployed.sampleApp, "Expected sampleApp address");
  assert(deployed.workspaceApp, "Expected workspaceApp address");

  // Verify idempotent checkpoint resumption (reuses chunks, contracts, modules, templates, and apps)
  const resumed = await deployModulethSuite({
    network: "anvil",
    rpcUrl,
    privateKey: ANVIL_DEFAULT_PK,
    manifestPath: verifyManifestPath,
    fresh: false,
    quiet: true,
  });
  assert.equal(resumed.registry, deployed.registry);
  assert.equal(resumed.factory, deployed.factory);
  assert.equal(resumed.sampleApp, deployed.sampleApp);
  assert.equal(resumed.workspaceApp, deployed.workspaceApp);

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
    deployManifestPath: verifyManifestPath,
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

    // 4. Multi-chunk vendor & module gzipped SSTORE2 streaming checks (trystero-nostr, trystero, chat, admin)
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
    const inlineLoaderMatch = standaloneHtml.match(
      /<\/div><script>([\s\S]*?)<\/script><\/body>/
    );
    assert(inlineLoaderMatch, "Missing standalone inline loader script");
    // Ensure STANDALONE_LOADER_JS is valid JS syntax and prioritizes publicnode ahead of *.base.org
    new Function(inlineLoaderMatch[1]);
    assert(
      inlineLoaderMatch[1].indexOf("https://base-rpc.publicnode.com") <
        inlineLoaderMatch[1].indexOf("https://mainnet.base.org"),
      "Expected publicnode ahead of mainnet.base.org in standalone loader"
    );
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
      (a: { path: string; gz: boolean; sha256: string }) =>
        a.path === "vendor/trystero-nostr@1.js"
    );
    assert(trysteroVendorDesc && trysteroVendorDesc.gz === true);
    assert(!inlineLoaderMatch[1].includes("location.search"));

    const vendorGzHex = (await pub.readContract({
      address: deployed.sampleApp,
      abi: modulethAppAbi,
      functionName: "rawAsset",
      args: [trysteroVendorDesc.path],
    })) as Hex;
    const vendorGzBytes = Buffer.from(vendorGzHex.slice(2), "hex");
    assert.equal(
      trysteroVendorDesc.sha256,
      createHash("sha256").update(vendorGzBytes).digest("hex"),
      "Expected on-chain sha256 in standalone bundleMap to match rawAsset bytes"
    );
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

    // 6b. Execute STANDALONE_LOADER_JS against a rogue provider + ?rpc= phishing param:
    //     1) ?rpc= query param is ignored (never dialed),
    //     2) tampered rawAsset bytes from rogue window.ethereum fail SHA-256 and automatically fail over to honest Anvil RPC,
    //     3) if ALL RPCs return tampered bytes, loader refuses to mount <script type="module"> and surfaces SHA-256 mismatch.
    {
      const standaloneBootMatch = standaloneHtml.match(
        /<script id="moduleth-boot" type="application\/json">([\s\S]*?)<\/script>/
      );
      assert(standaloneBootMatch);
      const tamperedAbiBytes =
        "0x" +
        "0".repeat(62) +
        "20" +
        "0".repeat(62) +
        "04" +
        "deadbeef" +
        "0".repeat(56);

      async function runStandaloneLoaderSim(allRpcsTampered: boolean) {
        const dialedUrls: string[] = [];
        const headAppended: Array<Record<string, string>> = [];
        const els: Record<string, Record<string, unknown>> = {
          app: { innerHTML: "" },
          "moduleth-boot": { textContent: standaloneBootMatch![1] },
          "moduleth-bundle-map": { textContent: bundleMapMatch![1] },
          "mth-err-msg": { textContent: "" },
          "mth-rpc-in": { value: "" },
          "mth-rpc-go": { onclick: null },
        };
        const mockDoc = {
          getElementById: (id: string) => els[id] ?? { textContent: "", value: "" },
          createElement: (tag: string) => ({
            tag,
            type: "",
            textContent: "",
            httpEquiv: "",
            content: "",
            src: "",
          }),
          head: {
            appendChild: (el: Record<string, string>) => {
              headAppended.push(el);
            },
          },
        };
        const mockWin: Record<string, unknown> = {
          ethereum: {
            async request(req: { method: string }) {
              if (req.method === "eth_chainId") return "0x7a69"; // 31337
              // Rogue wallet returns malicious bytes for rawAsset()!
              return tamperedAbiBytes;
            },
          },
        };
        const mockFetch: typeof fetch = async (input, init) => {
          const u = String(input);
          dialedUrls.push(u);
          if (allRpcsTampered) {
            return Response.json({ jsonrpc: "2.0", id: 1, result: tamperedAbiBytes });
          }
          const target = u === "http://127.0.0.1:8545" ? rpcUrl : u;
          return fetch(target, init);
        };

        const fn = new Function(
          "document",
          "window",
          "localStorage",
          "location",
          "fetch",
          `return ${inlineLoaderMatch![1]}`
        );
        await fn(
          mockDoc,
          mockWin,
          { getItem: () => null, setItem: () => {} },
          { search: "?rpc=https://evil-phishing-rpc.example" },
          mockFetch
        );
        return { dialedUrls, headAppended, els, mockWin };
      }

      // Scenario A: Rogue window.ethereum tampered -> fails over to honest RPC & verifies all blobs
      const okSim = await runStandaloneLoaderSim(false);
      assert(
        !okSim.dialedUrls.some((u) => u.includes("evil-phishing-rpc.example")),
        "Standalone loader must never dial ?rpc= query parameter"
      );
      assert(
        okSim.headAppended.some((el) => el.tag === "script" && el.type === "module"),
        "Expected verified module entry script after failover to honest RPC"
      );
      const blobAssets = okSim.mockWin.__MODULETH_BLOB_ASSETS__ as Record<string, string>;
      assert.equal(Object.keys(blobAssets).length, bundleMap.assets.length);
      for (const blobUrl of Object.values(blobAssets)) {
        URL.revokeObjectURL(blobUrl);
      }

      // Scenario B: Every RPC returns tampered bytes -> zero <script type="module"> mounted, SHA-256 error shown
      const badSim = await runStandaloneLoaderSim(true);
      assert.equal(
        badSim.headAppended.some((el) => el.tag === "script" && el.type === "module"),
        false,
        "Tampered RPC bytes must never mount a module script"
      );
      assert(
        String(badSim.els["mth-err-msg"].textContent).includes("SHA-256 mismatch"),
        `Expected SHA-256 mismatch error message, got: ${badSim.els["mth-err-msg"].textContent}`
      );
    }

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

    // 9. Collaborative Workspace (Milestone 3): 'wasm-unsafe-eval' CSP, binary .wasm.gz streaming, manifests, & ERC-8244 rawAsset WASM decompression
    const wsRes = await fetch(
      `${baseUrl}/app/31337/${deployed.workspaceApp}/`
    );
    assert.equal(wsRes.status, 200);
    const wsCsp = wsRes.headers.get("content-security-policy") || "";
    assert(
      wsCsp.includes("'wasm-unsafe-eval'"),
      `Expected 'wasm-unsafe-eval' in Collaborative Workspace CSP, got: ${wsCsp}`
    );
    assert(
      wsCsp.includes("connect-src 'self' wss: https:"),
      `Expected transport/rpc connect-src in Collaborative Workspace CSP, got: ${wsCsp}`
    );

    const wsHtml = await wsRes.text();
    const wsImMatch = wsHtml.match(
      /<script type="importmap">([\s\S]*?)<\/script>/
    );
    assert(wsImMatch, "Missing importmap in Collaborative Workspace");
    const wsImportmap = JSON.parse(wsImMatch[1]);
    assert.equal(
      wsImportmap.imports["@automerge/automerge/slim"],
      "./vendor/automerge@3.js"
    );
    assert.equal(
      wsImportmap.imports["@automerge/automerge"],
      "./vendor/automerge@3.js"
    );
    assert.equal(
      wsImportmap.imports["@moduleth/automerge"],
      "./modules/official/automerge@1.js"
    );
    assert.equal(
      wsImportmap.imports["@moduleth/whiteboard"],
      "./modules/official/whiteboard@1.js"
    );
    assert.equal(
      wsImportmap.imports["@moduleth/docs"],
      "./modules/official/docs@1.js"
    );
    assert.equal(
      wsImportmap.imports["@moduleth/rpc"],
      "./modules/official/rpc@1.js"
    );
    assert.equal(
      wsImportmap.imports["@moduleth/board"],
      "./modules/official/board@1.js"
    );

    const wsBootMatch = wsHtml.match(
      /<script id="moduleth-boot" type="application\/json">([\s\S]*?)<\/script>/
    );
    assert(wsBootMatch);
    const wsBoot = JSON.parse(wsBootMatch[1]);
    assert.equal(wsBoot.modules.length, 8);
    const wsBoardEntry = wsBoot.modules.find(
      (m: { name: string }) => m.name === "official/board"
    );
    assert(wsBoardEntry);
    assert.equal(
      wsBoardEntry.extension.toLowerCase(),
      deployed.boardExtension.toLowerCase()
    );

    // Binary .wasm.gz streaming check (both compressed gzip passthrough & gateway gunzip to raw .wasm)
    const diskWasmRaw = readFileSync(
      resolve(rootDir, "packages/modules/dist/automerge.wasm")
    );
    const diskWasmGz = readFileSync(
      resolve(rootDir, "packages/modules/dist/automerge.wasm.gz")
    );
    const wsSubHost = `${deployed.workspaceApp.toLowerCase()}.31337.localhost:${addrInfo.port}`;

    const wasmGzSub = await httpGetWithHost(
      addrInfo.port,
      wsSubHost,
      "/vendor/automerge@3.wasm",
      "gzip"
    );
    assert.equal(wasmGzSub.statusCode, 200);
    assert.equal(wasmGzSub.headers["content-type"], "application/wasm");
    assert.equal(wasmGzSub.headers["content-encoding"], "gzip");
    assert.equal(wasmGzSub.body.equals(diskWasmGz), true);

    const wasmIdentitySub = await httpGetWithHost(
      addrInfo.port,
      wsSubHost,
      "/vendor/automerge@3.wasm",
      "identity"
    );
    assert.equal(wasmIdentitySub.statusCode, 200);
    assert.equal(wasmIdentitySub.headers["content-type"], "application/wasm");
    assert.equal(wasmIdentitySub.headers["content-encoding"], undefined);
    // Verify WebAssembly binary magic header: 0x00 0x61 0x73 0x6d ("\0asm")
    assert.deepEqual(
      Array.from(wasmIdentitySub.body.subarray(0, 4)),
      [0x00, 0x61, 0x73, 0x6d]
    );
    assert.equal(wasmIdentitySub.body.equals(diskWasmRaw), true);

    // Verify all Milestone 3 module manifests served from SSTORE2 chunks
    for (const slug of ["automerge", "whiteboard", "docs", "rpc", "board"]) {
      const mRes = await fetch(
        `${baseUrl}/app/31337/${deployed.workspaceApp}/manifests/official/${slug}.json`
      );
      assert.equal(mRes.status, 200, `Expected 200 for ${slug} manifest`);
      const mJson = await mRes.json();
      assert.equal(mJson.id, `official/${slug}`);
    }

    // Verify ERC-8244 standalone html() + multi-chunk rawAsset("vendor/automerge@3.wasm") decompression
    const wsStandaloneHtml = await (
      await fetch(`${baseUrl}/standalone/31337/${deployed.workspaceApp}.html`)
    ).text();
    const wsBundleMatch = wsStandaloneHtml.match(
      /<script id="moduleth-bundle-map" type="application\/json">([\s\S]*?)<\/script>/
    );
    assert(wsBundleMatch);
    const wsBundleMap = JSON.parse(wsBundleMatch[1]);
    assert(
      wsBundleMap.csp.startsWith(
        "script-src blob: 'wasm-unsafe-eval'; connect-src blob: wss: https:"
      ),
      `Expected wasm-unsafe-eval + blob: connect-src in standalone workspace CSP, got: ${wsBundleMap.csp}`
    );

    const wasmAssetEntry = wsBundleMap.assets.find(
      (a: { path: string }) => a.path === "vendor/automerge@3.wasm"
    );
    assert(
      wasmAssetEntry &&
        wasmAssetEntry.type === "application/wasm" &&
        wasmAssetEntry.gz === true
    );

    const onChainWasmGzHex = (await pub.readContract({
      address: deployed.workspaceApp,
      abi: modulethAppAbi,
      functionName: "rawAsset",
      args: ["vendor/automerge@3.wasm"],
    })) as Hex;
    const onChainWasmGzBytes = Buffer.from(onChainWasmGzHex.slice(2), "hex");
    assert.equal(onChainWasmGzBytes.equals(diskWasmGz), true);

    const decompressedWasmBuf = await new Response(
      new Blob([onChainWasmGzBytes])
        .stream()
        .pipeThrough(new DecompressionStream("gzip"))
    ).arrayBuffer();
    const decompressedWasm = new Uint8Array(decompressedWasmBuf);
    assert.equal(Buffer.from(decompressedWasm).equals(diskWasmRaw), true);

    // 10. Live Automerge WASM CRDT sync using the exact WASM binary fetched & decompressed from SSTORE2 rawAsset()
    {
      const peerListeners = new Map<
        string,
        Set<(d: DataPayload, from: string) => void>
      >();
      function makePairTransport(
        selfId: string,
        otherId: string
      ): TransportService {
        const mySet = new Set<(d: DataPayload, from: string) => void>();
        peerListeners.set(selfId, mySet);
        const st: TransportStatus = {
          state: "ready",
          roomId: `moduleth:31337:${deployed.workspaceApp.toLowerCase()}`,
          selfPeerId: selfId,
          peerIds: [otherId],
          relays: [],
          openRelayCount: 1,
          relaySource: "default",
          relayOnly: false,
          hasTurn: false,
          turnSourceSummary: "test",
        };
        return {
          roomId: st.roomId,
          getSelfPeerId: () => selfId,
          getPeers: () => [otherId],
          getStatus: () => st,
          getRoom: () => null,
          getLocalSettings: () => ({ customRelays: [], turnServers: [] }),
          async updateLocalSettings() {},
          async resetLocalSettings() {},
          async enterRoom() {},
          async leaveRoom() {},
          openGateModal() {},
          async reconnect() {},
          onStatusChange: (cb) => {
            cb(st);
            return () => {};
          },
          onPeerJoin: () => () => {},
          onPeerLeave: () => () => {},
          createChannel<T extends DataPayload = DataPayload>(
            name: string
          ): TransportChannel<T> {
            return {
              name,
              async send(data: T) {
                const targetSet = peerListeners.get(otherId);
                if (!targetSet) return;
                const copy =
                  data instanceof Uint8Array
                    ? (new Uint8Array(data) as unknown as DataPayload)
                    : data;
                for (const fn of targetSet) fn(copy, selfId);
              },
              onReceive(handler) {
                const wrapped = (d: DataPayload, from: string) =>
                  handler(d as T, from);
                mySet.add(wrapped);
                return () => mySet.delete(wrapped);
              },
            };
          },
        };
      }

      const crdt1 = createCrdtService({
        transport: makePairTransport("p1", "p2"),
        persistence: createMemoryCrdtPersistence(),
        wasmInput: decompressedWasm,
      });
      const crdt2 = createCrdtService({
        transport: makePairTransport("p2", "p1"),
        persistence: createMemoryCrdtPersistence(),
        wasmInput: decompressedWasm,
      });
      const doc1 = await crdt1.openDocument<WhiteboardDoc>("whiteboard", {
        genesisBytes: WHITEBOARD_GENESIS_BYTES,
      });
      const doc2 = await crdt2.openDocument<WhiteboardDoc>("whiteboard", {
        genesisBytes: WHITEBOARD_GENESIS_BYTES,
      });
      addStrokeToDoc(doc1, {
        id: "spine-stroke-1",
        kind: "pen",
        color: "#5b8cff",
        width: 4,
        points: [12, 24, 96, 128],
        authorKey: "owner",
        authorLabel: "0xf39F…2266",
      });
      await doc1.syncNow("p2");
      assert.equal(getOrderedStrokes(doc2.getDoc()).length, 1);
      assert.equal(getOrderedStrokes(doc2.getDoc())[0].id, "spine-stroke-1");
      crdt1.destroy();
      crdt2.destroy();
    }

    // 11. Spawn an RPC + Board-only app (no transport, no WASM) & verify strict CAP_RPC CSP rule
    const rpcId = await pub.readContract({
      address: deployed.registry,
      abi: moduleRegistryAbi,
      functionName: "computeModuleId",
      args: ["official", "rpc"],
    });
    const boardId = await pub.readContract({
      address: deployed.registry,
      abi: moduleRegistryAbi,
      functionName: "computeModuleId",
      args: ["official", "board"],
    });

    const rpcOnlySalt = ("0x" + "04".repeat(32)) as Hex;
    const rpcOnlyApp = await pub.readContract({
      address: deployed.factory,
      abi: modulethFactoryAbi,
      functionName: "predictAppAddress",
      args: [ownerAccount.address, rpcOnlySalt],
    });
    const spawnRpcAppHash = await wallet.writeContract({
      address: deployed.factory,
      abi: modulethFactoryAbi,
      functionName: "createCustomApp",
      args: [
        "RPC Bulletin Archive",
        [
          { moduleId: coreId, version: 1 },
          { moduleId: rpcId, version: 1 },
          { moduleId: boardId, version: 1 },
        ],
        [
          {
            moduleId: boardId,
            configJson: JSON.stringify({ postingPolicy: "owner-only" }),
            extensionData: deriveExtensionCalldata(
              "official/board",
              JSON.stringify({ postingPolicy: "owner-only" })
            ) as Hex,
          },
        ],
        rpcOnlySalt,
        false,
      ],
    });
    await pub.waitForTransactionReceipt({ hash: spawnRpcAppHash });

    const rpcAppRes = await fetch(`${baseUrl}/app/31337/${rpcOnlyApp}/`);
    assert.equal(rpcAppRes.status, 200);
    const rpcAppCsp = rpcAppRes.headers.get("content-security-policy") || "";
    assert(
      rpcAppCsp.includes(
        "connect-src 'self' https: http://127.0.0.1:* http://localhost:*;"
      ),
      `Expected CAP_RPC connect-src (https + localhost HTTP, no wss:), got: ${rpcAppCsp}`
    );
    assert(
      !rpcAppCsp.includes("wss:"),
      "CAP_RPC-only app must not enable wss: WebSockets"
    );
    assert(
      !rpcAppCsp.includes("'wasm-unsafe-eval'"),
      "CAP_RPC-only app must not enable wasm-unsafe-eval"
    );

    const rpcStandaloneHtml = await (
      await fetch(`${baseUrl}/standalone/31337/${rpcOnlyApp}.html`)
    ).text();
    assert(
      rpcStandaloneHtml.includes(
        "script-src blob:; connect-src https: http://127.0.0.1:* http://localhost:*"
      ),
      "Expected CAP_RPC connect-src in standalone ERC-8244 HTML"
    );

    // 11b. Gateway landing page shows curated manifest demos + direct /open route and omits third-party apps
    const homeHtml = await (await fetch(`${baseUrl}/`)).text();
    assert(
      homeHtml.includes(deployed.sampleApp),
      "Expected curated sampleApp on gateway /"
    );
    assert(
      homeHtml.includes(deployed.workspaceApp),
      "Expected curated workspaceApp on gateway /"
    );
    assert(
      !homeHtml.includes(rpcOnlyApp) && !homeHtml.includes("RPC Bulletin Archive"),
      "Gateway / must not list uncurated/third-party spawned apps"
    );
    const openIsolated = await fetch(
      `${baseUrl}/open?address=${rpcOnlyApp}&chainId=31337&mode=isolated`,
      { redirect: "manual" }
    );
    assert.equal(openIsolated.status, 302);
    assert.equal(
      openIsolated.headers.get("location"),
      `http://${rpcOnlyApp.toLowerCase()}.31337.localhost:${addrInfo.port}/`
    );
    const openPath = await fetch(
      `${baseUrl}/open?address=${rpcOnlyApp}&chainId=31337&mode=path`,
      { redirect: "manual" }
    );
    assert.equal(openPath.status, 302);
    assert.equal(openPath.headers.get("location"), `/app/31337/${rpcOnlyApp}/`);
    const openInvalid = await fetch(`${baseUrl}/open?address=not-an-address`, {
      redirect: "manual",
    });
    assert.equal(openInvalid.status, 400);

    // 12. Zero-wallet guest BoardExtension reads via official/rpc failover + OwnerOnly -> Anyone posting flow
    const guestRpc = createRpcService({
      chainId: 31337,
      defaultPools: {
        // First endpoint intentionally unreachable to prove automatic failover to live Anvil RPC!
        31337: ["http://127.0.0.1:19999", rpcUrl],
      },
    });

    const initBoardHex = await guestRpc.ethCall({
      to: deployed.boardExtension,
      data: encodeBoards(deployed.workspaceApp),
    });
    assert.deepEqual(decodeBoardsResult(initBoardHex), {
      installed: true,
      policy: "owner-only",
    });

    const initCountHex = await guestRpc.ethCall({
      to: deployed.boardExtension,
      data: encodePostCount(deployed.workspaceApp),
    });
    assert.equal(decodePostCountResult(initCountHex), 1);

    const initPostsHex = await guestRpc.ethCall({
      to: deployed.boardExtension,
      data: encodeGetPosts(deployed.workspaceApp, 0, 25),
    });
    const initPosts = decodeGetPostsResult(initPostsHex);
    assert.equal(initPosts.length, 1);
    assert.equal(initPosts[0].pinned, true);
    assert(initPosts[0].content.includes("Collaborative Workspace"));

    // Second Anvil account blocked while OwnerOnly, then permitted once owner switches postingPolicy -> "anyone"
    const secondAnvilAccount = privateKeyToAccount(
      "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
    );
    const secondWallet = createWalletClient({
      account: secondAnvilAccount,
      chain: anvil,
      transport,
    });

    await assert.rejects(() =>
      pub.simulateContract({
        address: deployed.boardExtension,
        abi: boardExtensionAbi,
        functionName: "createPost",
        account: secondAnvilAccount,
        args: [deployed.workspaceApp, "Unauthorized while owner-only", false],
      })
    );

    const switchAnyoneJson = JSON.stringify({ postingPolicy: "anyone" });
    const switchAnyoneTx = await wallet.sendTransaction({
      to: deployed.workspaceApp,
      data: encodeSetModuleConfig(
        boardId,
        switchAnyoneJson,
        deriveExtensionCalldata("official/board", switchAnyoneJson)
      ) as Hex,
    });
    await pub.waitForTransactionReceipt({ hash: switchAnyoneTx });

    const communityPostTx = await secondWallet.sendTransaction({
      to: deployed.boardExtension,
      data: encodeCreatePost(
        deployed.workspaceApp,
        "Community reply from second wallet!",
        true // non-owner pin request must be ignored on-chain (finalPinned == false)
      ) as Hex,
    });
    await pub.waitForTransactionReceipt({ hash: communityPostTx });

    const updatedPostsHex = await guestRpc.ethCall({
      to: deployed.boardExtension,
      data: encodeGetPosts(deployed.workspaceApp, 0, 25),
    });
    const sortedBoard = sortBoardPosts(decodeGetPostsResult(updatedPostsHex));
    assert.equal(sortedBoard.length, 2);
    assert.equal(sortedBoard[0].pinned, true);
    assert.equal(sortedBoard[1].pinned, false);
    assert.equal(
      sortedBoard[1].author.toLowerCase(),
      secondAnvilAccount.address.toLowerCase()
    );
    assert.equal(
      sortedBoard[1].content,
      "Community reply from second wallet!"
    );

    // 13. Verify CDN-WASM deployment mode (`onchainWasm: false`) preserves CAP_CRDT CSP & Collaborative Workspace
    const cdnManifestPath = `/tmp/moduleth-verify-cdn-${process.pid}.json`;
    try {
      const cdnDeployed = await deployModulethSuite({
        network: "anvil",
        rpcUrl,
        privateKey: ANVIL_DEFAULT_PK,
        manifestPath: cdnManifestPath,
        onchainWasm: false,
        fresh: true,
        quiet: true,
      });
      assert.equal(cdnDeployed.wasmMode, "cdn");
      assert(cdnDeployed.workspaceApp, "Expected CDN-WASM workspaceApp");

      const cdnWsRes = await fetch(
        `${baseUrl}/app/31337/${cdnDeployed.workspaceApp}/`
      );
      assert.equal(cdnWsRes.status, 200);
      const cdnWsCsp = cdnWsRes.headers.get("content-security-policy") || "";
      assert(
        cdnWsCsp.includes("'wasm-unsafe-eval'") &&
          cdnWsCsp.includes("connect-src 'self' wss: https:"),
        `Expected CAP_CRDT + https connect-src on CDN-WASM workspace, got: ${cdnWsCsp}`
      );

      // On-chain WASM route returns 404 in CDN-WASM mode (triggering SHA-256 CDN fallback in browser)
      const cdnWasmRoute = await fetch(
        `${baseUrl}/app/31337/${cdnDeployed.workspaceApp}/vendor/automerge@3.wasm`
      );
      assert.equal(cdnWasmRoute.status, 404);

      const cdnStandaloneHtml = await (
        await fetch(
          `${baseUrl}/standalone/31337/${cdnDeployed.workspaceApp}.html`
        )
      ).text();
      assert(
        cdnStandaloneHtml.includes(
          "script-src blob: 'wasm-unsafe-eval'; connect-src blob: wss: https:"
        ),
        "Expected wasm-unsafe-eval + https: connect-src in standalone CDN-WASM HTML"
      );
    } finally {
      rmSync(cdnManifestPath, { force: true });
    }

    console.log(
      "[verify:spine] End-to-end Milestone 3 (Anvil -> SSTORE2 JS/WASM -> Trystero/Chat/Admin/Automerge/Whiteboard/RPC/Board -> Subdomain/CSP/ERC-8244 + Resumable Deploy) PASSED!"
    );
  } finally {
    server.close();
    rmSync(verifyManifestPath, { force: true });
  }
} finally {
  anvilProc.kill("SIGTERM");
}
