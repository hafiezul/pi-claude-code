import assert from "node:assert/strict";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isClaudeModel } from "../src/claude-mode.ts";
import {
  captureClaudeCodePrompt,
  claudeCodeTools,
  claudeCodeModelId,
  parseCapturedRequest,
  type ClaudeCodePrompt,
} from "../src/claude-prompt.ts";
import { CLAUDE_CODE_TOOL_NAMES } from "../src/claude-tools/names.ts";
import claudeCodeExtension from "../src/index.ts";

const MARKER = "PI_MARKER_123";

/** A request shaped like Claude Code 2.1.347's, with `--append-system-prompt-file` holding MARKER. */
function capturedRequest(): Record<string, unknown> {
  const tool = (name: string) => ({
    name,
    description: `Claude Code's ${name}`,
    input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"], additionalProperties: false },
  });
  return {
    model: "claude-haiku-5-5",
    system: [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.347; cc_entrypoint=pi-agent;" },
      { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK." },
      { type: "text", text: `\nYou are an agent.\n\n# Harness\n...\n\n<total_tokens>15000000 tokens left</total_tokens>\n\n${MARKER}` },
    ],
    tools: ["Bash", "Edit", "Read", "Write"].map(tool),
    messages: [
      { role: "user", content: [{ type: "text", text: "<system-reminder>The user's email address is x@y.z</system-reminder>" }, { type: "text", text: "Reply with OK." }] },
      { role: "system", content: [{ type: "text", text: "# Environment\n - Primary working directory: /w\n\n<total_tokens>15000000 tokens left</total_tokens>\n\nToday's date is 2026-12-16." }] },
    ],
  };
}

function samplePrompt(): ClaudeCodePrompt {
  return parseCapturedRequest(capturedRequest(), MARKER);
}

test("maps provider model ids to Claude Code's", () => {
  assert.equal(claudeCodeModelId("claude-haiku-5.5"), "claude-haiku-5-5");
  assert.equal(claudeCodeModelId("claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(claudeCodeModelId("claude-opus-5-5@20261001"), "claude-opus-5-5");
  assert.equal(claudeCodeModelId("us.anthropic.claude-sonnet-5-5-v1:0"), "claude-sonnet-5-5");
  assert.equal(claudeCodeModelId("anthropic.claude-haiku-4-5-20251001-v1:0"), "claude-haiku-4-5");
  assert.equal(claudeCodeModelId("anthropic/claude-opus-5.5-batch"), "claude-opus-5-5");
  assert.equal(claudeCodeModelId("anthropic/claude-fable-5.2-fast"), "claude-fable-5-2");
  assert.equal(claudeCodeModelId("anthropic/claude-opus-4.1:batch"), "claude-opus-4-1");
  assert.equal(claudeCodeModelId("claude-haiku-5-5-20261001"), "claude-haiku-5-5");
  assert.equal(claudeCodeModelId("Claude-Fable-5.2"), "claude-fable-5-2");
});

test("Claude Code mode covers only claude-code models; every other provider stays on normal Pi", () => {
  assert.equal(isClaudeModel({ provider: "claude-code", api: "claude-code-stream-json", id: "claude-opus-5-5" }), true);
  assert.equal(isClaudeModel({ provider: "claude-code", api: "claude-code-stream-json", id: "claude-haiku-5-5" }), true);
  // Claude models on other providers and APIs are left to Pi.
  assert.equal(isClaudeModel({ provider: "anthropic", api: "anthropic-messages", id: "claude-opus-5-5" }), false);
  assert.equal(isClaudeModel({ provider: "github-copilot", api: "anthropic-messages", id: "claude-haiku-5.5" }), false);
  assert.equal(isClaudeModel({ provider: "my-gateway", api: "anthropic-messages", id: "claude-opus-5-5" }), false);
  assert.equal(isClaudeModel({ provider: "amazon-bedrock", api: "bedrock-converse-stream", id: "us.anthropic.claude-sonnet-5-5-v1:0" }), false);
  assert.equal(isClaudeModel({ provider: "google-vertex", api: "anthropic-messages", id: "claude-opus-5-5@20261001" }), false);
  assert.equal(isClaudeModel({ provider: "openrouter", api: "openai-completions", id: "anthropic/claude-opus-5.5:batch" }), false);
  assert.equal(isClaudeModel({ provider: "radius", api: "pi-messages", id: "claude-sonnet-5-5" }), false);
  assert.equal(isClaudeModel({ provider: "openai", api: "openai-responses", id: "gpt-6.1" }), false);
  assert.equal(isClaudeModel(undefined), false);
});

test("reads Claude Code's prompt, environment note and tools from its request", () => {
  const prompt = samplePrompt();
  assert.equal(prompt.system.length, 2);
  assert.match(prompt.system[0]!, /^You are Claude Code/u);
  assert.match(prompt.system[1]!, /^You are an agent\.\n\n# Harness/u);
  for (const text of prompt.system) {
    assert.doesNotMatch(text, /billing-header|total_tokens|PI_MARKER/u);
  }
  assert.match(prompt.environment!, /^# Environment/u);
  assert.match(prompt.environment!, /Today's date is 2026-12-16\.$/u);
  assert.doesNotMatch(prompt.environment!, /total_tokens/u);
  assert.deepEqual(Object.keys(prompt.tools).sort(), ["Bash", "Edit", "Read", "Write"]);
  // The user's reminders (e-mail, attribution) never leave the capture.
  assert.doesNotMatch(JSON.stringify(prompt), /x@y\.z/u);

  const noTools = { ...capturedRequest(), tools: [] };
  assert.throws(() => parseCapturedRequest(noTools, MARKER), /lacked these tools: Read, Edit, Write, Bash/u);
  assert.throws(() => parseCapturedRequest(capturedRequest(), "OTHER"), /no recognisable system prompt/u);
});

async function fakeClaude(t: test.TestContext, mode: "capture" | "logged-out"): Promise<{ executable: string; cwd: string; log: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-prompt-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = join(root, "log.json");
  const script = join(root, "fake-claude.mjs");
  await writeFile(
    script,
    `#!/usr/bin/env node
import {readFileSync, writeFileSync} from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "auth") {
  console.log(JSON.stringify({loggedIn: ${mode === "capture"}, authMethod: "claude.ai", subscriptionType: process.env.FAKE_PLAN, email: "x@y.z"}));
  process.exit(0);
}
const append = readFileSync(args[args.indexOf("--append-system-prompt-file") + 1], "utf8");
writeFileSync(${JSON.stringify(log)}, JSON.stringify({args, cwd: process.cwd(), base: process.env.ANTHROPIC_BASE_URL, bedrock: process.env.CLAUDE_CODE_USE_BEDROCK ?? null}));
const body = {
  model: args[args.indexOf("--model") + 1],
  system: [{type: "text", text: "x-anthropic-billing-header: test"}, {type: "text", text: "You are Claude Code."}, {type: "text", text: "Harness rules\\n\\n" + append}],
  tools: ["Read", "Edit", "Write", "Bash"].map(name => ({name, description: "CC " + name + (process.env.FAKE_BY_MODEL ? " for " + args[args.indexOf("--model") + 1] : ""), input_schema: {type: "object", properties: {}}})),
  messages: [{role: "user", content: "hi"}, {role: "system", content: [{type: "text", text: "# Environment\\ncwd " + process.cwd()}]}],
};
const response = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {method: "POST", body: JSON.stringify(body)});
process.exit(response.status === 400 ? 1 : 2);
`,
    "utf8",
  );
  const executable = process.platform === "win32" ? join(root, "fake-claude.cmd") : script;
  if (executable !== script) await writeFile(executable, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  await chmod(executable, 0o755);
  return { executable, cwd: root, log };
}

test("captures the prompt from a local Claude Code run without sending it anywhere", async (t) => {
  const fake = await fakeClaude(t, "capture");
  const prompt = await captureClaudeCodePrompt({
    model: "claude-haiku-5-5",
    cwd: fake.cwd,
    env: { PI_CLAUDE_CODE_COMMAND: fake.executable, CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_BASE_URL: "https://example.invalid" },
  });
  assert.deepEqual(prompt.system, ["You are Claude Code.", "Harness rules"]);
  assert.equal(prompt.environment, `# Environment\ncwd ${fake.cwd}`);
  assert.equal(prompt.tools.Bash.description, "CC Bash");

  const run = JSON.parse(await (await import("node:fs/promises")).readFile(fake.log, "utf8"));
  assert.equal(run.cwd, fake.cwd);
  assert.match(run.base, /^http:\/\/127\.0\.0\.1:\d+\/capture\//u, "Claude Code talks only to the local recorder");
  assert.equal(run.bedrock, null, "a cloud backend would bypass the recorder");
  assert.deepEqual(run.args.slice(0, 5), ["-p", "--model", "claude-haiku-5-5", "--tools", CLAUDE_CODE_TOOL_NAMES.join(",")]);
});

test("the lean profile takes Bash's text from a capture without Glob and Grep", async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-lean-capture-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const executable = join(cwd, "claude.mjs");
  // Words Bash by the declared tools, as Claude Code 2.1.358 does.
  await writeFile(
    executable,
    [
      "#!/usr/bin/env node",
      'import { readFileSync } from "node:fs";',
      'const args = process.argv.slice(2), after = (name) => args[args.indexOf(name) + 1];',
      'if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }',
      'const names = after("--tools").split(","), search = names.includes("Grep");',
      'const bash = search ? "Runs.\\n- Avoid grep." : "Runs.\\n- `find`, `grep` and the built-in `rg` each skip folders.\\n- More.";',
      'const tools = names.map((name) => ({ name, description: name === "Bash" ? bash : "CC " + name + (search ? "" : " alone"), input_schema: { type: "object" } }));',
      'const system = [{ type: "text", text: "You are Claude Code. " + readFileSync(after("--append-system-prompt-file"), "utf8") }];',
      'await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", body: JSON.stringify({ system, tools, messages: [] }) });',
    ].join("\n"),
    "utf8",
  );
  await chmod(executable, 0o755);
  const input = { model: "claude-opus-5-6", cwd, env: { PI_CLAUDE_CODE_COMMAND: executable }, cacheDir: join(cwd, "cache") };
  const [lean, full] = await Promise.all([claudeCodeTools({ ...input, lean: true }), claudeCodeTools(input)]);
  assert.equal(lean.Bash.description, "Runs.\n- More.", "without the line about shell functions Pi doesn't have");
  assert.equal(lean.Read.description, "CC Read alone");
  assert.equal(lean.Grep?.description, "CC Grep", "still there for tool_search");
  assert.equal(full.Bash.description, "Runs.\n- Avoid grep.");
});

test("caches captured tool definitions for every folder and invalidates on binary change, opt-out, age or corruption", async (t) => {
  const fake = await fakeClaude(t, "capture");
  const cacheDir = join(fake.cwd, "cache");
  const otherFolder = join(fake.cwd, "other");
  const fs = await import("node:fs/promises");
  await fs.mkdir(otherFolder);
  const read = (env: Record<string, string> = {}, cwd = fake.cwd, model = "claude-haiku-5-5") =>
    claudeCodeTools({ model, cwd, env: { PI_CLAUDE_CODE_COMMAND: fake.executable, ...env }, cacheDir });
  /** Whether Claude Code ran since the last call. */
  const ran = async () => {
    const log = await fs.stat(fake.log).catch(() => undefined);
    await fs.rm(fake.log, { force: true });
    return !!log;
  };

  // First run populates the disk cache.
  const first = await read();
  assert.equal(first.Read.description, "CC Read");
  assert.equal(await ran(), true);

  // Later ones need no Claude Code, in another folder either: its tools are the same there.
  assert.deepEqual(await read(), first);
  assert.deepEqual(await read({}, otherFolder), first);
  assert.equal(await ran(), false, "cache hit should not spawn claude");
  const entries = await fs.readdir(cacheDir);
  assert.equal(entries.length, 1);
  assert.doesNotMatch(await fs.readFile(join(cacheDir, entries[0]!), "utf8"), /Environment|Harness/u, "only the tools are stored");

  // Another model, or a setting that Claude Code words its descriptions by, has its own entry.
  await read({}, fake.cwd, "claude-opus-5-5");
  assert.equal(await ran(), true);
  await read({ BASH_MAX_TIMEOUT_MS: "7200000" });
  assert.equal(await ran(), true);
  assert.equal((await fs.readdir(cacheDir)).length, 3);

  await read({ PI_CLAUDE_CODE_PROMPT_CACHE: "0" });
  assert.equal(await ran(), true, "PI_CLAUDE_CODE_PROMPT_CACHE=0 should spawn claude");

  // A corrupt or old entry falls back to live capture and is replaced.
  const file = join(cacheDir, entries[0]!);
  await fs.writeFile(file, "{not valid json", "utf8");
  assert.deepEqual(await read(), first);
  assert.equal(await ran(), true, "corrupt cache should trigger live recapture");
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1_000);
  await fs.utimes(file, daysAgo(8), daysAgo(8));
  assert.deepEqual(await read(), first);
  assert.equal(await ran(), true, "an old entry should trigger live recapture");
  assert.deepEqual(await read(), first);
  assert.equal(await ran(), false);

  // Updating the executable (size/mtime change) invalidates the cache key. The capture also
  // removes files that nothing reads any more, and leaves the rest.
  const old = `${"0".repeat(64)}.json`;
  for (const [name, days] of [[old, 2], ["1.json", 0], ["tools-old.json", 8], ["tools-recent.json", 6], ["notes.txt", 30]] as const) {
    await fs.writeFile(join(cacheDir, name), "{}", "utf8");
    await fs.utimes(join(cacheDir, name), daysAgo(days), daysAgo(days));
  }
  await fs.appendFile(fake.executable, "\n// upgraded\n", "utf8");
  await read();
  assert.equal(await ran(), true, "upgraded binary should invalidate cache");
  const left = await fs.readdir(cacheDir);
  assert.deepEqual([old, "1.json", "tools-old.json", "tools-recent.json", "notes.txt"].map((name) => left.includes(name)), [false, true, false, true, true]);
});

test("captures the tool definitions again for another login or for settings that can change them", async (t) => {
  const fake = await fakeClaude(t, "capture");
  const cacheDir = join(fake.cwd, "cache");
  const fs = await import("node:fs/promises");
  /** Whether Claude Code ran for these settings, rather than the cache. */
  const captures = async (env: Record<string, string> = {}) => {
    await fs.rm(fake.log, { force: true });
    // The status of a login is remembered for a while, by PATH among others.
    const PATH = `${process.env.PATH}${env.FAKE_PLAN ? `:/${env.FAKE_PLAN}` : ""}`;
    await claudeCodeTools({ model: "claude-haiku-5-5", cwd: fake.cwd, env: { PI_CLAUDE_CODE_COMMAND: fake.executable, PATH, ...env }, cacheDir });
    return !!(await fs.stat(fake.log).catch(() => undefined));
  };
  assert.equal(await captures(), true);
  assert.equal(await captures(), false);
  const others: Array<Record<string, string>> = [
    { FAKE_PLAN: "pro" },
    { FAKE_PLAN: "max" },
    { CLAUDE_CONFIG_DIR: join(fake.cwd, "work") },
    { PI_CLAUDE_CODE_CONFIG_DIR: join(fake.cwd, "home") },
    { CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1" },
    { CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: "5000" },
    // ScheduleWakeup's description names the cache lifetime.
    { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" },
    { FORCE_PROMPT_CACHING_5M: "1" },
  ];
  for (const env of others) {
    assert.equal(await captures(env), true, JSON.stringify(env));
    assert.equal(await captures(env), false, JSON.stringify(env));
  }
  // Pi started from a Claude Code session inherits that session's own variables.
  const session = { CLAUDE_CODE_SESSION_ID: "1", CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/1", CLAUDE_CODE_ENTRYPOINT: "cli" };
  assert.equal(await captures(session), false);
  // The e-mail address only goes into the key's hash.
  for (const name of await fs.readdir(cacheDir)) {
    assert.doesNotMatch(name + (await fs.readFile(join(cacheDir, name), "utf8")), /x@y\.z/u);
  }
});

test("switching back to a model brings back its own tool definitions", async (t) => {
  const fake = await fakeClaude(t, "capture");
  const settings = { PI_CLAUDE_CODE_COMMAND: fake.executable, PI_CLAUDE_CODE_PROMPT_CACHE: "0", FAKE_BY_MODEL: "1" };
  const previous = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const registered = new Map<string, any>();
  let active = ["read", "bash", "edit", "write"];
  claudeCodeExtension({
    registerProvider() {},
    registerCommand() {},
    registerTool: (definition: any) => registered.set(definition.name, definition),
    on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => (active = [...names]),
    sendMessage() {},
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    getSettings: () => ({}),
  } as never);
  const context = (id: string) => ({ model: { provider: "claude-code", api: "claude-code-stream-json", id }, cwd: fake.cwd, hasUI: false });
  const emit = async (name: string, id: string) => {
    for (const handler of handlers.get(name) ?? []) await handler({ text: "hi" }, context(id));
  };
  await emit("session_start", "claude-opus-5-5");
  for (const id of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-sonnet-5-5"]) {
    await emit("model_select", id);
    await emit("input", id);
    assert.equal(registered.get("Read")?.description, `CC Read for ${id}`);
  }
  // A capture that ends after the user has moved on doesn't replace the current model's.
  await emit("model_select", "claude-haiku-5-5");
  await emit("model_select", "claude-opus-5-5");
  await emit("input", "claude-opus-5-5");
  await claudeCodeTools({ model: "claude-haiku-5-5", cwd: fake.cwd });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(registered.get("Read")?.description, "CC Read for claude-opus-5-5");
});

test("claude-code models get Claude Code's captured tool definitions; other providers' Claude models stay on normal Pi", async (t) => {
  const fake = await fakeClaude(t, "capture");
  const previous = {
    command: process.env.PI_CLAUDE_CODE_COMMAND,
    tools: process.env.PI_CLAUDE_CODE_TOOLS,
    cache: process.env.PI_CLAUDE_CODE_PROMPT_CACHE,
  };
  process.env.PI_CLAUDE_CODE_COMMAND = fake.executable;
  delete process.env.PI_CLAUDE_CODE_TOOLS;
  // Live captures only, so the fake's log shows whether one ran.
  process.env.PI_CLAUDE_CODE_PROMPT_CACHE = "0";
  t.after(() => {
    if (previous.command === undefined) delete process.env.PI_CLAUDE_CODE_COMMAND;
    else process.env.PI_CLAUDE_CODE_COMMAND = previous.command;
    if (previous.tools !== undefined) process.env.PI_CLAUDE_CODE_TOOLS = previous.tools;
    if (previous.cache === undefined) delete process.env.PI_CLAUDE_CODE_PROMPT_CACHE;
    else process.env.PI_CLAUDE_CODE_PROMPT_CACHE = previous.cache;
  });
  const fs = await import("node:fs/promises");
  const captured = async () => !!(await fs.stat(fake.log).catch(() => undefined));

  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const registered = new Map<string, any>();
  let active = ["read", "bash", "edit", "write", "grep"];
  const notes: string[] = [];
  const pi = {
    registerProvider() {},
    registerCommand() {},
    registerTool: (def: any) => registered.set(def.name, def),
    on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => (active = [...names]),
    sendMessage() {},
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    getSettings: () => ({}),
  };
  claudeCodeExtension(pi as never);
  // Nothing hooks into other providers' requests, headers, context or cache warming.
  for (const name of ["before_provider_request", "before_provider_headers", "context_with_system", "cache_warming_decision"]) {
    assert.equal(handlers.has(name), false, name);
  }
  const emit = async (name: string, event: any, ctx: any) => {
    const results = [];
    for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
    return results;
  };
  const ctx = {
    model: { provider: "claude-code", api: "claude-code-stream-json", id: "claude-haiku-5-5" },
    cwd: fake.cwd,
    hasUI: true,
    ui: { notify: (text: string) => notes.push(text) },
  };

  await emit("session_start", {}, ctx);
  // The capture holds no Workflow: this Claude Code doesn't offer it.
  assert.deepEqual(active.sort(), CLAUDE_CODE_TOOL_NAMES.filter((name) => name !== "Workflow").sort());
  assert.ok((await emit("input", { text: "hi" }, ctx)).every((result: any) => result.action === "continue"));
  // Pi's declarations carry Claude Code's captured definitions (codemode, cache-preserving tool additions).
  assert.equal(registered.get("Read")?.description, "CC Read");
  assert.ok(await captured(), "the capture ran for the claude-code model");

  // A turn that bypasses `input` (e.g. slash command or background steer) still gets captured definitions in before_agent_start.
  const registeredInHook = new Map<string, any>();
  const handlers2 = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const pi2 = {
    ...pi,
    registerTool: (def: any) => registeredInHook.set(def.name, def),
    on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers2.set(name, [...(handlers2.get(name) ?? []), handler]),
  };
  claudeCodeExtension(pi2 as never);
  const emit2 = async (name: string, event: any, c: any) => {
    for (const handler of handlers2.get(name) ?? []) await handler(event, c);
  };
  await emit2("session_start", {}, ctx);
  await emit2("before_agent_start", { systemPromptOptions: { skills: [], sections: {}, contextFiles: [] } }, ctx);
  assert.equal(registeredInHook.get("Read")?.description, "CC Read");

  // Claude models on every other provider and API stay on normal Pi: Pi's tools come
  // back, no capture runs, no prompt sections are added, and stray Claude Code tool calls are blocked.
  for (const model of [
    { provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet-5-5" },
    { provider: "github-copilot", api: "anthropic-messages", id: "claude-sonnet-5.5" },
    { provider: "amazon-bedrock", api: "bedrock-converse-stream", id: "us.anthropic.claude-sonnet-5-5-v1:0" },
    { provider: "openrouter", api: "openai-completions", id: "anthropic/claude-sonnet-5.5:batch" },
    { provider: "openai", api: "openai-responses", id: "gpt-6.1" },
  ]) {
    await fs.rm(fake.log, { force: true });
    const other = { ...ctx, model };
    await emit("model_select", {}, other);
    assert.deepEqual([...active].sort(), ["bash", "edit", "grep", "read", "write"], model.provider);
    assert.ok((await emit("input", { text: "hi" }, other)).every((result: any) => result.action === "continue"));
    const options = { skills: [], sections: {} as Record<string, string>, contextFiles: [] };
    await emit("before_agent_start", { systemPromptOptions: options }, other);
    assert.deepEqual(options.sections, {}, model.provider);
    assert.equal(await captured(), false, `no capture for ${model.provider}`);
    const calls = (await emit("tool_call", { toolName: "Read", input: {}, toolCallId: "t1" }, other)) as any[];
    assert.ok(calls.some((result) => result?.block && /only available with claude-code models/u.test(result.reason)), model.provider);
  }
  assert.deepEqual(notes, []);
});

test("keeps Pi's tools when a tool allowlist keeps Claude Code's out", () => {
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const allowed = new Set(["read", "bash", "edit", "write"]);
  let active = ["read", "bash", "edit", "write"];
  const pi = {
    registerProvider() {},
    registerCommand() {},
    registerTool() {},
    on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    getActiveTools: () => [...active],
    // Like `pi --tools read,bash,edit,write`: other tools are ignored.
    setActiveTools: (names: string[]) => (active = names.filter((name) => allowed.has(name))),
    sendMessage() {},
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    getSettings: () => ({}),
  };
  claudeCodeExtension(pi as never);
  for (const handler of handlers.get("session_start") ?? []) {
    handler({}, { model: { provider: "claude-code", api: "claude-code-stream-json", id: "claude-opus-5-5" }, cwd: "/" });
  }
  assert.deepEqual(active.sort(), ["bash", "edit", "read", "write"]);
});

test("a claude-code model keeps going when Claude Code's prompt can't be read (the capture is best-effort)", async (t) => {
  const fake = await fakeClaude(t, "logged-out");
  const previous = { command: process.env.PI_CLAUDE_CODE_COMMAND, cache: process.env.PI_CLAUDE_CODE_PROMPT_CACHE };
  process.env.PI_CLAUDE_CODE_COMMAND = fake.executable;
  process.env.PI_CLAUDE_CODE_PROMPT_CACHE = "0";
  t.after(() => {
    if (previous.command === undefined) delete process.env.PI_CLAUDE_CODE_COMMAND;
    else process.env.PI_CLAUDE_CODE_COMMAND = previous.command;
    if (previous.cache === undefined) delete process.env.PI_CLAUDE_CODE_PROMPT_CACHE;
    else process.env.PI_CLAUDE_CODE_PROMPT_CACHE = previous.cache;
  });

  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const notes: string[] = [];
  const pi = {
    registerProvider() {},
    registerCommand() {},
    registerTool() {},
    on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    getActiveTools: () => [],
    setActiveTools() {},
    sendMessage() {},
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    getSettings: () => ({}),
  };
  claudeCodeExtension(pi as never);
  const ctx = {
    model: { provider: "claude-code", api: "claude-code-stream-json", id: "claude-opus-5-5" },
    cwd: fake.cwd,
    hasUI: true,
    ui: { notify: (text: string) => notes.push(text) },
  };
  const results = [];
  for (const handler of handlers.get("input") ?? []) results.push(await handler({ text: "hi" }, ctx));
  assert.ok((results).every((result: any) => result.action === "continue"));
  assert.deepEqual(notes, []);
});
