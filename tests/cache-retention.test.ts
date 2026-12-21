import assert from "node:assert/strict";
import test from "node:test";
import { CACHE_RETENTION_ENV, cacheControlFor, relayCacheRetention, resolveCacheRetention } from "../src/cache-retention.ts";
import claudeCodeExtension from "../src/index.ts";

test("resolves cache retention as Pi's Anthropic provider does", () => {
  const saved = process.env[CACHE_RETENTION_ENV];
  try {
    delete process.env[CACHE_RETENTION_ENV];
    assert.equal(resolveCacheRetention(undefined), "short");
    assert.equal(resolveCacheRetention(undefined, {}), "short");

    // process.env applies when the provider-scoped env has no value.
    process.env[CACHE_RETENTION_ENV] = "long";
    assert.equal(resolveCacheRetention(undefined), "long");
    assert.equal(resolveCacheRetention(undefined, { [CACHE_RETENTION_ENV]: "" }), "long");

    // The provider-scoped env wins over process.env; only "long" changes the default.
    assert.equal(resolveCacheRetention(undefined, { [CACHE_RETENTION_ENV]: "short" }), "short");
    assert.equal(resolveCacheRetention(undefined, { [CACHE_RETENTION_ENV]: "none" }), "short");
    process.env[CACHE_RETENTION_ENV] = "short";
    assert.equal(resolveCacheRetention(undefined, { [CACHE_RETENTION_ENV]: "long" }), "long");
    process.env[CACHE_RETENTION_ENV] = "none";
    assert.equal(resolveCacheRetention(undefined), "short");

    // An explicit option wins over both.
    process.env[CACHE_RETENTION_ENV] = "long";
    for (const retention of ["short", "long", "none"] as const) {
      assert.equal(resolveCacheRetention(retention, { [CACHE_RETENTION_ENV]: "long" }), retention);
    }
  } finally {
    if (saved === undefined) delete process.env[CACHE_RETENTION_ENV];
    else process.env[CACHE_RETENTION_ENV] = saved;
  }
});

test("maps each retention to its cache marker", () => {
  assert.deepEqual(cacheControlFor("short"), { type: "ephemeral" });
  assert.deepEqual(cacheControlFor("long"), { type: "ephemeral", ttl: "1h" });
  assert.equal(cacheControlFor("none"), undefined);
  // Fresh objects, so a request never shares one marker between blocks.
  assert.notEqual(cacheControlFor("short"), cacheControlFor("short"));
});

test("the relay never strips cache markers: \"none\" goes on the wire as \"short\"", () => {
  assert.equal(relayCacheRetention("none"), "short");
  assert.equal(relayCacheRetention("short"), "short");
  assert.equal(relayCacheRetention("long"), "long");
  for (const retention of ["none", "short", "long"] as const) {
    assert.ok(cacheControlFor(relayCacheRetention(retention)), retention);
  }
});

test("leaves Pi's cache warming alone: no cache_warming_decision or cross-provider hooks", () => {
  const events: string[] = [];
  const fakePi = {
    registerProvider() {},
    registerTool() {},
    registerCommand() {},
    getActiveTools: () => [],
    setActiveTools() {},
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    sendMessage() {},
    on(event: string) {
      events.push(event);
    },
  };
  claudeCodeExtension(fakePi as never);
  assert.ok(events.length > 0, "the extension still registers its own handlers");
  // Pi's CacheWarmer runs normally on claude-code, and no other provider's requests,
  // headers, context or cache warming are touched.
  for (const event of ["cache_warming_decision", "before_provider_request", "before_provider_headers", "context_with_system"]) {
    assert.equal(events.includes(event), false, event);
  }
});
