import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(__dirname, "../dist");
mkdirSync(distDir, { recursive: true });

const entries = [{ name: "inspector", entry: "../src/inspector.tsx" }];

for (const mod of entries) {
  const outPath = resolve(distDir, `${mod.name}.js`);
  await build({
    entryPoints: [resolve(__dirname, mod.entry)],
    outfile: outPath,
    bundle: true,
    format: "esm",
    target: "es2022",
    minify: true,
    // Externalize Preact and Kernel so modules share the contract's deduplicated importmap!
    external: ["preact", "preact/hooks", "preact/jsx-runtime", "@moduleth/core"],
  });

  const raw = readFileSync(outPath);
  const gz = gzipSync(raw, { level: 9 });
  writeFileSync(`${outPath}.gz`, gz);
  console.log(
    `[modules build] ${`${mod.name}.js`.padEnd(15)} raw=${String(
      raw.length
    ).padStart(6)}B  gzip=${String(gz.length).padStart(5)}B`
  );
}
