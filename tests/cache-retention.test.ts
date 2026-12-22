import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CACHE_RETENTION_ENV,
  cacheControlFor,
  promptCacheLifetimes,
  relayCacheControl,
  resolveCacheRetention,
  subagentCacheTtl,
} from "../src/cache-retention.ts";
import { runPiSubagent } from "../src/claude-tools/agents.ts";
import claudeCodeExtension from "../src/index.ts";

test("resolves the cache retention someone asked for, and none when nobody did", () => {
  const saved = process.env[CACHE_RETENTION_ENV];
  try {
    delete process.env[CACHE_RETENTION_ENV];
    assert.equal(resolveCacheRetention(undefined), undefined);
    assert.equal(resolveCacheRetention(undefined, {}), undefined);

    // process.env applies when the provider-scoped env has no value.
    process.env[CACHE_RETENTION_ENV] = "long";
    assert.equal(resolveCacheRetention(undefined), "long");
    assert.equal(resolveCacheRetention(undefined, { [CACHE_RETENTION_ENV]: "" }), "long");

    // The provider-scoped env wins over process.env. Pi knows only these two values.
    assert.equal(resolveCacheRetention(undefined, { [CACHE_RETENTION_ENV]: "short" }), "short");
    assert.equal(resolveCacheRetention(undefined, { [CACHE_RETENTION_ENV]: "none" }), undefined);
    process.env[CACHE_RETENTION_ENV] = "short";
    assert.equal(resolveCacheRetention(undefined), "short");
    assert.equal(resolveCacheRetention(undefined, { [CACHE_RETENTION_ENV]: "long" }), "long");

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
  // Fresh objects, so a request never shares one marker between blocks.
  assert.notEqual(cacheControlFor("short"), cacheControlFor("short"));
});

test("the relay sends the retention someone asked for, else Claude Code's own", () => {
  const hour = { type: "ephemeral", ttl: "1h" };
  const fiveMinutes = { type: "ephemeral" };
  const request = (marker?: unknown) => ({ system: [{ text: "billing" }, { text: "prompt", ...(marker ? { cache_control: marker } : {}) }] });
  // It never strips cache markers: "none" goes on the wire as 5 minutes.
  for (const native of [hour, fiveMinutes, undefined]) {
    assert.deepEqual(relayCacheControl("none", request(native)), fiveMinutes);
    assert.deepEqual(relayCacheControl("short", request(native)), fiveMinutes);
    assert.deepEqual(relayCacheControl("long", request(native)), hour);
  }
  assert.deepEqual(relayCacheControl(undefined, request(hour)), hour);
  assert.deepEqual(relayCacheControl(undefined, request(fiveMinutes)), fiveMinutes);
  assert.deepEqual(relayCacheControl(undefined, request()), fiveMinutes);
  assert.deepEqual(relayCacheControl(undefined, { system: "prompt", messages: [{ content: "hi" }, { content: [{ cache_control: hour }] }] }), hour);
  // The tools can be Pi's, so their marker doesn't say what Claude Code chose.
  assert.deepEqual(relayCacheControl(undefined, { ...request(hour), tools: [{ cache_control: fiveMinutes }] } as never), hour);
});

test("tells Pi's cache warming how long an entry really lives", () => {
  assert.deepEqual(promptCacheLifetimes({}), { short: 3_600, long: 3_600 });
  assert.deepEqual(promptCacheLifetimes({ [CACHE_RETENTION_ENV]: "long" }), { short: 3_600, long: 3_600 });
  for (const env of [{ [CACHE_RETENTION_ENV]: "short" }, { FORCE_PROMPT_CACHING_5M: "1" }, { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" }]) {
    assert.deepEqual(promptCacheLifetimes(env), { short: 300, long: 3_600 }, JSON.stringify(env));
  }
});

test("gives subagents Claude Code's cache lifetime for subagents", () => {
  assert.equal(subagentCacheTtl({}), "5m");
  assert.equal(subagentCacheTtl({ CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }), "5m");
  assert.equal(subagentCacheTtl({ CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h" }), "1h");
  assert.equal(subagentCacheTtl({ ENABLE_PROMPT_CACHING_1H: "1" }), "1h");
  assert.equal(subagentCacheTtl({ ENABLE_PROMPT_CACHING_1H: "1", CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "5m" }), "5m");
  assert.equal(subagentCacheTtl({ CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "10m" }), "5m");
});

test("starts a subagent's process with that lifetime", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-code-subagent-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Stands in for `pi`: a subagent is started with the script this process runs.
  const script = join(root, "pi.mjs");
  await writeFile(
    script,
    `const text = process.env.CLAUDE_CODE_PROMPT_CACHE_TTL;
console.log(JSON.stringify({type: "message_end", message: {role: "assistant", content: [{type: "text", text}]}}));`,
    "utf8",
  );
  await chmod(script, 0o755);
  const own = process.argv[1];
  process.argv[1] = script;
  t.after(() => (process.argv[1] = own!));
  assert.equal((await runPiSubagent({ prompt: "hi", cwd: root })).report, "5m");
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
