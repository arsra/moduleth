import { createGatewayServer } from "./server.ts";

const port = Number(process.env.PORT || 3000);
const server = createGatewayServer({ port });

server.listen(port, "127.0.0.1", () => {
  console.log(`[moduleth web-host] listening on http://127.0.0.1:${port}`);
});
