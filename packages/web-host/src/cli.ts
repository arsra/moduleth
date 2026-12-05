import { createGatewayServer } from "./server.ts";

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
