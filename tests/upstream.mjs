// Stands in for Anthropic wherever a test or benchmark can't pass `upstreamUrl`: requests to
// it go to a local server, which streams back the `events` that fake-claude.mjs put in them, or
// answers with the `refusal` (a status, headers and a body) a test put there.
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";

const server = http.createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request.setEncoding("utf8")) body += chunk;
  const { events, refusal } = JSON.parse(body);
  if (refusal) return response.writeHead(refusal.status, refusal.headers).end(JSON.stringify(refusal.body));
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
server.unref();

const request = https.request;
https.request = (options, ...rest) =>
  options?.hostname === "api.anthropic.com"
    ? http.request({ ...options, protocol: "http:", hostname: "127.0.0.1", port: server.address().port }, ...rest)
    : request(options, ...rest);
syncBuiltinESMExports();
