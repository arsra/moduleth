import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { gunzipSync } from "node:zlib";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type Address,
  type Hex,
  createPublicClient,
  http,
  isAddress,
} from "viem";
import { modulethFactoryAbi } from "@moduleth/ethfs-utils";

/**
 * Binary-safe ERC-5219 ABI: `body` is decoded as raw `bytes` (`Hex`) instead of UTF-8 `string`
 * so gzipped (.gz) and WebAssembly (.wasm) EthFS payloads are never corrupted by UTF-8 replacement.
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
  rpcOverrides?: Record<number, string>;
  deployManifestPath?: string;
}

interface CachedAsset {
  statusCode: number;
  body: Buffer;
  headers: ReadonlyArray<{ key: string; value: string }>;
}

export function createGatewayServer(opts: GatewayOptions = {}) {
  const rpcMap: Record<number, string> = {
    31337: process.env.ANVIL_RPC_URL || "http://127.0.0.1:8545",
    84532: process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org",
    8453: process.env.BASE_RPC_URL || "https://mainnet.base.org",
    ...opts.rpcOverrides,
  };

  const clients = new Map<number, ReturnType<typeof createPublicClient>>();
  const immutableCache = new Map<string, CachedAsset>();
  const deployFile =
    opts.deployManifestPath || resolve(process.cwd(), ".local-deploy.json");

  function getClient(chainId: number) {
    let client = clients.get(chainId);
    if (!client) {
      const rpcUrl = rpcMap[chainId];
      if (!rpcUrl) {
        throw new Error(`Unsupported chainId ${chainId} (no RPC configured)`);
      }
      client = createPublicClient({ transport: http(rpcUrl) });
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
    if (!Number.isInteger(chainId) || !isAddress(targetAddress)) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid chainId or contract address");
      return;
    }

    // Ensure trailing slash on root so relative importmap paths ("./modules/...") resolve inside this app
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

  async function renderHome(res: ServerResponse) {
    let deployInfo: {
      chainId: number;
      fileStore: Address;
      registry: Address;
      factory: Address;
      sampleApp?: Address;
    } | null = null;

    if (existsSync(deployFile)) {
      try {
        deployInfo = JSON.parse(readFileSync(deployFile, "utf8"));
      } catch {}
    }

    let appsHtml = `<p style="color:#8b95ab">No local deployment found yet. Run <code>pnpm dev:spine</code> or <code>pnpm seed:local</code>.</p>`;

    if (deployInfo) {
      try {
        const client = getClient(deployInfo.chainId);
        const apps = await client.readContract({
          address: deployInfo.factory,
          abi: modulethFactoryAbi,
          functionName: "getApps",
          args: [0n, 25n],
        });
        appsHtml =
          apps.length === 0
            ? `<p style="color:#8b95ab">Factory deployed, 0 apps spawned yet.</p>`
            : `<ul style="list-style:none;padding:0;margin:0;display:grid;gap:.75rem">${apps
                .map(
                  (a) => `<li style="padding:.9rem 1rem;border:1px solid #232a3b;border-radius:.6rem;background:#131722;display:flex;justify-content:space-between;align-items:center;gap:1rem;flex-wrap:wrap">
                    <div>
                      <div style="font-weight:650">${escapeHtml(a.initialTitle)}</div>
                      <code style="font-size:.78rem;color:#8b95ab">web3://${a.app}:${deployInfo!.chainId}/</code>
                    </div>
                    <a href="/app/${deployInfo!.chainId}/${a.app}/" style="padding:.42rem .85rem;border-radius:.45rem;background:#5b8cff;color:#fff;text-decoration:none;font-size:.84rem;font-weight:600">Open On-Chain App &rarr;</a>
                  </li>`
                )
                .join("")}</ul>`;
      } catch (err) {
        appsHtml = `<p style="color:#ff9b9b">Could not reach RPC for chain ${deployInfo.chainId}: ${escapeHtml(
          (err as Error).message
        )}</p>`;
      }
    }

    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Moduleth Companion Host</title>
    <style>body{margin:0;background:#0b0d12;color:#e8ecf4;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;padding:2.5rem 1.25rem}main{max-width:780px;margin:0 auto}code{color:#8fb2ff}</style></head>
    <body><main>
      <h1 style="margin:0 0 .35rem;font-size:1.55rem">Moduleth Companion Gateway</h1>
      <p style="margin:0 0 1.75rem;color:#8b95ab;font-size:.92rem">ERC-5219 + ERC-7618 (gzip) companion web host resolving 100% on-chain EthFS modular apps.</p>
      ${
        deployInfo
          ? `<div style="margin-bottom:1.5rem;padding:.9rem 1rem;border:1px solid #232a3b;border-radius:.6rem;background:#131722;font-size:.82rem;display:grid;gap:.35rem">
              <div><strong>Chain ID:</strong> ${deployInfo.chainId}</div>
              <div><strong>EthFS FileStore:</strong> <code>${deployInfo.fileStore}</code></div>
              <div><strong>ModuleRegistry:</strong> <code>${deployInfo.registry}</code></div>
              <div><strong>ModulethFactory:</strong> <code>${deployInfo.factory}</code> (<a href="/factory/${deployInfo.chainId}/${deployInfo.factory}/" style="color:#5b8cff">web3:// view</a>)</div>
            </div>`
          : ""
      }
      <h2 style="font-size:1.05rem;margin:0 0 .75rem">Spawned On-Chain Apps</h2>
      ${appsHtml}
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

      if (url.pathname === "/") {
        await renderHome(res);
        return;
      }

      // Match /app/:chainId/:address or /app/:chainId/:address/...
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
