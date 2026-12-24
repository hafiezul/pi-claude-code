// A minimal MCP server on stdio for tests. It notes its process ID in the file it is given.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

appendFileSync(process.argv[2], `${process.pid}\n`);
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result =
    method === "initialize"
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
      : { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }] };
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
});
lines.on("close", () => process.exit(0));
