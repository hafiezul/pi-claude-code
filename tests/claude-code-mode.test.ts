import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeClaudeProcesses, replacesSystemPrompt, workerSettings } from "../src/claude-cli.ts";
import {
  findImports,
  hasPathsFrontmatter,
  launchInstructionFiles,
  matchesRulePaths,
  parsePathsFrontmatter,
  pathScopedRuleFiles,
  stripBlockComments,
  subfolderInstructionFiles,
  subfolderInstructionText,
  subfoldersToFile,
} from "../src/claude-md.ts";
import claudeCodeExtension from "../src/index.ts";
import { orderContextFiles, planActiveTools, skillsSection, SUBFOLDER_INSTRUCTIONS_MESSAGE, type ModeState } from "../src/claude-mode.ts";
import {
  CLAUDE_CODE_TOOL_NAMES,
  CLAUDE_CODE_DEFERRED_TOOL_NAMES,
  CLAUDE_CODE_DIRECT_EXTRA_TOOLS,
  CLAUDE_CODE_LEAN_DEFERRED_TOOL_NAMES,
  LEAN_DEFERRED_SECTION,
  CLAUDE_CODE_INTERACTIVE_TOOL_NAMES,
  CLAUDE_CODE_TOOL_DESCRIPTIONS,
  hasCapturedDefinition,
  isClaudeCodeTool,
  rememberClaudeCodeDescription,
} from "../src/claude-tools/names.ts";
import {
  bashTimeoutSeconds,
  claudeBashTool,
  claudeEditTool,
  claudeReadTool,
  numberLines,
  readWithinLimit,
  replaceAll,
  resolveToolPath,
} from "../src/claude-tools/core.ts";
import { bindToolRuntime } from "../src/claude-tools/state.ts";
import { CLAUDE_CODE_MODELS } from "../src/model-catalog.ts";
import { streamClaudeCode } from "../src/stream.ts";
import { buildExtraBody, prepareFrames } from "../src/transcript.ts";

async function tempDir(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-mode-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// ---------------------------------------------------------------- worker settings

test("worker settings stay unchanged without Claude Code tools", () => {
  assert.deepEqual(workerSettings({ tools: [] }, []), { env: { CLAUDE_CODE_EXTRA_BODY: '{"tools":[]}' } });
});

test("worker settings deny every Claude Code tool call twice over", () => {
  const settings = workerSettings({}, ["Read", "Edit", "Write", "Bash"]) as {
    permissions: { deny: string[] };
    hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }> };
  };
  // Scoped rules keep the tools declared to the model but deny every call.
  // Claude Code matches Edit, Write and NotebookEdit under Edit(path), so they deduplicate to Edit(//**).
  assert.deepEqual(settings.permissions.deny, ["Read(//**)", "Edit(//**)", "Bash(**)"]);
  assert.deepEqual(
    (workerSettings({}, ["Write", "NotebookEdit"]) as { permissions: { deny: string[] } }).permissions.deny,
    ["Edit(//**)"],
  );
  const hook = settings.hooks.PreToolUse[0]!;
  assert.equal(hook.matcher, "*");
  const printed = /^printf '%s' '(.*)'$/u.exec(hook.hooks[0]!.command)?.[1];
  assert.ok(printed && !printed.includes("'"), "the denial must survive single-quoted shell");
  assert.equal(JSON.parse(printed!).hookSpecificOutput.permissionDecision, "deny");
  assert.deepEqual(
    (workerSettings({}, ["WebFetch", "Glob", "Grep", "Monitor", "TaskStop"]) as { permissions: { deny: string[] } }).permissions.deny,
    ["WebFetch(domain:*)", "Read(//**)", "Grep(//**)", "Monitor(**)"],
  );
  assert.throws(() => workerSettings({}, ["UnknownTool"]), /No deny rule/u);
});

// ---------------------------------------------------------------- provider side

test("recognizes only this extension's Claude Code tools", () => {
  assert.equal(isClaudeCodeTool({ name: "Read", description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Read }), true);
  assert.equal(isClaudeCodeTool({ name: "Read", description: "Another extension's Read" }), false);
  assert.equal(isClaudeCodeTool({ name: "read", description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Read }), false);
});

test("replays Claude Code tool calls under their own names", () => {
  const frames = prepareFrames(
    [
      { role: "user", content: "go", timestamp: 0 },
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "t1", name: "Read", arguments: { file_path: "/a" } },
          { type: "toolCall", id: "t2", name: "todo", arguments: {} },
        ],
        api: "other",
        provider: "other",
        model: "other",
        usage: {} as never,
        stopReason: "toolUse",
        timestamp: 0,
      },
      { role: "toolResult", toolCallId: "t1", toolName: "Read", content: [{ type: "text", text: "1\tx" }], isError: false, timestamp: 0 },
      { role: "toolResult", toolCallId: "t2", toolName: "todo", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 0 },
    ] as never,
    new Set(["Read"]),
  );
  const names = (frames[1]!.message.content as Array<{ name: string }>).map((block) => block.name);
  assert.deepEqual(names, ["Read", "mcp__pi__todo"]);
});

test("leaves the tool list to Claude Code when its own tools are declared", () => {
  assert.equal("tools" in buildExtraBody("claude-opus-5-5", undefined), false);
  assert.deepEqual(buildExtraBody("claude-opus-5-5", []).tools, []);
});

test("launches Claude Code with its own tools declared and blocked", async (t) => {
  const root = await tempDir(t);
  const record = join(root, "launch.json");
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
import { ask, remember } from ${JSON.stringify(new URL("./fake-claude.mjs", import.meta.url).href)};
import {execFileSync} from "node:child_process";
import {readFileSync, writeFileSync} from "node:fs";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const mcp = JSON.parse(arg("--mcp-config")).mcpServers.pi;
const listTools = () => JSON.parse(execFileSync(mcp.command, mcp.args, {
  input: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/list"}) + "\\n",
  encoding: "utf8", env: {...process.env, ...mcp.env},
})).result.tools.map(t => t.name);
writeFileSync(${JSON.stringify(record)}, JSON.stringify({
  tools: arg("--tools"),
  promptFlag: process.argv.find(a => a.endsWith("system-prompt-file")),
  settings: JSON.parse(readFileSync(arg("--settings"), "utf8")),
  manifest: mcp && listTools(),
}));
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") {
    console.log(JSON.stringify({type: "control_response", response: {subtype: "success", request_id: frame.request_id, response: {models: []}}}));
    continue;
  }
  remember(frame);
  if (frame.type !== "user") continue;
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  const content = [{type: "tool_use", id: "toolu_1", name: "Read", input: {file_path: "/tmp/x"}}];
  await ask({id: "m1", role: "assistant", content, stop_reason: "tool_use", usage});
  console.log(JSON.stringify({type: "result", subtype: "error_max_turns", is_error: true, usage}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);
  t.after(() => closeClaudeProcesses());

  const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
  const tools = [
    { name: "Read", description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Read, parameters: { type: "object", properties: {} } },
    { name: "Bash", description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Bash, parameters: { type: "object", properties: {} } },
    { name: "todo", description: "Track tasks", parameters: { type: "object", properties: {} } },
  ];
  const stream = streamClaudeCode(
    model,
    {
      messages: [
        { role: "system", content: "system", toolsAdded: tools, timestamp: 0 },
        { role: "user", content: [{ type: "text", text: "read it" }], timestamp: 0 },
      ],
    } as never,
    { env: { PI_CLAUDE_CODE_COMMAND: executable, PI_CLAUDE_CODE_TOOLS: "full" }, timeoutMs: 5_000, cacheRetention: "none" } as never,
  );
  const message = await stream.result();
  assert.equal(message.stopReason, "toolUse", message.errorMessage);
  assert.deepEqual(
    message.content.map((block) => (block.type === "toolCall" ? block.name : block.type)),
    ["Read"],
  );

  const launch = JSON.parse(await readFile(record, "utf8"));
  assert.equal(launch.tools, "Read,Bash");
  // The full setup: Claude Code's own system prompt stays, with Pi's after it.
  assert.equal(launch.promptFlag, "--append-system-prompt-file");
  // This request keeps Claude Code's tool list, so a server has to declare Pi's tools in it.
  assert.deepEqual(launch.manifest, ["todo"]);
  assert.deepEqual(launch.settings.permissions.deny, ["Read(//**)", "Bash(**)"]);
  assert.equal("tools" in JSON.parse(launch.settings.env.CLAUDE_CODE_EXTRA_BODY), false);
  assert.ok(launch.settings.hooks.PreToolUse.length);

  // The default: Pi's prompt replaces Claude Code's.
  const replaced = streamClaudeCode(
    model,
    { messages: [{ role: "system", content: "system", timestamp: 0 }, { role: "user", content: "hi", timestamp: 0 }] } as never,
    {
      env: { PI_CLAUDE_CODE_COMMAND: executable },
      timeoutMs: 5_000,
      cacheRetention: "none",
    } as never,
  );
  await replaced.result();
  const second = JSON.parse(await readFile(record, "utf8"));
  assert.equal(second.promptFlag, "--system-prompt-file");
  assert.equal(second.tools, "");
  assert.equal(second.manifest, undefined, "a request with its own tool list needs no server");
  assert.equal(second.settings.permissions, undefined);
});

// ---------------------------------------------------------------- Pi-side tools

test("numbers lines like cat -n, and pages files that are too long", () => {
  assert.equal(numberLines("a\r\nb\n").text, "1\ta\n2\tb\n3\t");
  const part = numberLines("a\nb\nc\nd", { offset: 2, limit: 2 });
  assert.throws(() => numberLines("a", { offset: 5 }), /past the end/u);
  assert.equal(part.text, "2\tb\n3\tc", "no note about what Claude left out itself");

  // Longer than 25,000 tokens: the first page, or an excerpt when the lines are too long for pages.
  const page = readWithinLimit(Array.from({ length: 3_000 }, () => "x".repeat(70)).join("\n"), "/f", {});
  assert.equal(page.lastLine, 1_197);
  assert.match(page.text, /\n\n\[Truncated: PARTIAL view — \/f: showing lines 1-1197 of 3000 total \(53250 tokens, cap 25000\)\. Call Read with offset=1198 limit=1197/u);
  assert.match(readWithinLimit("y".repeat(150_000), "/f", {}).text, /showing the first 85000 of 150000 characters/u);
  assert.throws(() => readWithinLimit("z\n".repeat(90_000), "/f", { offset: 2 }), /That count is for the range asked for\. With this offset, set limit to 42500 or less/u);
  assert.equal(readWithinLimit("x".repeat(3_000), "/f", {}).text.length, 3_002, "long lines aren't cut");
});

test("maps Claude Code's parameters to Pi's", () => {
  assert.equal(bashTimeoutSeconds(undefined), 120);
  assert.equal(bashTimeoutSeconds(1_500), 2);
  assert.equal(bashTimeoutSeconds(9_999_999), 600);
  assert.equal(resolveToolPath("/work", "src/a.ts"), "/work/src/a.ts");
  assert.equal(resolveToolPath("/work", "/abs"), "/abs");
  assert.deepEqual(replaceAll("a-a-a", "a", "b"), { content: "b-b-b", count: 3 });
  assert.throws(() => replaceAll("abc", "z", "y"), /not found/u);
});

test("runs Read, Edit and Bash with Claude Code's parameters", async (t) => {
  const root = await tempDir(t);
  const file = join(root, "notes.txt");
  await writeFile(file, "one\ntwo\none\n", "utf8");
  const ctx = { cwd: root, sessionManager: { getSessionId: () => "test-session", getSessionFile: () => undefined, getSessionDir: () => undefined } } as never;
  const text = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((block) => block.text ?? "").join("");

  assert.equal(text(await claudeReadTool.execute("1", { file_path: "notes.txt", limit: 1 }, undefined, undefined, ctx)), "1\tone");
  await assert.rejects(claudeReadTool.execute("2", { file_path: "missing.txt" }, undefined, undefined, ctx), /does not exist/u);

  await claudeEditTool.execute("3", { file_path: file, old_string: "one", new_string: "1", replace_all: true }, undefined, undefined, ctx);
  assert.equal(await readFile(file, "utf8"), "1\ntwo\n1\n");
  await claudeEditTool.execute("4", { file_path: file, old_string: "two", new_string: "2" }, undefined, undefined, ctx);
  assert.equal(await readFile(file, "utf8"), "1\n2\n1\n");
  await claudeEditTool.execute("5", { file_path: join(root, "new.txt"), old_string: "", new_string: "fresh" }, undefined, undefined, ctx);
  assert.equal(await readFile(join(root, "new.txt"), "utf8"), "fresh");

  if (process.platform !== "win32") {
    const result = await claudeBashTool.execute("6", { command: "printf hi", timeout: 5_000 }, undefined, undefined, ctx);
    assert.match(text(result), /hi/u);
  }
  if (process.platform !== "win32") {
    // Wait for its notice: a late one would reach the Pi of a later test.
    const finished = new Promise<void>((done) => bindToolRuntime({ sendMessage: () => done(), appendEntry() {} } as never));
    const bg = await claudeBashTool.execute("7", { command: "printf bg", run_in_background: true }, undefined, undefined, ctx);
    assert.match(text(bg), /Command running in background with ID:/u);
    await finished;
  }
});

// ---------------------------------------------------------------- mode switching

test("swaps Pi's core tools for Claude Code's and back", () => {
  const state: ModeState = { on: false, removed: [] };
  const on = planActiveTools(["read", "bash", "edit", "write", "grep", "find", "ls", "todo"], state, true, { platform: "linux" });
  const interactive: readonly string[] = CLAUDE_CODE_INTERACTIVE_TOOL_NAMES;
  assert.deepEqual(on.sort(), [...CLAUDE_CODE_TOOL_NAMES.filter((name) => !interactive.includes(name) && name !== "Workflow"), "todo"].sort());
  // Plan mode and questions come with someone who can answer.
  const answered = planActiveTools(["read", "bash"], { on: false, removed: [] }, true, { platform: "linux", interactive: true });
  for (const name of interactive) assert.ok(answered.includes(name), name);
  // Workflow comes when Claude Code offers it with this plan and these settings.
  assert.ok(planActiveTools(["read", "bash"], { on: false, removed: [] }, true, { platform: "linux", workflows: true }).includes("Workflow"));
  const off = planActiveTools(on, state, false, { platform: "linux" });
  assert.deepEqual(off.sort(), ["bash", "edit", "find", "grep", "ls", "read", "todo", "write"].sort());

  // Without bash active, extra Claude Code tools aren't forced on; grep/find still map 1:1 to Grep/Glob.
  const readOnly = planActiveTools(["read", "grep", "find", "ls"], { on: false, removed: [] }, true, { platform: "win32" });
  assert.deepEqual(readOnly.sort(), ["Glob", "Grep", "Read"]);

  // A selection that still holds Claude Code's tools from an earlier session.
  const persisted = planActiveTools(["Read", "Bash", "todo"], { on: false, removed: [] }, false);
  assert.deepEqual(persisted.sort(), ["bash", "read", "todo"]);

  // A user who turned bash off doesn't get Bash.
  assert.deepEqual(planActiveTools(["read"], { on: false, removed: [] }, true).sort(), ["Read"]);

  // Codemode stays; non-deferred Claude Code tools take the place of Pi's next to it,
  // while deferred tools stay callable via codemode's claude_code namespace.
  const withCodemode: ModeState = { on: false, removed: [] };
  const swapped = planActiveTools(["codemode", "read", "bash", "grep"], withCodemode, true, { platform: "linux" });
  assert.deepEqual(swapped.sort(), ["Bash", "Glob", "Grep", "Read", ...CLAUDE_CODE_DIRECT_EXTRA_TOOLS, "codemode"].sort());
  for (const deferred of CLAUDE_CODE_DEFERRED_TOOL_NAMES) assert.equal(swapped.includes(deferred), false);
  assert.deepEqual(planActiveTools(swapped, withCodemode, false, { platform: "linux" }).sort(), ["bash", "codemode", "grep", "read"]);
});

// ---------------------------------------------------------------- CLAUDE.md

test("parses imports, comments and path-scoped rules", () => {
  assert.deepEqual(findImports("See @README.md and `@skip.md`\n```\n@fenced.md\n```\n- @docs/a\\ b.md, @~/x.md"), [
    "README.md",
    "docs/a b.md",
    "~/x.md",
  ]);
  assert.deepEqual(findImports("email me@example.com or @someone"), []);
  assert.equal(stripBlockComments("a\n<!-- note -->\nb\n```\n<!-- kept -->\n```"), "a\nb\n```\n<!-- kept -->\n```");
  assert.equal(hasPathsFrontmatter("---\npaths:\n  - src/**\n---\nbody"), true);
  assert.equal(hasPathsFrontmatter("---\ntitle: x\n---\nbody"), false);
  assert.deepEqual(parsePathsFrontmatter('---\npaths:\n  - "src/**/*.ts"\n  - "!src/**/*.test.ts"\n---\nbody'), [
    "src/**/*.ts",
    "!src/**/*.test.ts",
  ]);
  assert.deepEqual(parsePathsFrontmatter('---\npaths: ["api/*.{ts,js}", "lib/**"]\n---\nbody'), [
    "api/*.{ts,js}",
    "lib/**",
  ]);
  assert.equal(matchesRulePaths("src/a.ts", ["src/**/*.ts", "!src/**/*.test.ts"]), true);
  assert.equal(matchesRulePaths("src/a.test.ts", ["src/**/*.ts", "!src/**/*.test.ts"]), false);
  assert.equal(matchesRulePaths("api/v1.ts", ["api/*.{ts,js}"]), true);
});

test("loads Claude Code's launch files that Pi skips, in Claude Code's order", async (t) => {
  const root = await tempDir(t);
  const config = join(root, "config");
  const repo = join(root, "repo");
  const cwd = join(repo, "app");
  await mkdir(join(config, "rules"), { recursive: true });
  await mkdir(join(cwd, ".claude", "rules"), { recursive: true });
  await mkdir(join(repo, "docs"), { recursive: true });
  await writeFile(join(config, "CLAUDE.md"), "user prefs", "utf8");
  await writeFile(join(config, "rules", "style.md"), "user rule", "utf8");
  await writeFile(join(repo, "CLAUDE.md"), "repo rules @docs/guide.md @../outside.md", "utf8");
  await writeFile(join(repo, "docs", "guide.md"), "guide", "utf8");
  await writeFile(join(root, "outside.md"), "should not load", "utf8");
  await writeFile(join(cwd, "CLAUDE.md"), "app rules (Pi loads this one)", "utf8");
  await writeFile(join(cwd, "CLAUDE.local.md"), "<!-- private -->\nlocal notes", "utf8");
  await writeFile(join(cwd, ".claude", "CLAUDE.md"), "dot claude", "utf8");
  await writeFile(join(cwd, ".claude", "rules", "always.md"), "always rule", "utf8");
  await writeFile(join(cwd, ".claude", "rules", "scoped.md"), "---\npaths:\n  - src/**\n---\nscoped", "utf8");

  const files = await launchInstructionFiles({
    cwd,
    alreadyLoaded: [join(cwd, "CLAUDE.md")],
    configDir: config,
    managedPolicy: join(root, "no-policy.md"),
  });
  assert.deepEqual(
    files.map((file) => [file.path.slice(root.length + 1), file.content]),
    [
      ["config/CLAUDE.md", "user prefs"],
      ["config/rules/style.md", "user rule"],
      ["repo/CLAUDE.md", "repo rules @docs/guide.md @../outside.md"],
      ["repo/docs/guide.md", "guide"],
      ["repo/app/.claude/CLAUDE.md", "dot claude"],
      ["repo/app/.claude/rules/always.md", "always rule"],
      ["repo/app/CLAUDE.local.md", "local notes"],
    ],
  );

  const piFiles = [
    { path: join(root, "pi-agent", "AGENTS.md"), content: "pi global" },
    { path: join(cwd, "CLAUDE.md"), content: "app" },
  ];
  const ordered = orderContextFiles(cwd, piFiles, files, config).map((file) => file.path.slice(root.length + 1));
  assert.deepEqual(ordered, [
    "pi-agent/AGENTS.md",
    "config/CLAUDE.md",
    "config/rules/style.md",
    "repo/CLAUDE.md",
    "repo/docs/guide.md",
    "repo/app/CLAUDE.md",
    "repo/app/.claude/CLAUDE.md",
    "repo/app/.claude/rules/always.md",
    "repo/app/CLAUDE.local.md",
  ]);
});

test("loads a subfolder's CLAUDE.md once a file there is used", async (t) => {
  const root = await tempDir(t);
  await mkdir(join(root, "api", "tests"), { recursive: true });
  await writeFile(join(root, "api", "CLAUDE.md"), "api rules", "utf8");
  await writeFile(join(root, "api", "tests", "CLAUDE.local.md"), "test notes", "utf8");
  assert.deepEqual(subfoldersToFile(root, "api/tests/a.ts"), [join(root, "api"), join(root, "api", "tests")]);
  assert.deepEqual(subfoldersToFile(root, "a.ts"), []);
  assert.deepEqual(subfoldersToFile(root, "/elsewhere/a.ts"), []);

  const loaded = new Set<string>();
  const first = await subfolderInstructionFiles(root, join(root, "api", "tests", "a.ts"), loaded);
  assert.deepEqual(first.map((file) => file.content), ["api rules", "test notes"]);
  assert.deepEqual(await subfolderInstructionFiles(root, join(root, "api", "b.ts"), loaded), []);
  assert.equal(
    subfolderInstructionText([{ path: "/p/api/CLAUDE.md", content: "api rules" }]),
    "<system-reminder>\nContents of /p/api/CLAUDE.md:\n\napi rules\n</system-reminder>",
  );
});

// ---------------------------------------------------------------- extension wiring

interface FakePi {
  handlers: Map<string, Array<(event: any, ctx: any) => unknown>>;
  tools: string[];
  active: string[];
  sent: Array<{ message: any; options: any }>;
  /** Registered tools by name, the latest registration winning. */
  definitions?: Map<string, any>;
  settings?: any;
  pi: any;
}

function fakePi(): FakePi {
  const fake: FakePi = { handlers: new Map(), tools: [], active: [], sent: [], definitions: new Map(), settings: {}, pi: undefined };
  fake.pi = {
    registerProvider() {},
    registerCommand() {},
    registerTool: (tool: { name: string }) => {
      if (!fake.definitions!.has(tool.name)) fake.tools.push(tool.name);
      fake.definitions!.set(tool.name, tool);
    },
    on: (name: string, handler: (event: any, ctx: any) => unknown) =>
      fake.handlers.set(name, [...(fake.handlers.get(name) ?? []), handler]),
    getActiveTools: () => [...fake.active],
    setActiveTools: (names: string[]) => (fake.active = [...names]),
    sendMessage: (message: any, options: any) => fake.sent.push({ message, options }),
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    getSettings: () => fake.settings,
  };
  return fake;
}

async function emit(fake: FakePi, name: string, event: any, ctx: any): Promise<unknown[]> {
  const results = [];
  for (const handler of fake.handlers.get(name) ?? []) results.push(await handler(event, ctx));
  return results;
}

test("PI_CLAUDE_CODE_TOOLS=0 still switches a session back from Claude Code's tools", async (t) => {
  const previous = process.env.PI_CLAUDE_CODE_TOOLS;
  process.env.PI_CLAUDE_CODE_TOOLS = "0";
  t.after(() => (previous === undefined ? delete process.env.PI_CLAUDE_CODE_TOOLS : (process.env.PI_CLAUDE_CODE_TOOLS = previous)));
  const fake = fakePi();
  claudeCodeExtension(fake.pi);
  assert.deepEqual(fake.tools.sort(), [...CLAUDE_CODE_TOOL_NAMES].sort());
  // A resumed session that used Claude Code mode.
  fake.active = ["Read", "Bash", "Edit", "Write", "todo"];
  await emit(fake, "session_start", {}, { model: { provider: "claude-code", id: "claude-opus-5-5" } });
  assert.deepEqual(fake.active.sort(), ["bash", "edit", "read", "todo", "write"]);
});

test("keeps skills listed and sends subfolder instructions as a reminder", async (t) => {
  const root = await tempDir(t);
  await mkdir(join(root, "api"), { recursive: true });
  await writeFile(join(root, "api", "CLAUDE.md"), "api rules", "utf8");
  const previous = process.env.PI_CLAUDE_CODE_TOOLS;
  delete process.env.PI_CLAUDE_CODE_TOOLS;
  t.after(() => (previous === undefined ? undefined : (process.env.PI_CLAUDE_CODE_TOOLS = previous)));
  const fake = fakePi();
  claudeCodeExtension(fake.pi);
  const ctx = { model: { provider: "claude-code", id: "claude-opus-5-5" }, cwd: root, hasUI: false };
  fake.active = ["read", "bash", "edit", "write"];
  await emit(fake, "session_start", {}, ctx);

  const skill = { name: "demo", description: "A demo skill", filePath: join(root, "SKILL.md"), baseDir: root, source: "test" };
  const options = { skills: [skill], sections: {} as Record<string, string>, contextFiles: [] };
  await emit(fake, "before_agent_start", { systemPromptOptions: options }, ctx);
  assert.equal(options.sections.skills, skillsSection([skill] as never));
  assert.match(options.sections.skills!, /Use the Read tool/u);
  assert.match(options.sections.skills!, /<name>demo<\/name>/u);

  const content = [{ type: "text", text: "1\tx" }];
  const results = await emit(
    fake,
    "tool_result",
    { toolName: "Read", input: { file_path: join(root, "api", "a.ts") }, content, isError: false },
    ctx,
  );
  assert.ok(results.every((result: unknown) => result === undefined), "the tool result itself stays unchanged");
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0]!.message.customType, SUBFOLDER_INSTRUCTIONS_MESSAGE);
  assert.match(fake.sent[0]!.message.content, /^<system-reminder>\nContents of .*api\/CLAUDE\.md:\n\napi rules/u);
  assert.equal(fake.sent[0]!.options.deliverAs, "steer");
});

test("under codemode, scripts call Claude Code's tools and Pi's stay off", async (t) => {
  const previous = process.env.PI_CLAUDE_CODE_TOOLS;
  delete process.env.PI_CLAUDE_CODE_TOOLS;
  t.after(() => (previous === undefined ? undefined : (process.env.PI_CLAUDE_CODE_TOOLS = previous)));
  const fake = fakePi();
  claudeCodeExtension(fake.pi);
  const ctx = { model: { provider: "claude-code", id: "claude-opus-5-5" }, cwd: "/", hasUI: false };

  // Ordinary `direct` tools: codemode's `only` mode hides them from Claude like any other
  // tool, and scripts call them. Pi's read/bash are not active, in either codemode mode.
  for (const mode of ["only", "on"]) {
    fake.settings = { codemode: { mode } };
    fake.active = ["codemode", "read", "bash"];
    await emit(fake, "session_start", {}, ctx);
    assert.equal(fake.definitions!.get("Read").exposure, undefined);
    assert.equal(fake.definitions!.get("WebFetch").exposure, "deferred");
    assert.equal(fake.definitions!.get("WebFetch").namespace?.name, "claude_code");
    // Codemode stays as the user set it; the lean profile leaves the rest to scripts.
    assert.deepEqual(fake.active.sort(), ["Bash", "Read", "codemode"]);
    for (const name of CLAUDE_CODE_LEAN_DEFERRED_TOOL_NAMES) {
      assert.equal(fake.definitions!.get(name).exposure, "deferred", name);
      assert.match(fake.definitions!.get(name).namespace.description, new RegExp("\\b" + name + "\\b", "u"));
    }
  }
  // Scripts get Pi's structured bash result from Bash.
  assert.ok(fake.definitions!.get("Bash").outputSchema);
  assert.ok(fake.definitions!.get("Read").outputSchema);

  // Skills name no tool when Read is reachable only from scripts.
  fake.settings = { codemode: { mode: "only" } };
  const skill = { name: "demo", description: "A demo skill", filePath: "/s/SKILL.md", baseDir: "/s", source: "test" };
  const options = { skills: [skill], sections: {} as Record<string, string>, contextFiles: [], hiddenTools: ["Read", "Bash"] };
  await emit(fake, "before_agent_start", { systemPromptOptions: options }, { ...ctx, cwd: "/nonexistent-claude-md-test" });
  assert.match(options.sections.skills!, /Load a skill's file/u);
  assert.doesNotMatch(options.sections.skills!, /Read tool/u);

  // Another provider restores Pi's tools and hides deferred Claude Code tools.
  await emit(fake, "model_select", {}, { ...ctx, model: { provider: "anthropic", id: "x" } });
  assert.deepEqual(fake.active.sort(), ["bash", "codemode", "read"]);
  assert.equal(fake.definitions!.get("WebFetch").exposure, "hidden");
});

test("Claude Code mode and ultrathink apply only to claude-code models", async (t) => {
  const previous = {
    tools: process.env.PI_CLAUDE_CODE_TOOLS,
    command: process.env.PI_CLAUDE_CODE_COMMAND,
  };
  delete process.env.PI_CLAUDE_CODE_TOOLS;
  // The prompt capture fails fast instead of running a real `claude`.
  process.env.PI_CLAUDE_CODE_COMMAND = join(tmpdir(), "no-such-claude");
  t.after(() => {
    for (const [name, value] of [
      ["PI_CLAUDE_CODE_TOOLS", previous.tools],
      ["PI_CLAUDE_CODE_COMMAND", previous.command],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const fake = fakePi();
  let thinking = "medium";
  fake.pi.getThinkingLevel = () => thinking;
  fake.pi.setThinkingLevel = (level: string) => (thinking = level);
  claudeCodeExtension(fake.pi);

  // A Claude model on another provider, even one with mid-conversation effort, stays on normal Pi.
  const anthropic = {
    model: { provider: "anthropic", api: "anthropic-messages", id: "claude-opus-5-5", compat: { supportsMidConvoEffort: true } },
    cwd: "/",
    hasUI: false,
  };
  fake.active = ["read", "bash", "edit", "write"];
  await emit(fake, "session_start", {}, anthropic);
  assert.deepEqual(fake.active.sort(), ["bash", "edit", "read", "write"]);
  assert.ok((await emit(fake, "input", { text: "ultrathink about it" }, anthropic)).every((result: any) => result.action === "continue"));
  assert.equal(thinking, "medium", "ultrathink is left to Pi there");

  // The claude-code provider keeps the whole mode.
  const own = { ...anthropic, model: { provider: "claude-code", api: "claude-code-stream-json", id: "claude-opus-5-5" } };
  await emit(fake, "model_select", {}, own);
  assert.ok(fake.active.includes("Read"));
  await emit(fake, "input", { text: "ultrathink about it" }, own);
  assert.equal(thinking, "xhigh");
  await emit(fake, "agent_end", {}, own);
  assert.equal(thinking, "medium");
});

test("recognises Claude Code's tools after codemode extends their description", () => {
  const description = `${CLAUDE_CODE_TOOL_DESCRIPTIONS.Bash}\n\nCodemode: \`tools.Bash(args)\` resolves to ...`;
  assert.equal(isClaudeCodeTool({ name: "Bash", description }), true);
  assert.equal(isClaudeCodeTool({ name: "Bash", description: "someone else's Bash" }), false);
});

test("tells captured Claude Code definitions from the fallback ones", () => {
  assert.equal(hasCapturedDefinition({ name: "Read", description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Read }), false);
  const captured = "Reads a file from the local filesystem (captured for this test).";
  rememberClaudeCodeDescription("Read", captured);
  assert.equal(hasCapturedDefinition({ name: "Read", description: captured + "\n\nCodemode: ..." }), true);
  // Claude Code sends Workflow only when it is on, so Pi's definition does as well.
  assert.equal(hasCapturedDefinition({ name: "Workflow", description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Workflow }), true);
  assert.equal(hasCapturedDefinition({ name: "todo", description: "x" }), false);
});

test("loads path-scoped rules lazily on matching files, and subfolder .claude/ rules", async (t) => {
  const root = await tempDir(t);
  const config = join(root, "config");
  const repo = join(root, "repo");
  await mkdir(join(repo, ".claude", "rules"), { recursive: true });
  await mkdir(join(repo, "api", ".claude", "rules"), { recursive: true });
  await mkdir(join(config, "rules"), { recursive: true });
  await writeFile(
    join(repo, ".claude", "rules", "ts.md"),
    '---\npaths:\n  - "api/**/*.ts"\n  - "!api/**/*.test.ts"\n---\nUse strict types in API.',
    "utf8",
  );
  await writeFile(join(repo, "api", ".claude", "CLAUDE.md"), "api dot-claude", "utf8");
  await writeFile(join(repo, "api", ".claude", "rules", "always.md"), "api always rule", "utf8");
  await writeFile(join(config, "rules", "json.md"), "---\npaths: *.json\n---\nFormat JSON cleanly.", "utf8");

  // Subfolder .claude/CLAUDE.md and unscoped .claude/rules/ load when entering the subfolder.
  const loadedFolders = new Set<string>();
  const sub = await subfolderInstructionFiles(repo, join(repo, "api", "handler.ts"), loadedFolders);
  assert.deepEqual(sub.map((f) => f.content), ["api dot-claude", "api always rule"]);

  // Path-scoped rules load once per matching file and skip negated / non-matching files.
  const loadedRules = new Set<string>();
  assert.deepEqual(await pathScopedRuleFiles(repo, join(repo, "api", "handler.test.ts"), loadedRules, config), []);
  const matched = await pathScopedRuleFiles(repo, join(repo, "api", "handler.ts"), loadedRules, config);
  assert.deepEqual(matched.map((f) => f.content), ["Use strict types in API."]);
  // Already loaded in this session -> not repeated.
  assert.deepEqual(await pathScopedRuleFiles(repo, join(repo, "api", "other.ts"), loadedRules, config), []);
  // User-level path-scoped rule matches by basename/glob.
  const userMatched = await pathScopedRuleFiles(repo, join(repo, "package.json"), loadedRules, config);
  assert.deepEqual(userMatched.map((f) => f.content), ["Format JSON cleanly."]);

});

test("keeps Claude Code mode active when --exclude-tools blocks a subset (e.g. read-only Explore/Plan subagent)", async (t) => {
  const previous = process.env.PI_CLAUDE_CODE_TOOLS;
  delete process.env.PI_CLAUDE_CODE_TOOLS;
  t.after(() => (previous === undefined ? undefined : (process.env.PI_CLAUDE_CODE_TOOLS = previous)));
  const fake = fakePi();
  const excluded = new Set(["Edit", "Write", "NotebookEdit", "Agent", "edit", "write"]);
  fake.pi.setActiveTools = (names: string[]) => {
    fake.active = names.filter((n) => !excluded.has(n));
  };
  claudeCodeExtension(fake.pi);
  // Pi starts without excluded edit/write; Claude Code mode swaps read/bash/grep/find -> Read/Bash/Grep/Glob
  // and stays ON even though Agent/NotebookEdit were refused by --exclude-tools.
  fake.active = ["read", "bash", "grep", "find", "ls"];
  await emit(fake, "session_start", {}, { model: { provider: "claude-code", id: "claude-opus-5-5" }, cwd: "/", hasUI: false });
  assert.ok(fake.active.includes("Read"));
  assert.ok(fake.active.includes("Bash"));
  assert.ok(fake.active.includes("Grep"));
  assert.ok(fake.active.includes("Glob"));
  assert.ok(!fake.active.includes("Edit"));
  assert.ok(!fake.active.includes("Write"));
  assert.ok(!fake.active.includes("Agent"));
});

test("defers rarely used tools, keeping only Skill as a direct extra", () => {
  assert.deepEqual([...CLAUDE_CODE_DIRECT_EXTRA_TOOLS], ["Skill"]);
  for (const name of ["ScheduleWakeup", "ReportFindings", "ListAgents", "Workflow", "Agent", ...CLAUDE_CODE_INTERACTIVE_TOOL_NAMES] as const) {
    assert.ok((CLAUDE_CODE_DEFERRED_TOOL_NAMES as readonly string[]).includes(name), `expected ${name} deferred`);
  }
  const swapped = planActiveTools(["codemode", "read", "bash", "edit", "write"], { on: false, removed: [] }, true);
  assert.deepEqual(swapped.sort(), ["Bash", "Edit", "Glob", "Grep", "Read", "Skill", "Write", "codemode"]);
  const answered = planActiveTools(["codemode", "read", "bash", "edit", "write"], { on: false, removed: [] }, true, { interactive: true });
  assert.deepEqual(answered.sort(), swapped, "also where someone can answer");

  // Direct-tool overrides (e.g. ReportFindings in a /code-review subagent) activate only that tool.
  const withReview = planActiveTools(["codemode", "read", "bash", "edit", "write"], { on: false, removed: [] }, true, {
    directTools: ["ReportFindings"],
  });
  assert.ok(withReview.includes("ReportFindings"));
  assert.equal(withReview.includes("ScheduleWakeup"), false);
});

test("PI_CLAUDE_CODE_TOOLS=core exposes only Core 6 + Skill and hides overlapping tools", async (t) => {
  const prevTools = process.env.PI_CLAUDE_CODE_TOOLS;
  const prevDirect = process.env.PI_CLAUDE_CODE_DIRECT_TOOLS;
  process.env.PI_CLAUDE_CODE_TOOLS = "core";
  delete process.env.PI_CLAUDE_CODE_DIRECT_TOOLS;
  t.after(() => {
    if (prevTools === undefined) delete process.env.PI_CLAUDE_CODE_TOOLS;
    else process.env.PI_CLAUDE_CODE_TOOLS = prevTools;
    if (prevDirect === undefined) delete process.env.PI_CLAUDE_CODE_DIRECT_TOOLS;
    else process.env.PI_CLAUDE_CODE_DIRECT_TOOLS = prevDirect;
  });

  const registered = new Map<string, any>();
  const fake = fakePi();
  fake.pi.registerTool = (def: any) => {
    registered.set(def.name, def);
  };
  claudeCodeExtension(fake.pi);
  fake.active = ["codemode", "read", "bash", "edit", "write", "grep", "find", "ls"];
  await emit(fake, "session_start", {}, { model: { provider: "claude-code", id: "claude-opus-5-5" }, cwd: "/", hasUI: false });
  assert.deepEqual(fake.active.sort(), ["Bash", "Edit", "Glob", "Grep", "Read", "Skill", "Write", "codemode"]);
  assert.equal(registered.get("WebSearch")?.exposure, "hidden");
  assert.equal(registered.get("ScheduleWakeup")?.exposure, "hidden");

  // PI_CLAUDE_CODE_DIRECT_TOOLS still enables ReportFindings for /code-review subagents under core profile.
  process.env.PI_CLAUDE_CODE_DIRECT_TOOLS = "ReportFindings";
  await emit(fake, "model_select", {}, { model: { provider: "claude-code", id: "claude-opus-5-5" }, cwd: "/", hasUI: false });
  assert.ok(fake.active.includes("ReportFindings"));
  assert.equal(registered.get("ReportFindings")?.exposure, undefined);
  assert.equal(registered.get("WebSearch")?.exposure, "hidden");
});

test("the lean default sends four tools and tool_search, and keeps what tool_search loaded", async (t) => {
  const previous = process.env.PI_CLAUDE_CODE_TOOLS;
  t.after(() => (previous === undefined ? delete process.env.PI_CLAUDE_CODE_TOOLS : (process.env.PI_CLAUDE_CODE_TOOLS = previous)));
  const ctx = { model: { provider: "claude-code", id: "claude-opus-5-6" }, cwd: "/nonexistent-claude-md-test", hasUI: true, ui: { notify() {} } };
  const start = async (setting: string | undefined) => {
    if (setting === undefined) delete process.env.PI_CLAUDE_CODE_TOOLS;
    else process.env.PI_CLAUDE_CODE_TOOLS = setting;
    const fake = fakePi();
    fake.pi.getAllTools = () => [{ name: "tool_search" }, ...fake.definitions!.values()];
    claudeCodeExtension(fake.pi);
    fake.active = ["read", "bash", "edit", "write"];
    await emit(fake, "session_start", {}, ctx);
    const prompt = async () => {
      const options = { skills: [], sections: {} as Record<string, string>, contextFiles: [] };
      await emit(fake, "before_agent_start", { systemPromptOptions: options }, ctx);
      return options.sections;
    };
    return { fake, prompt };
  };

  const { fake, prompt } = await start(undefined);
  assert.deepEqual([...fake.active].sort(), ["Bash", "Edit", "Read", "Write", "tool_search"]);
  const before = await prompt();
  assert.equal(before.claude_deferred_tools, LEAN_DEFERRED_SECTION);
  assert.doesNotMatch(before.claude_output_size!, /Grep/u, "names no tool that isn't there");
  // What this extension adds to the prompt. bench/start-size.ts checks the whole request.
  assert.ok(before.claude_deferred_tools!.length + before.claude_output_size!.length < 2_100);

  // tool_search loads by adding to the active tools. The next turn keeps them, and the prompt.
  fake.active = [...fake.active, "Grep", "Skill"];
  assert.deepEqual(await prompt(), before, "the cached prompt stays the same");
  assert.ok(fake.active.includes("Grep") && fake.active.includes("Skill"));
  // Leaving the provider hides all of them again.
  await emit(fake, "model_select", {}, { ...ctx, model: { provider: "anthropic", id: "x" } });
  assert.deepEqual([...fake.active].sort(), ["bash", "edit", "read", "write"]);

  // One switch brings the earlier setup back.
  const full = await start("full");
  assert.deepEqual([...full.fake.active].sort(), ["Bash", "Edit", "Glob", "Grep", "Read", "Skill", "Write", "tool_search"]);
  assert.equal((await full.prompt()).claude_deferred_tools, undefined);
});

test("replacesSystemPrompt keeps Claude Code's prompt only in the full and core setups unless explicitly overridden", () => {
  assert.equal(replacesSystemPrompt({}), true);
  assert.equal(replacesSystemPrompt({ PI_CLAUDE_CODE_TOOLS: "1" }), true);
  assert.equal(replacesSystemPrompt({ PI_CLAUDE_CODE_TOOLS: "full" }), false);
  assert.equal(replacesSystemPrompt({ PI_CLAUDE_CODE_SYSTEM_PROMPT: "claude" }), false);
  assert.equal(replacesSystemPrompt({ PI_CLAUDE_CODE_TOOLS: "core" }), false);
  assert.equal(replacesSystemPrompt({ PI_CLAUDE_CODE_TOOLS: "0" }), true);
  assert.equal(replacesSystemPrompt({ PI_CLAUDE_CODE_TOOLS: "off" }), true);
  assert.equal(replacesSystemPrompt({ PI_CLAUDE_CODE_TOOLS: "0", PI_CLAUDE_CODE_SYSTEM_PROMPT: "claude" }), false);
  assert.equal(replacesSystemPrompt({ PI_CLAUDE_CODE_TOOLS: "1", PI_CLAUDE_CODE_SYSTEM_PROMPT: "pi" }), true);
});
