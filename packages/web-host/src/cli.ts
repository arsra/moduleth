import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGatewayServer } from "./server.ts";

function loadDotEnvFiles() {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  for (const name of [".env.local", ".env"]) {
    const full = resolve(repoRoot, name);
    if (!existsSync(full)) continue;
    const raw = readFileSync(full, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
}

loadDotEnvFiles();

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "127.0.0.1";
const deployManifestPath = process.env.DEPLOY_MANIFEST || undefined;

const server = createGatewayServer({ port, deployManifestPath });

server.listen(port, host, () => {
  console.log(`[moduleth web-host] listening on http://${host}:${port}`);
  if (deployManifestPath) {
    console.log(`[moduleth web-host] manifest: ${deployManifestPath}`);
  }
});
