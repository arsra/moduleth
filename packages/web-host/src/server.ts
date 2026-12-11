import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { gunzipSync } from "node:zlib";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Address,
  type Hex,
  createPublicClient,
  fallback,
  http,
  isAddress,
} from "viem";
import {
  SAFE_SINGLETON_FACTORY,
  erc8244Abi,
  modulethAppAbi,
} from "@moduleth/sstore2-utils";

/**
 * Binary-safe ERC-5219 ABI: `body` is decoded as raw `bytes` (`Hex`) instead of UTF-8 `string`
 * so gzipped (.gz) and WebAssembly (.wasm) SSTORE2 payloads are never corrupted by UTF-8 replacement.
 */
const binaryErc5219Abi = [
  {
    type: "function",
    name: "request",
    stateMutability: "view",
    inputs: [
      { name: "resource", type: "string[]" },
      {
        name: "params",
        type: "tuple[]",
        components: [
          { name: "key", type: "string" },
          { name: "value", type: "string" },
        ],
      },
    ],
    outputs: [
      { name: "statusCode", type: "uint16" },
      { name: "body", type: "bytes" },
      {
        name: "headers",
        type: "tuple[]",
        components: [
          { name: "key", type: "string" },
          { name: "value", type: "string" },
        ],
      },
    ],
  },
] as const;

export interface GatewayOptions {
  port?: number;
  defaultChainId?: number;
  rpcOverrides?: Record<number, string>;
  deployManifestPath?: string;
}

interface CachedAsset {
  statusCode: number;
  body: Buffer;
  headers: ReadonlyArray<{ key: string; value: string }>;
}

export interface SubdomainTarget {
  prefix: "app" | "factory";
  chainId: number;
  targetAddress: Address;
}

/**
 * Parses wildcard subdomain origins for strict browser Same-Origin isolation:
 * - `<0xAddr>.<chainId>.<domain>`          -> app on `<chainId>`
 * - `<0xAddr>.factory.<chainId>.<domain>`  -> factory on `<chainId>`
 * - `<0xAddr>.<domain>`                    -> app on `defaultChainId`
 */
export function parseSubdomainTarget(
  hostHeader: string | undefined,
  defaultChainId: number
): SubdomainTarget | null {
  if (!hostHeader) return null;
  const hostname = hostHeader.split(":")[0].trim().toLowerCase();
  if (!hostname || hostname === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
    return null;
  }

  const labels = hostname.split(".");
  if (labels.length < 2) return null;

  const first = labels[0];
  if (!/^0x[a-f0-9]{40}$/.test(first) || !isAddress(first, { strict: false })) {
    return null;
  }

  if (labels.length >= 4 && labels[1] === "factory" && /^\d+$/.test(labels[2])) {
    return {
      prefix: "factory",
      chainId: Number(labels[2]),
      targetAddress: first as Address,
    };
  }

  if (labels.length >= 3 && /^\d+$/.test(labels[1])) {
    return {
      prefix: "app",
      chainId: Number(labels[1]),
      targetAddress: first as Address,
    };
  }

  return {
    prefix: "app",
    chainId: defaultChainId,
    targetAddress: first as Address,
  };
}

export function createGatewayServer(opts: GatewayOptions = {}) {
  const defaultRpcPools: Record<number, string[]> = {
    1: [
      process.env.ETH_RPC_URL || "",
      "https://ethereum-rpc.publicnode.com",
      "https://eth.drpc.org",
      "https://1rpc.io/eth",
    ],
    11155111: [
      process.env.SEPOLIA_RPC_URL || "",
      "https://ethereum-sepolia-rpc.publicnode.com",
      "https://sepolia.drpc.org",
    ],
    31337: [process.env.ANVIL_RPC_URL || "http://127.0.0.1:8545"],
    84532: [
      process.env.BASE_SEPOLIA_RPC_URL || "",
      "https://base-sepolia-rpc.publicnode.com",
      "https://base-sepolia.drpc.org",
      "https://sepolia.base.org",
    ],
    8453: [
      process.env.BASE_RPC_URL || "",
      "https://base-rpc.publicnode.com",
      "https://base.drpc.org",
      "https://1rpc.io/base",
      "https://mainnet.base.org",
    ],
  };

  function resolveChainRpcUrls(chainId: number): string[] {
    const override = opts.rpcOverrides?.[chainId];
    if (override) return [override];
    const rawList = defaultRpcPools[chainId] || [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const u of rawList) {
      const clean = u.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    return out;
  }

  const clients = new Map<number, ReturnType<typeof createPublicClient>>();
  const immutableCache = new Map<string, CachedAsset>();
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

  function resolveDeployManifestPath(rawPath: string | undefined): string {
    const candidate = rawPath?.trim() || ".local-deploy.json";
    if (isAbsolute(candidate)) return candidate;
    const fromCwd = resolve(process.cwd(), candidate);
    if (existsSync(fromCwd)) return fromCwd;
    const fromRepoRoot = resolve(repoRoot, candidate);
    if (existsSync(fromRepoRoot)) return fromRepoRoot;
    return fromCwd;
  }

  function readDeployManifest(): {
    chainId: number;
    registry: Address;
    factory: Address;
    boardExtension?: Address;
    sampleApp?: Address;
    workspaceApp?: Address;
  } | null {
    const deployFile = resolveDeployManifestPath(
      opts.deployManifestPath || process.env.DEPLOY_MANIFEST
    );
    if (!existsSync(deployFile)) return null;
    try {
      return JSON.parse(readFileSync(deployFile, "utf8"));
    } catch {
      return null;
    }
  }

  function resolveDefaultChainId(): number {
    if (opts.defaultChainId) return opts.defaultChainId;
    const manifest = readDeployManifest();
    return manifest?.chainId ?? 8453;
  }

  function getClient(chainId: number) {
    let client = clients.get(chainId);
    if (!client) {
      const urls = resolveChainRpcUrls(chainId);
      if (urls.length === 0) {
        throw new Error(`Unsupported chainId ${chainId} (no RPC configured)`);
      }
      const transport =
        urls.length === 1 ? http(urls[0]) : fallback(urls.map((u) => http(u)));
      client = createPublicClient({ transport });
      clients.set(chainId, client);
    }
    return client;
  }

  async function handleErc5219Route(
    req: IncomingMessage,
    res: ServerResponse,
    prefix: "app" | "factory",
    chainIdStr: string,
    targetAddress: string,
    restPath: string | undefined,
    searchParams: URLSearchParams
  ) {
    const chainId = Number(chainIdStr);
    if (!Number.isInteger(chainId) || !isAddress(targetAddress, { strict: false })) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid chainId or contract address");
      return;
    }

    // Ensure trailing slash on path-mounted root so relative importmap paths ("./modules/...") resolve inside this app
    if (restPath === undefined) {
      const qs = searchParams.toString();
      res.writeHead(302, {
        Location: `/${prefix}/${chainId}/${targetAddress}/${qs ? `?${qs}` : ""}`,
      });
      res.end();
      return;
    }

    const segments = restPath
      .split("/")
      .filter((s) => s.length > 0)
      .map((s) => decodeURIComponent(s));

    const cacheKey = `${chainId}:${targetAddress.toLowerCase()}:${segments.join("/")}`;
    let entry = immutableCache.get(cacheKey);

    if (!entry) {
      const client = getClient(chainId);
      const params = Array.from(searchParams.entries()).map(([key, value]) => ({
        key,
        value,
      }));

      const [statusCode, bodyHex, headers] = await client.readContract({
        address: targetAddress as Address,
        abi: binaryErc5219Abi,
        functionName: "request",
        args: [segments, params],
      });

      const rawBuf = Buffer.from((bodyHex as Hex).slice(2), "hex");
      entry = {
        statusCode: Number(statusCode),
        body: rawBuf,
        headers,
      };

      const isImmutable = headers.some(
        (h) =>
          h.key.toLowerCase() === "cache-control" &&
          h.value.toLowerCase().includes("immutable")
      );
      if (Number(statusCode) === 200 && isImmutable) {
        immutableCache.set(cacheKey, entry);
      }
    }

    const acceptsGzip = (req.headers["accept-encoding"] || "").includes("gzip");
    const isGzipped = entry.headers.some(
      (h) =>
        h.key.toLowerCase() === "content-encoding" &&
        h.value.toLowerCase() === "gzip"
    );

    const outHeaders: Record<string, string> = {};
    for (const h of entry.headers) {
      if (h.key.toLowerCase() === "content-encoding" && isGzipped && !acceptsGzip) {
        continue;
      }
      outHeaders[h.key] = h.value;
    }

    const payload =
      isGzipped && !acceptsGzip ? gunzipSync(entry.body) : entry.body;
    outHeaders["Content-Length"] = String(payload.length);

    res.writeHead(entry.statusCode, outHeaders);
    res.end(payload);
  }

  async function handleStandaloneExport(
    res: ServerResponse,
    chainIdStr: string,
    targetAddress: string,
    download: boolean
  ) {
    const chainId = Number(chainIdStr);
    if (!Number.isInteger(chainId) || !isAddress(targetAddress, { strict: false })) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid chainId or contract address");
      return;
    }

    const client = getClient(chainId);
    const htmlDoc = await client.readContract({
      address: targetAddress as Address,
      abi: erc8244Abi,
      functionName: "html",
    });

    const headers: Record<string, string> = {
      "Content-Type": "text/html; charset=utf-8",
    };
    if (download) {
      const short = `${targetAddress.slice(0, 8).toLowerCase()}-${chainId}`;
      headers["Content-Disposition"] = `attachment; filename="moduleth-${short}.html"`;
    }
    res.writeHead(200, headers);
    res.end(htmlDoc);
  }

  function buildIsolatedOriginUrl(
    req: IncomingMessage,
    chainId: number,
    appAddress: string
  ): string {
    const rawHost = req.headers.host || "localhost:3000";
    const [, portPart] = rawHost.split(":");
    const portSuffix = portPart ? `:${portPart}` : "";
    const hostOnly = rawHost.split(":")[0].toLowerCase();
    const isLocal = hostOnly === "127.0.0.1" || hostOnly === "localhost";
    const baseDomain = isLocal ? "localhost" : hostOnly;
    const protoHeader = String(req.headers["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim()
      .toLowerCase();
    const scheme = !isLocal && protoHeader === "https" ? "https" : "http";
    return `${scheme}://${appAddress.toLowerCase()}.${chainId}.${baseDomain}${portSuffix}/`;
  }

  async function renderHome(req: IncomingMessage, res: ServerResponse) {
    const deployInfo = readDeployManifest();
    const activeChainId = deployInfo?.chainId ?? resolveDefaultChainId();

    const curatedEntries: Array<{ address: Address; fallbackTitle: string }> = [];
    if (deployInfo?.sampleApp) {
      curatedEntries.push({
        address: deployInfo.sampleApp,
        fallbackTitle: "Standard Space",
      });
    }
    if (
      deployInfo?.workspaceApp &&
      deployInfo.workspaceApp.toLowerCase() !== deployInfo.sampleApp?.toLowerCase()
    ) {
      curatedEntries.push({
        address: deployInfo.workspaceApp,
        fallbackTitle: "Collaborative Workspace",
      });
    }

    let demosSectionHtml = "";
    if (!deployInfo) {
      demosSectionHtml = `<h2 style="font-size:1.05rem;margin:1.5rem 0 .75rem">Official Demos</h2>
      <p style="color:#8b95ab">No deployment manifest configured yet. Run <code>pnpm dev:spine</code> locally or set <code>DEPLOY_MANIFEST</code>.</p>`;
    } else if (curatedEntries.length > 0) {
      let client: ReturnType<typeof createPublicClient> | null = null;
      try {
        client = getClient(deployInfo.chainId);
      } catch {
        client = null;
      }

      const items = await Promise.all(
        curatedEntries.map(async (entry) => {
          let title = entry.fallbackTitle;
          let isFrozen = false;
          if (client) {
            try {
              const [liveTitle, liveFrozen] = await Promise.all([
                client.readContract({
                  address: entry.address,
                  abi: modulethAppAbi,
                  functionName: "appTitle",
                }),
                client.readContract({
                  address: entry.address,
                  abi: modulethAppAbi,
                  functionName: "frozen",
                }),
              ]);
              if (liveTitle) title = liveTitle;
              isFrozen = Boolean(liveFrozen);
            } catch {
              // Keep manifest fallback title if RPC is temporarily unreachable
            }
          }
          const isolatedUrl = buildIsolatedOriginUrl(
            req,
            deployInfo.chainId,
            entry.address
          );
          const badge = isFrozen
            ? `<span style="font-size:.7rem;padding:.15rem .45rem;border-radius:999px;border:1px solid rgba(46,204,113,.35);color:#5be39b;background:rgba(46,204,113,.08);margin-left:.45rem">Frozen</span>`
            : "";
          return `<li style="padding:.9rem 1rem;border:1px solid #232a3b;border-radius:.6rem;background:#131722;display:flex;justify-content:space-between;align-items:center;gap:1rem;flex-wrap:wrap">
            <div>
              <div style="font-weight:650">${escapeHtml(title)}${badge}</div>
              <code style="font-size:.78rem;color:#8b95ab">web3://${entry.address}:${deployInfo.chainId}/</code>
            </div>
            <div style="display:flex;align-items:center;gap:.5rem;flex-wrap:wrap">
              <a href="${isolatedUrl}" style="padding:.42rem .85rem;border-radius:.45rem;background:#5b8cff;color:#fff;text-decoration:none;font-size:.84rem;font-weight:600">Open Isolated Origin &rarr;</a>
              <a href="/app/${deployInfo.chainId}/${entry.address}/" style="padding:.4rem .65rem;border-radius:.45rem;border:1px solid #232a3b;color:#e8ecf4;text-decoration:none;font-size:.78rem">Path Route</a>
              <a href="/standalone/${deployInfo.chainId}/${entry.address}.html?download=1" style="padding:.4rem .65rem;border-radius:.45rem;border:1px solid #232a3b;color:#8fb2ff;text-decoration:none;font-size:.78rem" title="Export single-call ERC-8244 standalone HTML">ERC-8244 .html</a>
            </div>
          </li>`;
        })
      );

      demosSectionHtml = `<h2 style="font-size:1.05rem;margin:1.5rem 0 .75rem">Official Demos</h2>
      <ul style="list-style:none;padding:0;margin:0;display:grid;gap:.75rem">${items.join("")}</ul>`;
    }

    const chainOptions: Array<{ id: number; label: string }> = [
      { id: 84532, label: "Base Sepolia (84532)" },
      { id: 8453, label: "Base (8453)" },
      { id: 11155111, label: "Sepolia (11155111)" },
      { id: 1, label: "Ethereum Mainnet (1)" },
      { id: 31337, label: "Local Anvil (31337)" },
    ];
    if (!chainOptions.some((c) => c.id === activeChainId)) {
      chainOptions.unshift({ id: activeChainId, label: `Chain #${activeChainId}` });
    }
    const chainOptionsHtml = chainOptions
      .map(
        (c) =>
          `<option value="${c.id}"${c.id === activeChainId ? " selected" : ""}>${escapeHtml(c.label)}</option>`
      )
      .join("");

    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Moduleth Companion Host</title>
    <style>body{margin:0;background:#0b0d12;color:#e8ecf4;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;padding:2.5rem 1.25rem}main{max-width:820px;margin:0 auto}code{color:#8fb2ff}input,select{background:#0b0d12;color:#e8ecf4;border:1px solid #232a3b;border-radius:.45rem;padding:.48rem .65rem;font:inherit;font-size:.84rem}button{cursor:pointer;font:inherit}</style></head>
    <body><main>
      <h1 style="margin:0 0 .35rem;font-size:1.55rem">Moduleth Companion Gateway</h1>
      <p style="margin:0 0 1.75rem;color:#8b95ab;font-size:.92rem">Subdomain-isolated ERC-5219 + ERC-7618 (gzip) + ERC-8244 (<code>html()</code>) companion host resolving 100% on-chain SSTORE2 modular apps.</p>
      ${
        deployInfo
          ? `<div style="margin-bottom:1.5rem;padding:.9rem 1rem;border:1px solid #232a3b;border-radius:.6rem;background:#131722;font-size:.82rem;display:grid;gap:.35rem">
              <div><strong>Chain ID:</strong> ${deployInfo.chainId}</div>
              <div><strong>Chunk Deployer (CREATE2):</strong> <code>${SAFE_SINGLETON_FACTORY}</code></div>
              <div><strong>ModuleRegistry:</strong> <code>${deployInfo.registry}</code></div>
              ${
                deployInfo.boardExtension
                  ? `<div><strong>BoardExtension:</strong> <code>${deployInfo.boardExtension}</code></div>`
                  : ""
              }
              <div><strong>ModulethFactory:</strong> <code>${deployInfo.factory}</code> (<a href="/factory/${deployInfo.chainId}/${deployInfo.factory}/" style="color:#5b8cff">web3:// view</a>)</div>
            </div>`
          : ""
      }
      <section style="padding:1rem;border:1px solid #232a3b;border-radius:.6rem;background:#131722">
        <h2 style="font-size:1.05rem;margin:0 0 .35rem">Open an On-Chain App</h2>
        <p style="margin:0 0 .85rem;color:#8b95ab;font-size:.82rem">Enter any Moduleth (or ERC-5219 / ERC-8244) contract address directly. Third-party apps are not indexed or listed publicly.</p>
        <form method="GET" action="/open" style="display:grid;gap:.65rem">
          <div style="display:flex;gap:.5rem;flex-wrap:wrap">
            <input name="address" type="text" required pattern="^0x[a-fA-F0-9]{40}$" placeholder="0x... app contract address" aria-label="App contract address" style="flex:1;min-width:260px;font-family:ui-monospace,SFMono-Regular,monospace"/>
            <select name="chainId" aria-label="Chain ID">${chainOptionsHtml}</select>
          </div>
          <div style="display:flex;gap:.5rem;flex-wrap:wrap">
            <button type="submit" name="mode" value="isolated" style="padding:.44rem .9rem;border-radius:.45rem;border:0;background:#5b8cff;color:#fff;font-size:.84rem;font-weight:600">Open Isolated Origin &rarr;</button>
            <button type="submit" name="mode" value="path" style="padding:.42rem .75rem;border-radius:.45rem;border:1px solid #232a3b;background:transparent;color:#e8ecf4;font-size:.8rem">Path Route</button>
            <button type="submit" name="mode" value="standalone" style="padding:.42rem .75rem;border-radius:.45rem;border:1px solid #232a3b;background:transparent;color:#8fb2ff;font-size:.8rem">Export ERC-8244 .html</button>
          </div>
        </form>
      </section>
      ${demosSectionHtml}
    </main></body></html>`;

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      if (url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      // 1. Subdomain Origin Isolation (`<0xAddr>.<chainId>.localhost:3000/...`)
      const subTarget = parseSubdomainTarget(
        req.headers.host,
        resolveDefaultChainId()
      );
      if (subTarget) {
        const subRestPath = url.pathname.replace(/^\/+/, "");
        await handleErc5219Route(
          req,
          res,
          subTarget.prefix,
          String(subTarget.chainId),
          subTarget.targetAddress,
          subRestPath,
          url.searchParams
        );
        return;
      }

      if (url.pathname === "/") {
        await renderHome(req, res);
        return;
      }

      if (url.pathname === "/open") {
        const rawAddr = (url.searchParams.get("address") || "").trim();
        const rawChain = (url.searchParams.get("chainId") || "").trim();
        const mode = (url.searchParams.get("mode") || "isolated").trim();
        const chainId = rawChain ? Number(rawChain) : resolveDefaultChainId();
        if (
          !Number.isInteger(chainId) ||
          chainId <= 0 ||
          !/^0x[a-fA-F0-9]{40}$/.test(rawAddr) ||
          !isAddress(rawAddr, { strict: false })
        ) {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Invalid chainId or contract address");
          return;
        }
        let location: string;
        if (mode === "path") {
          location = `/app/${chainId}/${rawAddr}/`;
        } else if (mode === "standalone") {
          location = `/standalone/${chainId}/${rawAddr}.html?download=1`;
        } else {
          location = buildIsolatedOriginUrl(req, chainId, rawAddr);
        }
        res.writeHead(302, { Location: location });
        res.end();
        return;
      }

      // 2. Standalone ERC-8244 `html()` export (`/standalone/:chainId/:address` or `.html`)
      const standaloneMatch = url.pathname.match(
        /^\/standalone\/(\d+)\/(0x[a-fA-F0-9]{40})(?:\.html)?$/
      );
      if (standaloneMatch) {
        const [, chainIdStr, addr] = standaloneMatch;
        const download = url.searchParams.get("download") === "1";
        await handleStandaloneExport(res, chainIdStr, addr, download);
        return;
      }

      // 3. Path-based fallback (`/app/:chainId/:address/...` or `/factory/:chainId/:address/...`)
      const match = url.pathname.match(
        /^\/(app|factory)\/(\d+)\/(0x[a-fA-F0-9]{40})(?:\/(.*))?$/
      );
      if (match) {
        const [, prefix, chainIdStr, addr, restPath] = match;
        await handleErc5219Route(
          req,
          res,
          prefix as "app" | "factory",
          chainIdStr,
          addr,
          restPath,
          url.searchParams
        );
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    } catch (err) {
      console.error("[web-host error]", err);
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`ERC-5219 Gateway Error: ${(err as Error).message}`);
    }
  });

  return server;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
