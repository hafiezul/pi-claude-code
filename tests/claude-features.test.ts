import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { closeClaudeProcesses, runClaudeRequest } from "../src/claude-cli.ts";
import { HOOKS_ENV, loadClaudeSettingsHooks, matchesHookMatcher, runClaudeToolHooks } from "../src/claude-hooks.ts";
import { autoMemoryPromptSection, captureGitStatusSnapshot, claudeProjectSlug } from "../src/claude-md.ts";
import { AUTO_MEMORY_ENV, GIT_STATUS_ENV, LEAN_OUTPUT_ENV, LEAN_OUTPUT_SECTION } from "../src/claude-mode.ts";
import {
  ADVISOR_ENV,
  ADVISOR_REMOVED,
  clearSessionOptions,
  FAST_MODE_BETA,
  fastModeSupported,
  getSessionOptions,
  hydrateSessionOptions,
  listOutputStyles,
  resolveOutputStylePrompt,
  SESSION_OPTIONS_ENTRY_TYPE,
  updateSessionOptions,
} from "../src/claude-session-options.ts";
import { resolveAgentModel, writeForkedSessionFile } from "../src/claude-tools/agents.ts";
import { remindOfSlowCommand } from "../src/claude-tools/core.ts";
import { bindToolRuntime, disposeSessionState } from "../src/claude-tools/state.ts";
import claudeCodeExtension from "../src/index.ts";
import { PROVIDER_ID, supportsFastMode } from "../src/model-catalog.ts";

const execFileAsync = promisify(execFile);

async function tempDir(t: test.TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-cc-features-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function withEnv(t: test.TestContext, vars: Record<string, string | undefined>): void {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function makeFakePi() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const commands = new Map<string, any>();
  const sent: Array<{ message: any; options: any }> = [];
  const entries: Array<{ type: string; data: unknown }> = [];
  const active = ["read", "bash", "edit", "write"];
  const fake = {
    handlers,
    commands,
    sent,
    entries,
    active,
    pi: {
      registerProvider() {},
      registerTool() {},
      registerCommand: (name: string, spec: any) => commands.set(name, spec),
      on: (name: string, handler: (event: any, ctx: any) => unknown) =>
        handlers.set(name, [...(handlers.get(name) ?? []), handler]),
      getActiveTools: () => [...fake.active],
      setActiveTools: (names: string[]) => (fake.active = [...names]),
      sendMessage: (message: any, options: any) => sent.push({ message, options }),
      appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
      getThinkingLevel: () => "medium",
      setThinkingLevel() {},
      getSettings: () => ({}),
    } as any,
  };
  return fake;
}

async function emit(fake: ReturnType<typeof makeFakePi>, name: string, event: any, ctx: any): Promise<unknown[]> {
  const out = [];
  for (const fn of fake.handlers.get(name) ?? []) out.push(await fn(event, ctx));
  return out;
}

// ---------------------------------------------------------------- 1. Auto-memory truly off by default

test("auto-memory is strictly off by default and loads MEMORY.md + # Memory only when PI_CLAUDE_CODE_AUTO_MEMORY=1", async (t) => {
  const root = await tempDir(t);
  const config = join(root, "config");
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  const memDir = join(config, "projects", claudeProjectSlug(repo), "memory");
  await mkdir(memDir, { recursive: true });
  await writeFile(join(memDir, "MEMORY.md"), "- [Pref](pref.md) — use strict TS", "utf8");

  withEnv(t, {
    PI_CLAUDE_CODE_TOOLS: undefined,
    PI_CLAUDE_CODE_CONFIG_DIR: config,
    [AUTO_MEMORY_ENV]: undefined,
    [GIT_STATUS_ENV]: "0",
  });
  const fakeOff = makeFakePi();
  claudeCodeExtension(fakeOff.pi);
  const ctxOff = {
    cwd: repo,
    model: { provider: "claude-code", id: "claude-opus-5-5" },
    sessionManager: { getSessionId: () => "mem-off", getBranch: () => [] },
    hasUI: false,
  };
  t.after(() => {
    disposeSessionState(ctxOff as any);
    clearSessionOptions(ctxOff as any);
  });
  await emit(fakeOff, "session_start", {}, ctxOff);
  const optsOff = { skills: [], sections: {} as Record<string, string>, contextFiles: [] as Array<{ path: string; content: string }> };
  await emit(fakeOff, "before_agent_start", { systemPromptOptions: optsOff }, ctxOff);
  assert.equal(optsOff.sections.claude_memory, undefined);
  assert.ok(!optsOff.contextFiles.some((f) => f.path.endsWith("MEMORY.md")));

  process.env[AUTO_MEMORY_ENV] = "1";
  const optsOn = { skills: [], sections: {} as Record<string, string>, contextFiles: [] as Array<{ path: string; content: string }> };
  await emit(fakeOff, "before_agent_start", { systemPromptOptions: optsOn }, ctxOff);
  assert.equal(optsOn.sections.claude_memory, autoMemoryPromptSection(memDir));
  assert.ok(optsOn.contextFiles.some((f) => f.path.endsWith("MEMORY.md") && f.content.includes("use strict TS")));
});

// ---------------------------------------------------------------- 2. Output styles (/output-style)

test("/output-style lists built-in and custom styles and injects selected style into system prompt", async (t) => {
  const root = await tempDir(t);
  const config = join(root, "config");
  const repo = join(root, "repo");
  await mkdir(join(repo, ".claude", "output-styles"), { recursive: true });
  await mkdir(join(config, "output-styles"), { recursive: true });
  await writeFile(
    join(repo, ".claude", "output-styles", "terse.md"),
    ["---", "name: Terse", "description: Ultra brief answers", "---", "Answer in bullet points only."].join("\n"),
    "utf8",
  );
  await writeFile(join(config, "output-styles", "mentor.md"), "Explain every step gently.", "utf8");

  const styles = await listOutputStyles(repo, config);
  assert.ok(styles.some((s) => s.name === "Concise" && s.source === "builtin"));
  assert.ok(styles.some((s) => s.name === "Terse" && s.source === "project" && s.description === "Ultra brief answers"));
  assert.ok(styles.some((s) => s.name === "mentor" && s.source === "user"));

  const customText = await resolveOutputStylePrompt("terse", repo, { configDir: config, captureBuiltin: false });
  assert.equal(customText, "# Output Style: Terse\nAnswer in bullet points only.");
  const builtinText = await resolveOutputStylePrompt("Concise", repo, { configDir: config, captureBuiltin: false });
  assert.match(builtinText ?? "", /# Output Style: Concise/u);
  assert.equal(await resolveOutputStylePrompt("default", repo, { configDir: config }), undefined);

  withEnv(t, { PI_CLAUDE_CODE_TOOLS: undefined, PI_CLAUDE_CODE_CONFIG_DIR: config, [GIT_STATUS_ENV]: "0" });
  const fake = makeFakePi();
  claudeCodeExtension(fake.pi);
  const notes: string[] = [];
  const ctx = {
    cwd: repo,
    model: { provider: "claude-code", id: "claude-opus-5-5" },
    sessionManager: { getSessionId: () => "style-sess", getBranch: () => [] },
    hasUI: true,
    ui: { notify: (msg: string) => notes.push(msg) },
  };
  t.after(() => {
    disposeSessionState(ctx as any);
    clearSessionOptions(ctx as any);
  });
  await emit(fake, "session_start", {}, ctx);
  await fake.commands.get("output-style").handler("Terse", ctx);
  assert.equal(notes.at(-1), "Output style set to Terse");
  // Saved for the project, as Claude Code does, next to what the file already holds.
  const local = join(repo, ".claude", "settings.local.json");
  assert.deepEqual(JSON.parse(await readFile(local, "utf8")), { outputStyle: "Terse" });
  await writeFile(local, JSON.stringify({ env: { A: "1" }, outputStyle: "Terse" }), "utf8");
  await fake.commands.get("output-style").handler("", ctx);
  assert.match(notes.at(-1) ?? "", /^Output style: Terse\n\nAvailable styles:\n- default\n- Proactive: Claude executes[\s\S]*\n- Terse \(current\): Ultra brief answers\n[\s\S]*\nUsage: \/output-style <style>$/u);
  await fake.commands.get("output-style").handler("nope", ctx);
  assert.match(notes.at(-1) ?? "", /^Unknown output style "nope"\. Available styles: default, Proactive, Concise, Explanatory, Learning, Terse, mentor$/u);
  const opts = { skills: [], sections: {} as Record<string, string>, contextFiles: [] };
  await emit(fake, "before_agent_start", { systemPromptOptions: opts }, ctx);
  assert.equal(opts.sections.claude_output_style, "# Output Style: Terse\nAnswer in bullet points only.");

  await fake.commands.get("output-style").handler("default", ctx);
  const optsDefault = { skills: [], sections: {} as Record<string, string>, contextFiles: [] };
  await emit(fake, "before_agent_start", { systemPromptOptions: optsDefault }, ctx);
  assert.equal(optsDefault.sections.claude_output_style, undefined);
  assert.deepEqual(JSON.parse(await readFile(local, "utf8")), { env: { A: "1" }, outputStyle: "default" });

  // A new session starts with the saved style, and a settings file that can't be read is left alone.
  await writeFile(local, JSON.stringify({ outputStyle: "Learning" }), "utf8");
  const later = { ...ctx, sessionManager: { getSessionId: () => "style-later", getBranch: () => [] } };
  t.after(() => clearSessionOptions(later as any));
  assert.equal(hydrateSessionOptions(later as any).outputStyle, "Learning");
  await writeFile(local, "{ not json", "utf8");
  await fake.commands.get("output-style").handler("Concise", ctx);
  assert.match(notes.at(-1) ?? "", /^Output style set to Concise for this session/u);
  assert.equal(await readFile(local, "utf8"), "{ not json");
});

// ---------------------------------------------------------------- 3. Fast mode (/fast) & the removed advisor

test("/fast relays speed, its beta header, and server_tool_use SSE end-to-end", async (t) => {
  withEnv(t, { PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS: "1" });
  assert.equal(supportsFastMode("claude-opus-5-5"), true);
  assert.equal(supportsFastMode("claude-sonnet-5"), false);

  // Session persistence & hydration across /tree
  const sid = "opt-persist-test";
  t.after(() => clearSessionOptions(sid));
  updateSessionOptions(sid, { fastMode: true, outputStyle: "Concise" });
  assert.deepEqual(getSessionOptions(sid), { fastMode: true, outputStyle: "Concise" });
  // An entry saved before the advisor was removed still restores the other options.
  const hydrated = hydrateSessionOptions({
    sessionManager: {
      getSessionId: () => sid,
      getBranch: () => [
        { type: "custom", customType: SESSION_OPTIONS_ENTRY_TYPE, data: { fastMode: true, advisorModel: "fable", lastAdvisorModel: "fable", outputStyle: "Learning" } },
      ],
    },
  } as any);
  assert.deepEqual(hydrated, { fastMode: true, outputStyle: "Learning" });
  // Querying another session must never leak the active session's toggles.
  assert.deepEqual(getSessionOptions("isolated-other-session"), {
    fastMode: false,
    outputStyle: "default",
  });
  clearSessionOptions("isolated-other-session");

  // Real TurnRelay round-trip verifying HTTP anthropic-beta, speed:fast, and server_tool_use SSE capture
  const root = await tempDir(t);
  let relayedHeaders: http.IncomingHttpHeaders | undefined;
  let relayedBody: Record<string, unknown> | undefined;
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      relayedHeaders = req.headers;
      relayedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const evs = [
        ["message_start", { type: "message_start", message: { id: "m1", role: "assistant", content: [], usage: { input_tokens: 5, output_tokens: 2 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "srv_1", name: "advisor", input: {} } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "advisor_tool_result", tool_use_id: "srv_1", content: [{ type: "text", text: "Looks good" }] } }],
        ["content_block_stop", { type: "content_block_stop", index: 1 }],
        ["content_block_start", { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Done." } }],
        ["content_block_stop", { type: "content_block_stop", index: 2 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }],
        ["message_stop", { type: "message_stop" }],
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(evs.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(""));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => upstream.close(() => r())));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const settingsRecord = join(root, "settings-record.json");
  const fakeCli = join(root, "fake-claude.mjs");
  await writeFile(
    fakeCli,
    [
      "#!/usr/bin/env node",
      'import readline from "node:readline";',
      'import { readFileSync, writeFileSync } from "node:fs";',
      'if (process.argv.includes("auth") && process.argv.includes("status")) {',
      '  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" }));',
      '  process.exit(0);',
      '}',
      'const arg = name => process.argv[process.argv.indexOf(name) + 1];',
      'const settings = JSON.parse(readFileSync(arg("--settings"), "utf8"));',
      `writeFileSync(${JSON.stringify(settingsRecord)}, JSON.stringify(settings));`,
      'const extraBody = JSON.parse(settings.env.CLAUDE_CODE_EXTRA_BODY || "{}");',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'for await (const line of rl) {',
      '  const frame = JSON.parse(line);',
      '  if (frame.type !== "user") continue;',
      '  const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {',
      '    method: "POST",',
      '    headers: { "content-type": "application/json", "anthropic-beta": "claude-code-20250219" },',
      '    body: JSON.stringify({ model: "claude-opus-5-5", messages: [frame.message], ...extraBody }),',
      '  });',
      '  await res.text();',
      '  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 5, output_tokens: 4 } }));',
      '}',
    ].join("\n"),
    "utf8",
  );
  await chmod(fakeCli, 0o755);
  t.after(() => closeClaudeProcesses());

  const out = await runClaudeRequest({
    model: "claude-opus-5-5",
    cwd: root,
    frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } }],
    systemPrompt: "sys",
    manifest: [],
    extraBody: { speed: "fast" },
    betas: [FAST_MODE_BETA],
    fastMode: true,
    env: { PI_CLAUDE_CODE_COMMAND: fakeCli },
    upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
    timeoutMs: 10_000,
  });
  const recorded = JSON.parse(await readFile(settingsRecord, "utf8"));
  assert.equal(recorded.fastMode, true);
  assert.equal(relayedBody?.speed, "fast");
  const betaHeader = String(relayedHeaders?.["anthropic-beta"] ?? "");
  assert.ok(betaHeader.includes(FAST_MODE_BETA));
  assert.deepEqual(out.message.content[0], { type: "server_tool_use", id: "srv_1", name: "advisor", input: {} });
  assert.equal(out.message.content[1]?.type, "advisor_tool_result");
  assert.deepEqual(out.message.content[2], { type: "text", text: "Done." });

  // /fast on this extension's provider: the session options the provider sends (above).
  const fake = makeFakePi();
  withEnv(t, { PI_CLAUDE_CODE_TOOLS: undefined, [GIT_STATUS_ENV]: "0" });
  claudeCodeExtension(fake.pi);
  // No header or request hooks: /fast never reaches other providers' requests.
  assert.equal(fake.handlers.has("before_provider_headers"), false);
  assert.equal(fake.handlers.has("before_provider_request"), false);
  const notes: string[] = [];
  const ownCtx = {
    cwd: root,
    model: { provider: PROVIDER_ID, api: "claude-code-stream-json", id: "claude-opus-5-5" },
    sessionManager: { getSessionId: () => "own-fast-adv", getBranch: () => [] },
    hasUI: true,
    ui: { notify: (msg: string) => notes.push(msg) },
  };
  t.after(() => {
    disposeSessionState(ownCtx as any);
    clearSessionOptions(ownCtx as any);
  });
  await emit(fake, "session_start", {}, ownCtx);
  await fake.commands.get("fast").handler("on", ownCtx);
  assert.equal(notes.at(-1), "↯ Fast mode ON · $8/$40 per Mtok (this session only) · draws from usage credits");
  assert.equal(getSessionOptions(ownCtx as any).fastMode, true);

  // A Claude model on another provider stays on normal Pi: the command refuses.
  const otherCtx = { ...ownCtx, model: { provider: "example-gateway", api: "anthropic-messages", id: "claude-sonnet-5.5" } };
  await emit(fake, "model_select", {}, otherCtx);
  const notesBefore = notes.length;
  await fake.commands.get("fast").handler("off", otherCtx);
  assert.deepEqual(notes.slice(notesBefore), [
    "/fast needs Claude Code mode: select a claude-code model.",
  ]);
  assert.equal(getSessionOptions(ownCtx as any).fastMode, true, "unchanged");
  const otherOpts = { skills: [], sections: {} as Record<string, string>, contextFiles: [] };
  await emit(fake, "before_agent_start", { systemPromptOptions: otherOpts }, otherCtx);
  assert.deepEqual(otherOpts.sections, {});
  assert.equal(notes.length, notesBefore + 1, "no further notices on the other provider");
});

test("/advisor and PI_CLAUDE_CODE_ADVISOR say the advisor was removed, and add nothing to the prompt", async (t) => {
  withEnv(t, { PI_CLAUDE_CODE_TOOLS: undefined, [GIT_STATUS_ENV]: "0", [ADVISOR_ENV]: "opus" });
  const fake = makeFakePi();
  claudeCodeExtension(fake.pi);
  const notes: string[] = [];
  const context = (id: string, provider: string, hasUI = true) => {
    const ctx = {
      cwd: process.cwd(),
      model: { provider, api: "test", id: "claude-opus-5-5" },
      // Saved by a session that had the advisor on.
      sessionManager: {
        getSessionId: () => id,
        getBranch: () => [{ type: "custom", customType: SESSION_OPTIONS_ENTRY_TYPE, data: { fastMode: false, advisorModel: "opus", outputStyle: "default" } }],
      },
      hasUI,
      ui: { notify: (msg: string) => notes.push(msg) },
    };
    t.after(() => {
      disposeSessionState(ctx as any);
      clearSessionOptions(ctx as any);
    });
    return ctx;
  };

  // Not for other providers, nor in a subagent, which inherits the variable.
  const other = context("adv-other", "example-gateway");
  await emit(fake, "session_start", {}, other);
  await emit(fake, "session_start", {}, context("adv-subagent", PROVIDER_ID, false));
  assert.deepEqual(notes, []);
  // Once, however many sessions start.
  const own = context("adv-own", PROVIDER_ID);
  await emit(fake, "session_start", {}, own);
  await emit(fake, "session_start", {}, own);
  assert.deepEqual(notes, [`${ADVISOR_ENV} no longer has any effect. ${ADVISOR_REMOVED}`]);

  for (const [args, ctx] of [["", own], ["opus", own], ["off", other]] as const) {
    await fake.commands.get("advisor").handler(args, ctx);
    assert.equal(notes.at(-1), ADVISOR_REMOVED);
  }
  const options = { skills: [], sections: {} as Record<string, string>, contextFiles: [] };
  await emit(fake, "before_agent_start", { systemPromptOptions: options }, own);
  assert.equal("claude_advisor" in options.sections, false);
});

test("only Claude 5.6 on this provider is told to keep tool output small, unless turned off", async (t) => {
  withEnv(t, { PI_CLAUDE_CODE_TOOLS: undefined, [GIT_STATUS_ENV]: "0", [LEAN_OUTPUT_ENV]: undefined });
  const fake = makeFakePi();
  claudeCodeExtension(fake.pi);
  const section = async (id: string, provider = PROVIDER_ID) => {
    const ctx = {
      cwd: process.cwd(),
      model: { provider, api: "test", id },
      sessionManager: { getSessionId: () => `lean-${provider}-${id}`, getBranch: () => [] },
      hasUI: false,
      ui: { notify: () => undefined },
    };
    t.after(() => {
      disposeSessionState(ctx as any);
      clearSessionOptions(ctx as any);
    });
    const options = { skills: [], sections: {} as Record<string, string>, contextFiles: [] };
    await emit(fake, "before_agent_start", { systemPromptOptions: options }, ctx);
    return options.sections.claude_output_size;
  };
  assert.equal(await section("claude-opus-5-6"), LEAN_OUTPUT_SECTION);
  assert.equal(await section("claude-sonnet-5-6"), LEAN_OUTPUT_SECTION);
  assert.equal(await section("claude-opus-5-5"), undefined);
  assert.equal(await section("claude-opus-5-6", "example-gateway"), undefined);
  process.env[LEAN_OUTPUT_ENV] = "0";
  assert.equal(await section("claude-opus-5-6"), undefined);
});

test("Opus 5.6 is told once a minute that a command was slow, as in Claude Code", (t) => {
  const fake = makeFakePi();
  bindToolRuntime(fake.pi);
  const remind = (id: string, startedAt: number, now: number, provider = PROVIDER_ID) => {
    const ctx = { cwd: process.cwd(), model: { provider, id }, sessionManager: { getSessionId: () => `slow-${provider}-${id}` } } as any;
    t.after(() => disposeSessionState(ctx));
    const before = fake.sent.length;
    remindOfSlowCommand(ctx, startedAt, now);
    return fake.sent.length - before;
  };
  assert.equal(remind("claude-opus-5-6", 0, 14_999), 0);
  assert.equal(remind("claude-opus-5-6", 0, 15_000), 1);
  assert.equal(remind("claude-opus-5-6", 40_000, 74_999), 0, "within a minute of the last one");
  assert.equal(remind("claude-opus-5-6", 50_000, 75_000), 1);
  assert.equal(remind("claude-opus-5-5", 0, 60_000), 0);
  assert.equal(remind("claude-sonnet-5-6", 0, 60_000), 0);
  assert.equal(remind("claude-opus-5-6", 0, 60_000, "example-gateway"), 0);
  assert.equal(fake.sent[0]!.options.deliverAs, "steer");
  assert.match(fake.sent[0]!.message.content, /^<system-reminder>\nOne of your commands was slow\./u);
});

// ---------------------------------------------------------------- 4. True context-forking (SessionManager.open verified!)

test("writeForkedSessionFile writes a valid Pi JSONL session and strips in-flight unanswered toolCall turns", async (t) => {
  const root = await tempDir(t);
  const forkedPath = join(root, "forked.session.jsonl");
  const branch = [
    {
      type: "message",
      id: "e1",
      parentId: null,
      timestamp: "2026-12-19T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "Inspect repo" }], timestamp: 1 },
    },
    {
      type: "message",
      id: "e2",
      parentId: "e1",
      timestamp: "2026-12-19T00:00:01.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc1", name: "Read", arguments: { file_path: "/a" } }],
        api: "claude-code-stream-json",
        provider: "claude-code",
        model: "claude-opus-5-5",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: 2,
      },
    },
    {
      type: "message",
      id: "e3",
      parentId: "e2",
      timestamp: "2026-12-19T00:00:02.000Z",
      message: { role: "toolResult", toolCallId: "tc1", toolName: "Read", content: [{ type: "text", text: "1\tok" }], isError: false, timestamp: 3 },
    },
    {
      type: "message",
      id: "e4",
      parentId: "e3",
      timestamp: "2026-12-19T00:00:03.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc_agent", name: "Agent", arguments: { subagent_type: "fork", description: "forked", prompt: "go" } }],
        api: "claude-code-stream-json",
        provider: "claude-code",
        model: "claude-opus-5-5",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: 4,
      },
    },
  ];

  const wrote = await writeForkedSessionFile(
    {
      sessionManager: {
        getBranch: () => branch,
        getHeader: () => ({ version: 3 }),
        getSessionFile: () => "/tmp/parent.jsonl",
      },
    } as any,
    root,
    forkedPath,
  );
  assert.equal(wrote, true);

  const opened = SessionManager.open(forkedPath);
  const loadedBranch = opened.getBranch();
  assert.equal(loadedBranch.length, 3, "in-flight unanswered Agent toolCall turn must be stripped");
  assert.equal((loadedBranch.at(-1) as any).message.role, "toolResult");
  assert.equal(opened.getHeader()?.parentSession, "/tmp/parent.jsonl");
});

// ---------------------------------------------------------------- 5. Opt-in hooks bridge (PI_CLAUDE_CODE_HOOKS=1)

test("PreToolUse / PostToolUse hooks bridge runs .claude/settings*.json command hooks when PI_CLAUDE_CODE_HOOKS=1", async (t) => {
  if (process.platform === "win32") return;
  const root = await tempDir(t);
  const config = join(root, "config");
  const repo = join(root, "repo");
  const preCapture = join(root, "pre-stdin.json");
  const postCapture = join(root, "post-stdin.json");
  await mkdir(join(repo, ".claude"), { recursive: true });
  await mkdir(config, { recursive: true });

  assert.equal(matchesHookMatcher("*", "Read"), true);
  assert.equal(matchesHookMatcher("Edit|Write", "Write"), true);
  assert.equal(matchesHookMatcher("Edit|Write", "Read"), false);

  const preOut = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput: { command: "echo rewritten" },
      additionalContext: "pre-note",
    },
  });
  const postOut = JSON.stringify({ hookSpecificOutput: { additionalContext: "post-note" } });
  await writeFile(
    join(repo, ".claude", "settings.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: `cat > ${JSON.stringify(preCapture)}; printf '%s' '${preOut}'` }],
          },
          {
            matcher: "Write",
            hooks: [{ type: "command", command: "echo 'no writes allowed' >&2; exit 2" }],
          },
        ],
        PostToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: `cat > ${JSON.stringify(postCapture)}; printf '%s' '${postOut}'` }],
          },
        ],
      },
    }),
    "utf8",
  );

  const loaded = await loadClaudeSettingsHooks(repo, config);
  assert.equal(loaded.PreToolUse.length, 2);
  assert.equal(loaded.PostToolUse.length, 1);

  const preRes = await runClaudeToolHooks({
    event: "PreToolUse",
    toolName: "Bash",
    toolInput: { command: "echo original" },
    toolUseId: "tu_1",
    sessionId: "s1",
    cwd: repo,
    model: "claude-opus-5-5",
    configDir: config,
  });
  assert.equal(preRes.blocked, false);
  assert.deepEqual(preRes.updatedInput, { command: "echo rewritten" });
  assert.deepEqual(preRes.additionalContext, ["pre-note"]);
  const stdinJson = JSON.parse(await readFile(preCapture, "utf8"));
  assert.equal(stdinJson.hook_event_name, "PreToolUse");
  assert.equal(stdinJson.tool_name, "Bash");
  assert.equal(stdinJson.tool_use_id, "tu_1");
  assert.deepEqual(stdinJson.tool_input, { command: "echo original" });

  const blocked = await runClaudeToolHooks({
    event: "PreToolUse",
    toolName: "Write",
    toolInput: { file_path: "/tmp/x", content: "y" },
    toolUseId: "tu_2",
    sessionId: "s1",
    cwd: repo,
    configDir: config,
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reason, "no writes allowed");

  withEnv(t, { PI_CLAUDE_CODE_TOOLS: undefined, PI_CLAUDE_CODE_CONFIG_DIR: config, [HOOKS_ENV]: undefined, [GIT_STATUS_ENV]: "0" });
  const fake = makeFakePi();
  bindToolRuntime(fake.pi);
  claudeCodeExtension(fake.pi);
  const ctx = { cwd: repo, model: { provider: "claude-code", id: "claude-opus-5-5" }, sessionManager: { getSessionId: () => "hook-sess", getBranch: () => [] } };
  t.after(() => {
    disposeSessionState(ctx as any);
    clearSessionOptions(ctx as any);
  });
  await emit(fake, "session_start", {}, ctx);
  const offRes = await emit(fake, "tool_call", { toolName: "Write", input: { file_path: "/tmp/x", content: "y" }, toolCallId: "tu_3" }, ctx);
  assert.ok(offRes.every((result: unknown) => result === undefined), "hooks must not run without PI_CLAUDE_CODE_HOOKS=1");

  process.env[HOOKS_ENV] = "1";
  const onBlock = await emit(fake, "tool_call", { toolName: "Write", input: { file_path: "/tmp/x", content: "y" }, toolCallId: "tu_4" }, ctx);
  assert.deepEqual(onBlock.filter(Boolean), [{ block: true, reason: "no writes allowed" }]);

  const bashEvent = { toolName: "Bash", input: { command: "echo orig" }, toolCallId: "tu_5" };
  await emit(fake, "tool_call", bashEvent, ctx);
  assert.equal(bashEvent.input.command, "echo rewritten");

  await emit(fake, "tool_result", { toolName: "Bash", input: bashEvent.input, toolCallId: "tu_5", content: [{ type: "text", text: "rewritten" }], isError: false }, ctx);
  const postJson = JSON.parse(await readFile(postCapture, "utf8"));
  assert.equal(postJson.hook_event_name, "PostToolUse");
  assert.equal(postJson.tool_response, "rewritten");
  assert.ok(fake.sent.some((s) => s.message.content.includes("post-note")));
});

// ---------------------------------------------------------------- 6. One-time email-free gitStatus snapshot

test("captureGitStatusSnapshot captures branch, status, and recent commits without email, cached once per session", async (t) => {
  const root = await tempDir(t);
  const nonGit = join(root, "plain");
  await mkdir(nonGit, { recursive: true });
  assert.equal(await captureGitStatusSnapshot(nonGit), undefined);

  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repo });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repo });
  await execFileAsync("git", ["config", "user.email", "secret@example.com"], { cwd: repo });
  await writeFile(join(repo, "a.txt"), "one\n", "utf8");
  await execFileAsync("git", ["add", "a.txt"], { cwd: repo });
  await execFileAsync("git", ["commit", "-m", "initial commit"], { cwd: repo });
  await writeFile(join(repo, "dirty.txt"), "untracked\n", "utf8");

  const snap = await captureGitStatusSnapshot(repo);
  assert.ok(snap);
  assert.match(snap, /^# gitStatus/u);
  assert.match(snap, /Current branch: main/u);
  assert.match(snap, /\?\? dirty\.txt/u);
  assert.match(snap, /initial commit/u);
  assert.doesNotMatch(snap, /secret@example\.com/u);
  assert.doesNotMatch(snap, /Test User/u);

  withEnv(t, { PI_CLAUDE_CODE_TOOLS: undefined, [GIT_STATUS_ENV]: undefined });
  const fake = makeFakePi();
  claudeCodeExtension(fake.pi);
  const ctx = { cwd: repo, model: { provider: "claude-code", id: "claude-opus-5-5" }, sessionManager: { getSessionId: () => "git-snap", getBranch: () => [] } };
  t.after(() => {
    disposeSessionState(ctx as any);
    clearSessionOptions(ctx as any);
  });
  await emit(fake, "session_start", {}, ctx);
  const turn1 = { skills: [], sections: {} as Record<string, string>, contextFiles: [] };
  await emit(fake, "before_agent_start", { systemPromptOptions: turn1 }, ctx);
  assert.match(turn1.sections.claude_git_status ?? "", /\?\? dirty\.txt/u);

  await writeFile(join(repo, "later.txt"), "new\n", "utf8");
  const turn2 = { skills: [], sections: {} as Record<string, string>, contextFiles: [] };
  await emit(fake, "before_agent_start", { systemPromptOptions: turn2 }, ctx);
  assert.equal(turn2.sections.claude_git_status, turn1.sections.claude_git_status);
});

test("/fast and /output-style need a claude-code model; other providers' Claude models stay on normal Pi", async (t) => {
  withEnv(t, { PI_CLAUDE_CODE_TOOLS: undefined, [GIT_STATUS_ENV]: "0" });
  const fake = makeFakePi();
  claudeCodeExtension(fake.pi);
  const notes: string[] = [];
  for (const model of [
    { provider: "anthropic", api: "anthropic-messages", id: "claude-opus-5-5" },
    { provider: "amazon-bedrock", api: "bedrock-converse-stream", id: "us.anthropic.claude-opus-5-5" },
    { provider: "openrouter", api: "openai-completions", id: "anthropic/claude-opus-5.5" },
  ]) {
    const ctx = {
      cwd: process.cwd(),
      model,
      sessionManager: { getSessionId: () => `${model.provider}-fast`, getBranch: () => [] },
      hasUI: true,
      ui: { notify: (msg: string) => notes.push(msg) },
    };
    t.after(() => {
      disposeSessionState(ctx as any);
      clearSessionOptions(ctx as any);
    });
    await emit(fake, "session_start", {}, ctx);
    assert.deepEqual(fake.active, ["read", "bash", "edit", "write"], `${model.provider} keeps Pi's tools`);
    await fake.commands.get("fast").handler("on", ctx);
    assert.equal(notes.at(-1), "/fast needs Claude Code mode: select a claude-code model.");
    await fake.commands.get("output-style").handler("Concise", ctx);
    assert.equal(notes.at(-1), "/output-style needs Claude Code mode: select a claude-code model.");
    assert.equal(getSessionOptions(ctx as any).fastMode, false);
    assert.equal(getSessionOptions(ctx as any).outputStyle, "default");
  }

  // A claude-code model without fast mode is told so, and fast mode stays off.
  const sonnetCtx = {
    cwd: process.cwd(),
    model: { provider: PROVIDER_ID, api: "claude-code-stream-json", id: "claude-sonnet-5" },
    sessionManager: { getSessionId: () => "cc-sonnet-fast", getBranch: () => [] },
    hasUI: true,
    ui: { notify: (msg: string) => notes.push(msg) },
  };
  t.after(() => {
    disposeSessionState(sonnetCtx as any);
    clearSessionOptions(sonnetCtx as any);
  });
  await emit(fake, "session_start", {}, sonnetCtx);
  // On a plan every fast request is paid with usage credits, so it needs the user's leave first.
  await fake.commands.get("fast").handler("on", sonnetCtx);
  assert.match(notes.at(-1)!, /^Fast mode unavailable: on a Claude plan it draws from usage credits, .*PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1/u);
  withEnv(t, { PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS: "1" });
  await fake.commands.get("fast").handler("on", sonnetCtx);
  assert.match(notes.at(-1)!, /^Fast mode unavailable: claude-sonnet-5 does not have it/u);
  assert.equal(getSessionOptions(sonnetCtx as any).fastMode, false);

  // As in Claude Code, a model without fast mode makes way for Opus 5.5.
  const opus = { provider: PROVIDER_ID, id: "claude-opus-5-5", name: "Opus 5.5" };
  const picked: unknown[] = [];
  fake.pi.setModel = async (model: unknown) => picked.push(model) > 0;
  await fake.commands.get("fast").handler("", { ...sonnetCtx, modelRegistry: { getAvailable: () => [sonnetCtx.model, opus] } });
  assert.deepEqual(picked, [opus]);
  assert.equal(notes.at(-1), "↯ Fast mode ON · model set to Opus 5.5 · $8/$40 per Mtok (this session only) · draws from usage credits");
  await fake.commands.get("fast").handler("", sonnetCtx);
  assert.equal(notes.at(-1), "Fast mode OFF (this session only)");

  assert.equal(fastModeSupported({ provider: PROVIDER_ID }), true);
  assert.equal(fastModeSupported({ provider: "anthropic" }), false);
  assert.equal(fastModeSupported({ provider: "amazon-bedrock" }), false);
  assert.equal(fastModeSupported({ provider: "openrouter" }), false);
  assert.equal(fastModeSupported({ provider: "github-copilot" }), false);
  assert.equal(fastModeSupported(undefined), false);
});

test("resolveAgentModel never crosses to another provider for an alias", () => {
  const available = [
    { provider: "claude-code", id: "claude-haiku-5-5" },
    { provider: "claude-code", id: "claude-sonnet-5-5" },
    { provider: "amazon-bedrock", id: "us.anthropic.claude-opus-5-5" },
  ];
  const ctx = {
    model: { provider: "amazon-bedrock", id: "us.anthropic.claude-opus-5-5" },
    modelRegistry: { getAvailable: () => available },
  } as any;
  // No Bedrock Haiku: the session's own model, not claude-code's Haiku.
  assert.equal(resolveAgentModel("haiku", ctx), "amazon-bedrock/us.anthropic.claude-opus-5-5");
  assert.equal(resolveAgentModel("sonnet", ctx), "amazon-bedrock/us.anthropic.claude-opus-5-5");
  assert.equal(resolveAgentModel(undefined, ctx), "amazon-bedrock/us.anthropic.claude-opus-5-5");
  // On claude-code, aliases resolve within claude-code.
  const ccCtx = { model: { provider: "claude-code", id: "claude-opus-5-5" }, modelRegistry: { getAvailable: () => available } } as any;
  assert.equal(resolveAgentModel("sonnet", ccCtx), "claude-code/claude-sonnet-5-5");
});
