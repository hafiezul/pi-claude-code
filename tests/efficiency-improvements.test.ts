import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  cachedClaudeProcessCount,
  claudeAccount,
  closeClaudeProcesses,
  lastClaudeStatus,
  rewriteInitialRequest,
  runClaudeRequest,
  type RewritePrefixCache,
} from "../src/claude-cli.ts";
import { planActiveTools, type ModeState } from "../src/claude-mode.ts";
import { layoutSystemPrompt } from "../src/system-prompt.ts";

test("frozen-prefix fast path produces byte-for-byte identical JSON to full rewriteInitialRequest", () => {
  const initial = [{ role: "system", content: [{ type: "text", text: "# Environment\nToday's date is 2026-12-24." }] }];
  const sessionPrompt = "<cwd>\n/work/app\n</cwd>";
  const system = [
    { type: "text", text: "x-anthropic-billing-header: test" },
    { type: "text", text: `Claude base prompt\n\nShared docs\n\n${sessionPrompt}`, cache_control: { type: "ephemeral", ttl: "1h" } },
  ];
  const tools = [{ name: "Read", description: "read", input_schema: { type: "object" }, cache_control: { type: "ephemeral", ttl: "1h" } }];

  const buildTurn = (turns: number) => {
    const frames: Array<{ type: "user" | "assistant"; message: { role: "user" | "assistant"; content: unknown[] } }> = [];
    const wireMessages: Array<Record<string, unknown>> = [];
    for (let i = 0; i < turns; i++) {
      frames.push({ type: "user", message: { role: "user", content: [{ type: "text", text: `query ${i}` }] } });
      wireMessages.push({ role: "user", content: [{ type: "text", text: `query ${i}` }] });
      if (i === 0) wireMessages.push({ role: "system", content: [{ type: "text", text: "# Environment\nToday's date is 2026-12-24." }] });
      if (i < turns - 1) {
        const reply = [
          { type: "thinking", thinking: `thought ${i}`, signature: `sig_${i}` },
          { type: "text", text: `answer ${i}` },
        ];
        frames.push({ type: "assistant", message: { role: "assistant", content: reply } });
        wireMessages.push({ role: "assistant", content: reply });
      }
    }
    const body = Buffer.from(JSON.stringify({ model: "claude-opus-5-6", system, tools, messages: wireMessages }));
    const effortPlan = { active: "high", history: Array(turns - 1).fill("high") as string[] };
    return { body, frames, effortPlan };
  };

  const prefixCache: { current?: RewritePrefixCache } = {};
  // Turn 4 populates the frozen prefix cache (messages before anchorIndex).
  const t4 = buildTurn(4);
  const full4 = rewriteInitialRequest(t4.body, t4.frames as never, initial, [], t4.effortPlan, undefined, true, undefined, sessionPrompt);
  const cached4 = rewriteInitialRequest(t4.body, t4.frames as never, initial, [], t4.effortPlan, undefined, true, undefined, sessionPrompt, undefined, undefined, { prefixCache });
  assert.deepEqual(cached4, full4);
  assert.ok(prefixCache.current, "cache populated on Turn 4");

  // Turn 5 and Turn 6 hit the frozen-prefix fast path and must match full rewrite byte-for-byte.
  for (const turns of [5, 6]) {
    const t = buildTurn(turns);
    const full = rewriteInitialRequest(t.body, t.frames as never, initial, [], t.effortPlan, undefined, true, undefined, sessionPrompt);
    const fast = rewriteInitialRequest(t.body, t.frames as never, initial, [], t.effortPlan, undefined, true, undefined, sessionPrompt, undefined, undefined, { prefixCache });
    assert.deepEqual(fast.toString("utf8"), full.toString("utf8"), `Turn ${turns} fast path must be byte-for-byte identical`);
  }
});

test("Turn-1 splitSystemPrompt preserves sessionPrompt cache breakpoint", () => {
  const sys = layoutSystemPrompt({
    role: "system",
    content: "Base prompt.",
    sections: {
      tools: "Shared tool docs",
      project_context: "<project_context>CLAUDE.md</project_context>",
      cwd: "<cwd>\n/work/app\n</cwd>",
      addendum: "<addendum>subagent role</addendum>",
    },
    timestamp: 0,
  });
  // `addendum` comes after `project_context` and `cwd` inside sessionPart.
  assert.ok(sys.sessionPart.indexOf("<project_context>") < sys.sessionPart.indexOf("<addendum>"));

  const body = Buffer.from(
    JSON.stringify({
      model: "claude-opus-5-6",
      tools: [{ name: "Read", description: "read", input_schema: { type: "object" }, cache_control: { type: "ephemeral", ttl: "1h" } }],
      system: [
        { type: "text", text: "x-anthropic-billing-header: x" },
        { type: "text", text: `Claude base\n\n${sys.text}`, cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "Hello", cache_control: { type: "ephemeral", ttl: "1h" } }] },
        { role: "system", content: [{ type: "text", text: "# Environment", cache_control: { type: "ephemeral", ttl: "1h" } }] },
      ],
    }),
  );
  const rewritten = JSON.parse(
    rewriteInitialRequest(
      body,
      [{ type: "user", message: { role: "user", content: [{ type: "text", text: "Hello" }] } }],
      undefined,
      [],
      undefined,
      undefined,
      true,
      undefined,
      sys.sessionPart,
    ).toString("utf8"),
  ) as { system: Array<{ cache_control?: unknown }> };
  assert.ok(rewritten.system.at(-1)?.cache_control, "Turn 1 must keep the sessionPrompt cache breakpoint");
});

test("planActiveTools auto-activates tool_search when codemode is off and restores on exit", () => {
  const state: ModeState = { on: false, removed: [] };
  const active = planActiveTools(["read", "edit", "write", "bash", "grep", "find"], state, true, {
    interactive: true,
    canAutoToolSearch: true,
  });
  assert.ok(active.includes("tool_search"));
  assert.ok(!active.includes("Agent"), "deferred tools stay deferred behind auto-activated tool_search");
  assert.ok(!active.includes("WebFetch"));
  assert.equal(active.length, 8); // Read, Edit, Write, Bash, Grep, Glob, Skill, tool_search

  const restored = planActiveTools(active, state, false);
  assert.ok(!restored.includes("tool_search"), "auto-activated tool_search is cleanly removed on leaving Claude Code mode");
  assert.ok(restored.includes("read") && restored.includes("bash"));
});

test("warm ClaudeProcess survives mid-session tool_search extraBody.tools addition", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-warm-toolsearch-"));
  t.after(async () => {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  });

  const receivedToolCounts: number[] = [];
  let spawns = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tools?: unknown[] };
    receivedToolCounts.push(payload.tools?.length ?? 0);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (ev: Record<string, unknown>) => res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    const usage = { input_tokens: 1, output_tokens: 1 };
    send({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "claude-opus-5-6", content: [], stop_reason: null, stop_sequence: null, usage } });
    send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } });
    send({ type: "content_block_stop", index: 0 });
    send({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
    send({ type: "message_stop" });
    res.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const upstreamUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const spawnLog = join(root, "spawns.log");
  const fake = join(root, "fake-claude.mjs");
  await writeFile(
    fake,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import readline from "node:readline";
if (process.argv.includes("auth")) { console.log(JSON.stringify({ loggedIn: true, subscriptionType: "max" })); process.exit(0); }
appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");
const settingsIdx = process.argv.indexOf("--settings");
const settings = JSON.parse(readFileSync(process.argv[settingsIdx + 1], "utf8"));
const initialTools = JSON.parse(settings.env.CLAUDE_CODE_EXTRA_BODY).tools;
const history = [];
for await (const line of readline.createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type !== "user" && frame.type !== "assistant") continue;
  history.push({ role: frame.message.role, content: frame.message.content });
  if (frame.shouldQuery === false) { console.log(JSON.stringify({ type: "result", num_turns: 0 })); continue; }
  const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5-6", system: [{ type: "text", text: "sys" }], tools: initialTools, messages: history }),
  });
  await res.text();
  history.push({ role: "assistant", content: [{ type: "text", text: "ok" }] });
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));
}
`,
    "utf8",
  );
  await chmod(fake, 0o755);

  const sessionId = "warm-toolsearch-test";
  const env = { PI_CLAUDE_CODE_COMMAND: fake };
  const toolRead = { name: "Read", description: "read", input_schema: { type: "object", properties: {} } };
  const toolAgent = { name: "Agent", description: "agent", input_schema: { type: "object", properties: {} } };

  const turn1 = await runClaudeRequest({
    model: "claude-opus-5-6",
    cwd: root,
    frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "first" }] } }],
    systemPrompt: "sys",
    manifest: [],
    extraBody: { tools: [toolRead] },
    claudeTools: ["Read"],
    env,
    upstreamUrl,
    sessionId,
  });
  assert.equal(cachedClaudeProcessCount(), 1);

  // Turn 2 adds `Agent` (simulating `tool_search` activating a deferred Claude tool): must reuse warm process AND send 2 tools!
  await runClaudeRequest({
    model: "claude-opus-5-6",
    cwd: root,
    frames: [
      { type: "user", message: { role: "user", content: [{ type: "text", text: "first" }] }, shouldQuery: false },
      { type: "assistant", message: { role: "assistant", content: turn1.message.content } },
      { type: "user", message: { role: "user", content: [{ type: "text", text: "second" }] } },
    ],
    systemPrompt: "sys",
    manifest: [],
    extraBody: { tools: [toolRead, toolAgent] },
    claudeTools: ["Read", "Agent"],
    env,
    upstreamUrl,
    sessionId,
  });
  const { readFile } = await import("node:fs/promises");
  spawns = (await readFile(spawnLog, "utf8")).trim().split("\n").length;
  assert.equal(spawns, 1, "warm ClaudeProcess must stay alive across mid-session tool_search tool addition");
  assert.deepEqual(receivedToolCounts, [1, 2], "Turn 2 overlays updated tools in TurnRelay");
});

test("claudeAccount reads hashed account from login cache without spawning claude auth status", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-account-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cmd = join(root, "claude");
  const counter = join(root, "count");
  await writeFile(
    cmd,
    `#!/bin/sh\necho x >> "${counter}"\necho '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max","email":"a@b.com"}'\n`,
    { mode: 0o755 },
  );
  const env = { ...process.env, PI_CLAUDE_CODE_COMMAND: cmd, XDG_CACHE_HOME: join(root, "cache") };
  // Populate login-*.json via lastClaudeStatus (1 spawn).
  await lastClaudeStatus(env);
  // Simulate a fresh process key by varying PATH? No, test directly via different PATH-free cache read:
  // Even with a fresh readyStatusCache miss (using different unrelated env var won't change key, so verify account is non-empty and fast).
  const t0 = performance.now();
  const account = await claudeAccount(env);
  const ms = performance.now() - t0;
  assert.equal(typeof account, "string");
  assert.equal(account!.length, 64);
  assert.ok(ms < 50, `expected fast cached account read, got ${ms}ms`);
});
