import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(__dirname, "../dist");
const manifestsDir = resolve(__dirname, "../manifests");
mkdirSync(distDir, { recursive: true });

// 1. Build shared vendor `trystero/nostr` ESM chunk for EthFS deduplication
const trysteroVendorEntry = resolve(distDir, "_trystero-nostr-entry.js");
writeFileSync(trysteroVendorEntry, `export * from "trystero";\n`);

const vendorOut = resolve(distDir, "trystero-nostr.js");
await build({
  entryPoints: [trysteroVendorEntry],
  outfile: vendorOut,
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
});
{
  const raw = readFileSync(vendorOut);
  const gz = gzipSync(raw, { level: 9 });
  writeFileSync(`${vendorOut}.gz`, gz);
  console.log(
    `[modules build] ${"trystero-nostr.js".padEnd(18)} raw=${String(
      raw.length
    ).padStart(6)}B  gzip=${String(gz.length).padStart(5)}B`
  );
}

// 2. Build official feature & service modules (externalizing Preact, Kernel, and Trystero vendor chunk)
const entries = [
  { name: "inspector", entry: "../src/inspector.tsx" },
  { name: "trystero", entry: "../src/trystero.tsx" },
  { name: "chat", entry: "../src/chat.tsx" },
  { name: "admin", entry: "../src/admin.tsx" },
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
    ],
  });

  const raw = readFileSync(outPath);
  const gz = gzipSync(raw, { level: 9 });
  writeFileSync(`${outPath}.gz`, gz);
  console.log(
    `[modules build] ${`${mod.name}.js`.padEnd(18)} raw=${String(
      raw.length
    ).padStart(6)}B  gzip=${String(gz.length).padStart(5)}B`
  );
}

// 3. Copy plain UTF-8 JSON module manifests to dist/ for EthFS upload
for (const manifestFile of ["trystero.manifest.json", "chat.manifest.json"]) {
  const src = resolve(manifestsDir, manifestFile);
  const dst = resolve(distDir, manifestFile);
  copyFileSync(src, dst);
  const size = readFileSync(dst).length;
  console.log(
    `[modules build] ${manifestFile.padEnd(18)} raw=${String(size).padStart(6)}B`
  );
}
