// Preloaded into `pi` by bench/cache.ts. Sends what the extension would post to Anthropic to
// PI_BENCH_UPSTREAM (a local server) instead, and refuses any other request to Anthropic. Tells
// that server once it is in place: a `pi` that isn't run by Node never loads this file.
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";

const target = process.env.PI_BENCH_UPSTREAM ? new URL(process.env.PI_BENCH_UPSTREAM) : undefined;
if (target) {
  // Bun loads this file but keeps using its own https.request, so requests would reach Anthropic.
  if (process.versions.bun) {
    console.error("bench/redirect.mjs can't redirect requests under Bun. Stopped, so that none reach Anthropic.");
    process.exit(1);
  }
  const request = https.request;
  https.request = (options, ...rest) => {
    const host = String(options?.hostname ?? options?.host ?? options);
    if (!host.includes("anthropic.com")) return request(options, ...rest);
    if (options?.hostname !== "api.anthropic.com") throw new Error("Blocked by the benchmark: " + host);
    return http.request({ ...options, protocol: "http:", hostname: target.hostname, port: target.port }, ...rest);
  };
  syncBuiltinESMExports();
  await new Promise((resolve, reject) => {
    http
      .get(new URL("/redirect-loaded", target), { agent: false }, (response) => response.resume().once("end", resolve))
      .once("error", reject);
  });
}
