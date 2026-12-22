import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, getPromptCacheTtlMs, InMemoryModelsStore, type Api, type Model } from "@earendil-works/pi-ai";
import { getClaudeStatus } from "../src/claude-cli.ts";
import {
  CACHE_RETENTION_ENV,
  cacheControlFor,
  promptCacheLifetimes,
  relayCacheControl,
  rememberBilling,
  requestRetention,
  resolveCacheRetention,
  subagentCacheTtl,
} from "../src/cache-retention.ts";
import { runPiSubagent } from "../src/claude-tools/agents.ts";
import claudeCodeExtension from "../src/index.ts";
import { createClaudeCodeProvider } from "../src/provider.ts";

const PLAN = { apiKey: false, usageCredits: false };
const MINUTE = 60_000;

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

test("goes by who pays, unless someone chose a lifetime", (t) => {
  t.after(() => rememberBilling(PLAN));
  for (const billing of [{ apiKey: true }, { usageCredits: true }]) {
    rememberBilling({ ...PLAN, ...billing });
    const label = JSON.stringify(billing);
    assert.equal(promptCacheLifetimes({}).short, 300, label);
    for (const env of [{ ENABLE_PROMPT_CACHING_1H: "1" }, { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }]) {
      assert.equal(promptCacheLifetimes(env).short, 3_600, label);
      assert.equal(requestRetention(undefined, env), undefined, label);
      // Claude Code's order: forcing five minutes comes first.
      assert.equal(promptCacheLifetimes({ ...env, FORCE_PROMPT_CACHING_5M: "1" }).short, 300, label);
    }
    assert.equal(promptCacheLifetimes({ ENABLE_PROMPT_CACHING_1H: "1", CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" }).short, 300, label);
    assert.equal(requestRetention("long"), "long", label);
    assert.equal(requestRetention(undefined, { [CACHE_RETENTION_ENV]: "long" }), "long", label);
  }
  // On credits a new process would ask for an hour; with an API key Claude Code knows better.
  assert.equal(requestRetention(undefined), "short");
  rememberBilling({ apiKey: true, usageCredits: false });
  assert.equal(requestRetention(undefined), undefined);
});

test("knows from the login whether a plan pays", { skip: process.platform === "win32" }, async (t) => {
  t.after(() => rememberBilling(PLAN));
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-code-login-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lifetime = async (status: Record<string, unknown>) => {
    const command = join(root, `claude-${JSON.stringify(status).length}`);
    await writeFile(command, `#!/bin/sh\necho '${JSON.stringify({ loggedIn: true, ...status })}'\n`, { mode: 0o755 });
    await getClaudeStatus({ ...process.env, PI_CLAUDE_CODE_COMMAND: command });
    return promptCacheLifetimes({}).short;
  };
  // What Claude Code 2.1.355 reports, and the lifetime it then asks for.
  assert.equal(await lifetime({ authMethod: "api_key", apiKeySource: "/login managed key" }), 300);
  assert.equal(await lifetime({ authMethod: "claude.ai", subscriptionType: "pro" }), 3_600);
  assert.equal(await lifetime({ authMethod: "api_key_helper" }), 300);
  assert.equal(await lifetime({ authMethod: "oauth_token" }), 3_600, "a long-lived token draws on a plan");
});

test("Pi's cache warming sees the lifetime of this process, not of the one that saved the catalog", async (t) => {
  t.after(() => rememberBilling(PLAN));
  const saved = process.env.CLAUDE_CODE_PROMPT_CACHE_TTL;
  t.after(() => {
    if (saved === undefined) delete process.env.CLAUDE_CODE_PROMPT_CACHE_TTL;
    else process.env.CLAUDE_CODE_PROMPT_CACHE_TTL = saved;
  });
  const provider = createClaudeCodeProvider();
  const known = provider.getModels()[0]!;
  const store = new InMemoryModelsStore();
  let providerEnv: Record<string, string> = {};
  const models = createModels({
    modelsStore: store,
    authContext: { env: async (name) => providerEnv[name], fileExists: async () => false },
  });
  models.setProvider(provider);
  const ttl = (id: string) => getPromptCacheTtlMs(models.getModel("claude-code", id) as Model<Api>, undefined);

  for (const short of [300, 3_600]) {
    await store.write("claude-code", {
      models: [known, { ...known, id: "claude-saved" }].map((model) => ({ ...model, promptCache: { short, long: 3_600 } })),
      checkedAt: 0,
    });
    // As in `pi -p`, which subagents use: the catalog is restored without discovery.
    await models.refresh({ allowNetwork: false });
    for (const id of [known.id, "claude-saved"]) {
      delete process.env.CLAUDE_CODE_PROMPT_CACHE_TTL;
      assert.equal(ttl(id), 60 * MINUTE, `${id}, saved with ${short}`);
      // The environment that a subagent is started with.
      process.env.CLAUDE_CODE_PROMPT_CACHE_TTL = "5m";
      assert.equal(ttl(id), 5 * MINUTE, `${id}, saved with ${short}`);
    }
  }
  delete process.env.CLAUDE_CODE_PROMPT_CACHE_TTL;

  // Pi keeps a copy of the model; the lifetime still follows what is learned later.
  const copy = { ...models.getModel("claude-code", known.id) } as Model<Api>;
  rememberBilling({ usageCredits: true });
  assert.equal(getPromptCacheTtlMs(copy, undefined), 5 * MINUTE);
  rememberBilling(PLAN);
  assert.equal(getPromptCacheTtlMs(copy, undefined), 60 * MINUTE);

  // A setting in Pi's own credential for this provider only reaches it when Pi resolves the login.
  providerEnv = { [CACHE_RETENTION_ENV]: "short" };
  const auth = await models.getAuth("claude-code");
  assert.equal(auth?.env?.[CACHE_RETENTION_ENV], "short");
  assert.equal(getPromptCacheTtlMs(copy, { env: auth?.env }), 5 * MINUTE);
  providerEnv = {};
  await models.getAuth("claude-code");
  assert.equal(getPromptCacheTtlMs(copy, undefined), 60 * MINUTE);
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
