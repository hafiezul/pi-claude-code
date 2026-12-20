import assert from "node:assert/strict";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isClaudeModel } from "../src/claude-mode.ts";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import {
  applyClaudeCodePrompt,
  applyClaudeCodeTranscript,
  captureClaudeCodePrompt,
  claudeCodeModelId,
  parseCapturedRequest,
  type ClaudeCodePrompt,
} from "../src/claude-prompt.ts";
import { CLAUDE_CODE_ACTIVE_TOOL_NAMES, CLAUDE_CODE_TOOL_DESCRIPTIONS } from "../src/claude-tools/names.ts";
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

test("Claude Code mode covers Claude models on any provider and API", () => {
  assert.equal(isClaudeModel({ provider: "claude-code", api: "claude-code-stream-json", id: "claude-opus-5-5" }), true);
  assert.equal(isClaudeModel({ provider: "github-copilot", api: "anthropic-messages", id: "claude-haiku-5.5" }), true);
  assert.equal(isClaudeModel({ provider: "my-gateway", api: "anthropic-messages", id: "claude-opus-5-5" }), true);
  assert.equal(isClaudeModel({ provider: "amazon-bedrock", api: "bedrock-converse-stream", id: "us.anthropic.claude-sonnet-5-5-v1:0" }), true);
  assert.equal(isClaudeModel({ provider: "openrouter", api: "openai-completions", id: "anthropic/claude-opus-5.5:batch" }), true);
  assert.equal(isClaudeModel({ provider: "radius", api: "pi-messages", id: "claude-sonnet-5-5" }), true);
  assert.equal(isClaudeModel({ provider: "my-gateway", api: "anthropic-messages", id: "nova-large" }), false);
  assert.equal(isClaudeModel({ provider: "amazon-bedrock", api: "bedrock-converse-stream", id: "amazon.nova-pro-v1:0" }), false);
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

test("puts Claude Code's prompt and tool definitions into a Pi request", () => {
  const prompt = samplePrompt();
  const pi = (name: keyof typeof CLAUDE_CODE_TOOL_DESCRIPTIONS, suffix = "") => ({
    name,
    description: CLAUDE_CODE_TOOL_DESCRIPTIONS[name] + suffix,
    strict: true,
    input_schema: { type: "object", properties: {} },
  });
  const cache = { type: "ephemeral" };
  const payload = {
    model: "claude-haiku-5.5",
    system: [{ type: "text", text: "Pi's prompt", cache_control: cache }],
    tools: [
      pi("Read"),
      pi("Bash", "\n\nCodemode: `tools.Bash(args)` resolves to ..."),
      { name: "Write", description: "another extension's Write", input_schema: { type: "object" } },
      { name: "codemode", description: "Run JavaScript", input_schema: { type: "object" } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "system", content: [{ type: "tool_addition", tool: { type: "tool_definition", definition: pi("Edit") } }] },
    ],
  };
  const output = applyClaudeCodePrompt(payload, prompt, { system: true }) as any;

  assert.deepEqual(
    output.system.map((block: any) => block.text.slice(0, 20)),
    ["You are Claude Code,", "You are an agent.\n\n#", "# Environment\n - Pri", "Pi's prompt"],
  );
  assert.deepEqual(output.system.at(-1).cache_control, cache, "Pi's cache marker stays on Pi's prompt");
  assert.equal(output.tools[0].description, "Claude Code's Read");
  assert.deepEqual(output.tools[0].input_schema, prompt.tools.Read.input_schema);
  assert.equal(output.tools[0].strict, undefined);
  assert.equal(output.tools[1].description, "Claude Code's Bash\n\nCodemode: `tools.Bash(args)` resolves to ...");
  assert.equal(output.tools[2].description, "another extension's Write");
  assert.equal(output.tools[3].description, "Run JavaScript");
  assert.equal(output.messages[1].content[0].tool.definition.description, "Claude Code's Edit");
  assert.equal(payload.tools[0]!.description, CLAUDE_CODE_TOOL_DESCRIPTIONS.Read, "the input payload is not changed");

  // An Anthropic OAuth request already starts with Claude Code's identity line.
  const oauth = applyClaudeCodePrompt(
    { ...payload, system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }, { type: "text", text: "Pi's prompt" }] },
    prompt,
    { system: true },
  ) as any;
  assert.deepEqual(
    oauth.system.map((block: any) => block.text.slice(0, 20)),
    ["You are Claude Code,", "You are an agent.\n\n#", "# Environment\n - Pri", "Pi's prompt"],
  );

  const piOnly = applyClaudeCodePrompt(payload, prompt, { system: false }) as any;
  assert.deepEqual(piOnly.system, payload.system);
  assert.equal(piOnly.tools[0].description, "Claude Code's Read");
});

test("applies Claude Code's prompt and tool definitions to a Pi transcript for non-Anthropic-Messages APIs", () => {
  const prompt = samplePrompt();
  prompt.tools.Read = {
    description: "Claude Code's Read",
    input_schema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { file_path: { type: "string" } } },
  };
  const piTool = (name: keyof typeof CLAUDE_CODE_TOOL_DESCRIPTIONS, suffix = "") => ({
    name,
    description: CLAUDE_CODE_TOOL_DESCRIPTIONS[name] + suffix,
    parameters: { type: "object", properties: {} },
  });
  const messages = [
    {
      role: "system",
      content: "",
      sections: { preamble: "Pi's preamble", tools: "<tools>\n- Read\n</tools>" },
      toolsAdded: [
        piTool("Read"),
        piTool("Bash", "\n\nCodemode: `tools.Bash(args)` resolves to ..."),
        { name: "Write", description: "another extension's Write", parameters: { type: "object" } },
      ],
      timestamp: 0,
    },
    { role: "user", content: "hi", timestamp: 1 },
    {
      role: "system",
      content: "",
      toolsAdded: [piTool("Edit")],
      timestamp: 2,
    },
  ];

  const rewritten = applyClaudeCodeTranscript(messages, prompt, { system: true }) as any[];
  const rendered = getSystemMessageText(rewritten[0]);
  assert.ok(rendered.startsWith("You are Claude Code, Anthropic's official CLI for Claude"), "Claude Code prompt comes first");
  assert.ok(rendered.includes("# Environment\n - Primary working directory: /w"), "environment note is included");
  assert.ok(rendered.endsWith("Pi's preamble\n\n<tools>\n- Read\n</tools>"), "Pi's structured sections follow intact");
  assert.equal(rewritten[0].toolsAdded[0].description, "Claude Code's Read");
  assert.equal("$schema" in rewritten[0].toolsAdded[0].parameters, false, "$schema is stripped for non-Anthropic APIs");
  assert.equal(rewritten[0].toolsAdded[1].description, "Claude Code's Bash\n\nCodemode: `tools.Bash(args)` resolves to ...");
  assert.equal(rewritten[0].toolsAdded[2].description, "another extension's Write");
  assert.equal(rewritten[2].content, "", "later system messages keep their own content");
  assert.equal(rewritten[2].toolsAdded[0].description, "Claude Code's Edit");
  assert.equal(messages[0]!.content, "", "input transcript is not mutated");

  // Idempotent if called twice on an already-prefixed system message.
  const twice = applyClaudeCodeTranscript(rewritten, prompt, { system: true }) as any[];
  assert.equal(twice[0].content, rewritten[0].content);

  // Array TextContent system content is preserved after Claude Code's prefix.
  const arrayContent = applyClaudeCodeTranscript(
    [{ role: "system", content: [{ type: "text", text: "Forced prompt" }], timestamp: 0 }],
    prompt,
    { system: true },
  ) as any[];
  assert.equal(arrayContent[0].content.length, 2);
  assert.match(arrayContent[0].content[0].text, /^You are Claude Code/u);
  assert.equal(arrayContent[0].content[1].text, "Forced prompt");

  // PI_CLAUDE_CODE_SYSTEM_PROMPT=pi keeps Pi's system prompt while still updating tools.
  const piOnly = applyClaudeCodeTranscript(messages, prompt, { system: false }) as any[];
  assert.equal(piOnly[0].content, "");
  assert.equal(piOnly[0].toolsAdded[0].description, "Claude Code's Read");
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
  console.log(JSON.stringify({loggedIn: ${mode === "capture"}, authMethod: "claude.ai"}));
  process.exit(0);
}
const append = readFileSync(args[args.indexOf("--append-system-prompt-file") + 1], "utf8");
writeFileSync(${JSON.stringify(log)}, JSON.stringify({args, cwd: process.cwd(), base: process.env.ANTHROPIC_BASE_URL, bedrock: process.env.CLAUDE_CODE_USE_BEDROCK ?? null}));
const body = {
  model: args[args.indexOf("--model") + 1],
  system: [{type: "text", text: "x-anthropic-billing-header: test"}, {type: "text", text: "You are Claude Code."}, {type: "text", text: "Harness rules\\n\\n" + append}],
  tools: ["Read", "Edit", "Write", "Bash"].map(name => ({name, description: "CC " + name, input_schema: {type: "object", properties: {}}})),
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
  assert.deepEqual(run.args.slice(0, 5), ["-p", "--model", "claude-haiku-5-5", "--tools", CLAUDE_CODE_ACTIVE_TOOL_NAMES.join(",")]);
});

test("caches captured prompts on disk and invalidates on binary change, opt-out, or corruption", async (t) => {
  const fake = await fakeClaude(t, "capture");
  const cacheDir = join(fake.cwd, "cache");
  const env = { PI_CLAUDE_CODE_COMMAND: fake.executable };

  // First run populates the disk cache.
  const first = await captureClaudeCodePrompt({ model: "claude-haiku-5-5", cwd: fake.cwd, env, cacheDir });
  assert.equal(first.tools.Read.description, "CC Read");
  const fs = await import("node:fs/promises");
  await fs.rm(fake.log);

  // Second run returns the cached prompt without spawning Claude Code.
  const second = await captureClaudeCodePrompt({ model: "claude-haiku-5-5", cwd: fake.cwd, env, cacheDir });
  assert.deepEqual(second, first);
  assert.equal(await fs.stat(fake.log).catch(() => undefined), undefined, "cache hit should not spawn claude");

  // bypassCache and PI_CLAUDE_CODE_PROMPT_CACHE=0 force a live capture.
  await captureClaudeCodePrompt({ model: "claude-haiku-5-5", cwd: fake.cwd, env, cacheDir, bypassCache: true });
  assert.ok(await fs.stat(fake.log).catch(() => undefined), "bypassCache should spawn claude");
  await fs.rm(fake.log);
  await captureClaudeCodePrompt({
    model: "claude-haiku-5-5",
    cwd: fake.cwd,
    env: { ...env, PI_CLAUDE_CODE_PROMPT_CACHE: "0" },
    cacheDir,
  });
  assert.ok(await fs.stat(fake.log).catch(() => undefined), "PI_CLAUDE_CODE_PROMPT_CACHE=0 should spawn claude");
  await fs.rm(fake.log);

  // A corrupt cache entry falls back to live capture and rewrites valid JSON.
  const entries = (await fs.readdir(cacheDir)).filter((f) => f.endsWith(".json"));
  assert.equal(entries.length, 1);
  await fs.writeFile(join(cacheDir, entries[0]!), "{not valid json", "utf8");
  const recovered = await captureClaudeCodePrompt({ model: "claude-haiku-5-5", cwd: fake.cwd, env, cacheDir });
  assert.deepEqual(recovered, first);
  assert.ok(await fs.stat(fake.log).catch(() => undefined), "corrupt cache should trigger live recapture");
  await fs.rm(fake.log);

  // Updating the executable (size/mtime change) invalidates the cache key.
  await fs.appendFile(fake.executable, "\n// upgraded\n", "utf8");
  await captureClaudeCodePrompt({ model: "claude-haiku-5-5", cwd: fake.cwd, env, cacheDir });
  assert.ok(await fs.stat(fake.log).catch(() => undefined), "upgraded binary should invalidate cache");
});

test("direct Claude models get Claude Code's tools and prompt, and need Claude Code", async (t) => {
  const fake = await fakeClaude(t, "capture");
  const previous = { command: process.env.PI_CLAUDE_CODE_COMMAND, tools: process.env.PI_CLAUDE_CODE_TOOLS };
  process.env.PI_CLAUDE_CODE_COMMAND = fake.executable;
  delete process.env.PI_CLAUDE_CODE_TOOLS;
  t.after(() => {
    if (previous.command === undefined) delete process.env.PI_CLAUDE_CODE_COMMAND;
    else process.env.PI_CLAUDE_CODE_COMMAND = previous.command;
    if (previous.tools !== undefined) process.env.PI_CLAUDE_CODE_TOOLS = previous.tools;
  });

  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  let active = ["read", "bash", "edit", "write", "grep"];
  const notes: string[] = [];
  const pi = {
    registerProvider() {},
    registerCommand() {},
    registerTool() {},
    on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => (active = [...names]),
    sendMessage() {},
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    getSettings: () => ({}),
  };
  claudeCodeExtension(pi as never);
  const emit = async (name: string, event: any, ctx: any) => {
    const results = [];
    for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
    return results;
  };
  const model = { provider: "github-copilot", api: "anthropic-messages", id: "claude-haiku-5.5" };
  const ctx = { model, cwd: fake.cwd, hasUI: true, ui: { notify: (text: string) => notes.push(text) } };

  await emit("session_start", {}, ctx);
  assert.deepEqual(active.sort(), [...CLAUDE_CODE_ACTIVE_TOOL_NAMES].sort());
  assert.deepEqual(await emit("input", { text: "hi" }, ctx), [{ action: "continue" }, { action: "continue" }]);

  const request = {
    model: "claude-haiku-5.5",
    system: [{ type: "text", text: "Pi's prompt" }],
    tools: [{ name: "Read", description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Read, input_schema: { type: "object" } }],
    messages: [{ role: "user", content: "hi" }],
  };
  const [rewritten] = (await emit("before_provider_request", { payload: request }, ctx)) as any[];
  assert.deepEqual(rewritten.system.map((block: any) => block.text), [
    "You are Claude Code.",
    "Harness rules",
    `# Environment\ncwd ${fake.cwd}`,
    "Pi's prompt",
  ]);
  assert.equal(rewritten.tools[0].description, "CC Read");

  // A turn that bypasses `input` (e.g. slash command or background steer) still gets captured definitions in before_agent_start.
  const registeredInHook = new Map<string, any>();
  const pi2 = {
    ...pi,
    registerTool: (def: any) => registeredInHook.set(def.name, def),
    on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers2.set(name, [...(handlers2.get(name) ?? []), handler]),
  };
  const handlers2 = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  claudeCodeExtension(pi2 as never);
  const emit2 = async (name: string, event: any, c: any) => {
    for (const handler of handlers2.get(name) ?? []) await handler(event, c);
  };
  await emit2("session_start", {}, ctx);
  await emit2("before_agent_start", { systemPromptOptions: { skills: [], sections: {}, contextFiles: [] } }, ctx);
  assert.equal(registeredInHook.get("Read")?.description, "CC Read");

  // Compaction and summaries (no tools) keep Pi's own request.
  const summary = { ...request, tools: [] };
  assert.deepEqual(await emit("before_provider_request", { payload: summary }, ctx), [undefined]);

  // Bedrock Converse & OpenRouter OpenAI Completions Claude models get Claude Code's prompt
  // and tool definitions through `context_with_system` (leaving `before_provider_request` alone).
  for (const nonAnthropicModel of [
    { provider: "amazon-bedrock", api: "bedrock-converse-stream", id: "us.anthropic.claude-sonnet-5-5-v1:0" },
    { provider: "openrouter", api: "openai-completions", id: "anthropic/claude-opus-5.5:batch" },
  ]) {
    const altCtx = { ...ctx, model: nonAnthropicModel };
    await emit("model_select", {}, altCtx);
    assert.deepEqual(active.sort(), [...CLAUDE_CODE_ACTIVE_TOOL_NAMES].sort());
    assert.deepEqual(await emit("input", { text: "hi" }, altCtx), [{ action: "continue" }, { action: "continue" }]);
    assert.deepEqual(await emit("before_provider_request", { payload: request }, altCtx), [undefined]);
    const transcript = [
      {
        role: "system",
        content: "",
        sections: { preamble: "Pi's prompt" },
        toolsAdded: [{ name: "Read", description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Read, parameters: { type: "object" } }],
        timestamp: 0,
      },
      { role: "user", content: "hi", timestamp: 1 },
    ];
    const [ctxResult] = (await emit("context_with_system", { messages: transcript }, altCtx)) as any[];
    assert.ok(ctxResult?.messages);
    const rendered = getSystemMessageText(ctxResult.messages[0]);
    assert.match(rendered, /^You are Claude Code./u);
    assert.ok(rendered.includes(`# Environment\ncwd ${fake.cwd}`));
    assert.ok(rendered.endsWith("Pi's prompt"));
    assert.equal(ctxResult.messages[0].toolsAdded[0].description, "CC Read");
  }

  // Another provider's non-Claude model: Pi's tools come back, requests stay untouched.
  const gpt = { ...ctx, model: { provider: "openai", api: "openai-responses", id: "gpt-6.1" } };
  await emit("model_select", {}, gpt);
  assert.deepEqual(active.sort(), ["bash", "edit", "grep", "read", "write"]);
  assert.deepEqual(await emit("before_provider_request", { payload: request }, gpt), [undefined]);
  assert.deepEqual(await emit("context_with_system", { messages: [] }, gpt), [undefined]);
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

test("a direct Claude model refuses the turn while Claude Code isn't logged in", async (t) => {
  const fake = await fakeClaude(t, "logged-out");
  const previous = process.env.PI_CLAUDE_CODE_COMMAND;
  process.env.PI_CLAUDE_CODE_COMMAND = fake.executable;
  t.after(() => (previous === undefined ? delete process.env.PI_CLAUDE_CODE_COMMAND : (process.env.PI_CLAUDE_CODE_COMMAND = previous)));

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
    model: { provider: "my-gateway", api: "anthropic-messages", id: "claude-opus-5-5" },
    cwd: fake.cwd,
    hasUI: true,
    ui: { notify: (text: string) => notes.push(text) },
  };
  const results = [];
  for (const handler of handlers.get("input") ?? []) results.push(await handler({ text: "hi" }, ctx));
  assert.deepEqual(results[0], { action: "handled" });
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /needs Claude Code installed and logged in/u);
  assert.match(notes[0]!, /not logged in/u);
});
