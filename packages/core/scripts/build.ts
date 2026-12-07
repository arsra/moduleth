import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(__dirname, "../dist");
mkdirSync(distDir, { recursive: true });

// 1. Build @moduleth/core Host Kernel (externalizes @moduleth/eth-crypto so guest boot stays ~3.5-4 KB gzipped!)
await build({
  entryPoints: [resolve(__dirname, "../src/index.ts")],
  outfile: resolve(distDir, "core.js"),
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
  external: ["@moduleth/eth-crypto"],
});

// 2. Build shared vendor @moduleth/eth-crypto (secp256k1 + keccak256 zero-RPC EIP-712 verifier)
await build({
  entryPoints: [resolve(__dirname, "../src/eth-crypto.ts")],
  outfile: resolve(distDir, "eth-crypto.js"),
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
});

// 3. Build shared vendor Preact + hooks + jsx-runtime ESM bundle for SSTORE2 deduplication
const preactEntry = resolve(distDir, "_preact-entry.js");
writeFileSync(
  preactEntry,
  `export * from "preact";\nexport * from "preact/hooks";\nexport { jsx, jsxs, Fragment } from "preact/jsx-runtime";\n`
);
await build({
  entryPoints: [preactEntry],
  outfile: resolve(distDir, "preact.js"),
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
});

for (const file of ["core.js", "eth-crypto.js", "preact.js"]) {
  const raw = readFileSync(resolve(distDir, file));
  const gz = gzipSync(raw, { level: 9 });
  writeFileSync(resolve(distDir, `${file}.gz`), gz);
  console.log(
    `[core build] ${file.padEnd(15)} raw=${String(raw.length).padStart(6)}B  gzip=${String(
      gz.length
    ).padStart(5)}B`
  );
}
