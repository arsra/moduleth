import { build } from "esbuild";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const distDir = resolve(__dirname, "../dist");
const manifestsDir = resolve(__dirname, "../manifests");
mkdirSync(distDir, { recursive: true });

function writeGzipAndLog(label: string, outPath: string) {
  const raw = readFileSync(outPath);
  const gz = gzipSync(raw, { level: 9 });
  writeFileSync(`${outPath}.gz`, gz);
  console.log(
    `[modules build] ${label.padEnd(24)} raw=${String(raw.length).padStart(
      7
    )}B  gzip=${String(gz.length).padStart(6)}B`
  );
}

// 1a. Build shared vendor `trystero/nostr` ESM chunk for SSTORE2 deduplication
const trysteroVendorEntry = resolve(distDir, "_trystero-nostr-entry.js");
writeFileSync(trysteroVendorEntry, `export * from "trystero";\n`);

const trysteroVendorOut = resolve(distDir, "trystero-nostr.js");
await build({
  entryPoints: [trysteroVendorEntry],
  outfile: trysteroVendorOut,
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
});
writeGzipAndLog("trystero-nostr.js", trysteroVendorOut);

// 1b. Build shared vendor `@automerge/automerge/slim` (Automerge 3) ESM + standalone `.wasm.gz` for SSTORE2 deduplication
const automergeVendorEntry = resolve(distDir, "_automerge-slim-entry.js");
writeFileSync(
  automergeVendorEntry,
  `export * from "@automerge/automerge/slim";\n`
);

const automergeJsOut = resolve(distDir, "automerge-vendor.js");
await build({
  entryPoints: [automergeVendorEntry],
  outfile: automergeJsOut,
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
});
writeGzipAndLog("automerge-vendor.js", automergeJsOut);

const EXPECTED_AUTOMERGE_WASM_SHA256 =
  "2a613b3ba557689889eadd66a54732223859be0f9a45b933d1512d8f2686367a";
const automergeWasmSrc = require.resolve("@automerge/automerge/automerge.wasm");
const automergeWasmOut = resolve(distDir, "automerge.wasm");
copyFileSync(automergeWasmSrc, automergeWasmOut);
const actualWasmSha256 = createHash("sha256")
  .update(readFileSync(automergeWasmOut))
  .digest("hex");
if (actualWasmSha256 !== EXPECTED_AUTOMERGE_WASM_SHA256) {
  throw new Error(
    `automerge.wasm SHA-256 changed (${actualWasmSha256}); update AUTOMERGE_WASM_VERSION and AUTOMERGE_WASM_SHA256 in src/automerge.ts!`
  );
}
writeGzipAndLog("automerge.wasm", automergeWasmOut);

// 2. Build official feature & service modules (externalizing Preact, Kernel, Trystero, and Automerge vendor chunks)
const entries = [
  { name: "inspector", entry: "../src/inspector.tsx" },
  { name: "trystero", entry: "../src/trystero.tsx" },
  { name: "chat", entry: "../src/chat.tsx" },
  { name: "admin", entry: "../src/admin.tsx" },
  { name: "automerge", entry: "../src/automerge.ts" },
  { name: "whiteboard", entry: "../src/whiteboard.tsx" },
  { name: "docs", entry: "../src/docs.tsx" },
  { name: "rpc", entry: "../src/rpc.tsx" },
  { name: "board", entry: "../src/board.tsx" },
];

for (const mod of entries) {
  const outPath = resolve(distDir, `${mod.name}.js`);
  await build({
    entryPoints: [resolve(__dirname, mod.entry)],
    outfile: outPath,
    bundle: true,
    format: "esm",
    target: "es2022",
    minify: true,
    external: [
      "preact",
      "preact/hooks",
      "preact/jsx-runtime",
      "@moduleth/core",
      "trystero",
      "trystero/nostr",
      "@automerge/automerge",
      "@automerge/automerge/slim",
    ],
  });
  writeGzipAndLog(`${mod.name}.js`, outPath);
}

// 3. Copy plain UTF-8 JSON module manifests to dist/ for SSTORE2 upload
for (const manifestFile of [
  "trystero.manifest.json",
  "chat.manifest.json",
  "automerge.manifest.json",
  "whiteboard.manifest.json",
  "docs.manifest.json",
  "rpc.manifest.json",
  "board.manifest.json",
]) {
  const src = resolve(manifestsDir, manifestFile);
  const dst = resolve(distDir, manifestFile);
  copyFileSync(src, dst);
  const size = readFileSync(dst).length;
  console.log(
    `[modules build] ${manifestFile.padEnd(24)} raw=${String(size).padStart(
      7
    )}B`
  );
}
