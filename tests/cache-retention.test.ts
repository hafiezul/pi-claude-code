import assert from "node:assert/strict";
import test from "node:test";
import { CACHE_RETENTION_ENV, cacheControlFor, resolveCacheRetention } from "../src/cache-retention.ts";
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

test("stops cache warming on GitHub Copilot Claude models while leaving other models alone", () => {
  const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
  const fakePi = {
    registerProvider() {},
    registerTool() {},
    registerCommand() {},
    getActiveTools: () => [],
    setActiveTools() {},
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    sendMessage() {},
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      if (event === "cache_warming_decision") handlers.push(handler);
    },
  };
  claudeCodeExtension(fakePi as never);
  assert.equal(handlers.length, 1);

  const event = {
    type: "cache_warming_decision",
    warmCost: 0.02,
    missCost: 0.5,
    continuationProbability: 0.15,
    action: "warm",
  };
  const decide = (model: { provider: string; api: string; id: string } | undefined) =>
    handlers[0]!(event, { model });

  assert.deepEqual(decide({ provider: "github-copilot", api: "anthropic-messages", id: "claude-opus-5.5" }), {
    action: "stop",
  });
  assert.deepEqual(decide({ provider: "github-copilot", api: "anthropic-messages", id: "claude-sonnet-5.5" }), {
    action: "stop",
  });
  assert.equal(decide({ provider: "claude-code", api: "claude-code-stream-json", id: "claude-opus-5-5" }), undefined);
  assert.equal(decide({ provider: "anthropic", api: "anthropic-messages", id: "claude-opus-5-5" }), undefined);
  assert.equal(decide({ provider: "github-copilot", api: "openai-responses", id: "gpt-6.1-sol" }), undefined);
  assert.equal(decide(undefined), undefined);
});
