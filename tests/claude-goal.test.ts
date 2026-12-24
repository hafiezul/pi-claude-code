import assert from "node:assert/strict";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureGoal, currentGoal, describeGoal, GOAL_ENTRY_TYPE, goalTranscript, parseVerdict, registerGoal, unrecoverable } from "../src/claude-goal.ts";
import { bindToolRuntime, disposeSessionState, getSessionState } from "../src/claude-tools/state.ts";

// When Claude Code 2.1.355 checks, pauses and gives up was recorded from it; bench/parity.ts compares what Claude is told.

const DIRECTIVE = "A session-scoped Stop hook is now active.";

/** A `claude` that sends what Claude Code sends for /goal: the directive, then the check. */
async function fakeClaude(t: test.TestContext): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-goal-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, "claude.mjs");
  await writeFile(
    script,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "auth") { console.log('{"loggedIn":true}'); process.exit(0); }
const post = (body) => fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", body: JSON.stringify(body) });
const condition = args.at(-1).slice("/goal ".length);
const text = (value) => ({ type: "text", text: value });
await post({ stream: true, tools: [{ name: "Read" }], messages: [{ role: "user", content: [text("<system-reminder>\\nemail\\n</system-reminder>"), text("<command-name>/goal</command-name>\\n<command-args>" + condition + "</command-args>"), text("${DIRECTIVE}")] }] });
await post({ system: [text("x-anthropic-billing-header: x"), text("You are a Claude agent, built on SDK."), text('Judge it. "ok" decides.')], messages: [{ role: "user", content: "x" }, { role: "user", content: "Is it met?\\n\\nTurns worked since the goal was set: 1.\\n\\nCondition: " + condition + "\\n\\nARGUMENTS: {}" }] });
`,
    "utf8",
  );
  await chmod(script, 0o755);
  const command = process.platform === "win32" ? join(root, "claude.cmd") : script;
  if (command !== script) await writeFile(command, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  const before = process.env.PI_CLAUDE_CODE_COMMAND;
  process.env.PI_CLAUDE_CODE_COMMAND = command;
  t.after(() => (before === undefined ? delete process.env.PI_CLAUDE_CODE_COMMAND : (process.env.PI_CLAUDE_CODE_COMMAND = before)));
}

const ASSISTANT = (text: string, more: Record<string, unknown> = {}) => ({ role: "assistant", content: [{ type: "text", text }], usage: { output: 3 }, ...more });

async function session(t: test.TestContext, id: string, options: { mode?: string; branch?: unknown[] } = {}) {
  await fakeClaude(t);
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-goal-cwd-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const handlers = new Map<string, any[]>();
  const notices: string[] = [];
  const prompts: string[] = [];
  const told: string[] = [];
  const entries: unknown[] = [];
  const asked: Array<{ model: string; context: any; options: any }> = [];
  let command: any;
  const pi = {
    on: (name: string, handler: unknown) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (_name: string, options: unknown) => (command = options),
    sendUserMessage: (text: string) => prompts.push(text),
    sendMessage: (message: any) => told.push(message.content),
    appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
  } as any;
  bindToolRuntime(pi);
  let verdicts: unknown[] = [];
  const haiku = { provider: "claude-code", id: "claude-haiku-5-5", contextWindow: 200_000 };
  const model = { provider: "claude-code", id: "claude-opus-5-5", contextWindow: 1_000_000 };
  const ctx = {
    cwd,
    mode: options.mode ?? "rpc",
    hasUI: false,
    model,
    thinkingLevel: "medium",
    isIdle: () => true,
    ui: { notify: (text: string) => notices.push(text), setStatus() {} },
    sessionManager: { getSessionId: () => id, getBranch: () => options.branch ?? [] },
    modelRegistry: {
      getAvailable: () => [model, haiku],
      complete: async (used: any, context: any, requested: any) => {
        asked.push({ model: used.id, context, options: requested });
        const verdict = verdicts.shift();
        return verdict instanceof Error
          ? { stopReason: "error", errorMessage: verdict.message, content: [] }
          : { stopReason: "stop", usage: { output: 1 }, content: [{ type: "text", text: typeof verdict === "string" ? verdict : JSON.stringify(verdict) }] };
      },
    },
  } as any;
  t.after(() => {
    handlers.get("session_shutdown")!.forEach((handler) => handler({}, ctx));
    disposeSessionState(ctx);
  });
  registerGoal(pi, () => true);
  ctx.hasUI = true;
  return {
    ctx,
    notices,
    prompts,
    told,
    entries,
    asked,
    judge: (...next: unknown[]) => (verdicts = next),
    goal: (args: string) => command.handler(args, ctx),
    fire: async (name: string, event: unknown) => {
      for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
    },
    turn: async (messages: unknown[] = [{ role: "user", content: "go" }, ASSISTANT("done")], more: Record<string, unknown> = {}) => {
      for (const handler of handlers.get("agent_before_settle")!) await handler({ outcome: "completed", context: { pendingMessages: [], llmMessages: messages }, ...more }, ctx);
    },
  };
}

test("reads the directive and the check from the local Claude Code", async (t) => {
  await fakeClaude(t);
  const { prompt, judge } = await captureGoal({ cwd: process.cwd() }, "tests pass");
  assert.equal(prompt, `<command-name>/goal</command-name>\n<command-args>tests pass</command-args>\n\n${DIRECTIVE}`);
  assert.deepEqual(judge, { system: 'Judge it. "ok" decides.', question: "Is it met?\n\nTurns worked since the goal was set: 1.\n\nCondition: tests pass" });
});

test("Claude goes on until the condition is met", async (t) => {
  const { goal, turn, judge, told, notices, prompts, asked, entries, ctx } = await session(t, "goal-met");
  await goal("tests pass");
  assert.match(prompts[0]!, /<command-args>tests pass<\/command-args>[\s\S]*session-scoped Stop hook/u);
  assert.deepEqual(entries.at(-1), { type: GOAL_ENTRY_TYPE, data: { condition: "tests pass" } });

  judge({ ok: false, reason: "not run" }, { ok: true, reason: "npm test exits 0" });
  await turn();
  assert.match(told[0]!, /^<system-reminder>\nThe text below is the output of a hook [\s\S]*\nStop hook feedback:\n\[tests pass\]: not run\n<\/system-reminder>$/u);
  assert.equal(asked[0]!.model, "claude-haiku-5-5", "the small fast model judges");
  assert.equal(asked[0]!.context.systemPrompt, 'Judge it. "ok" decides.');
  assert.match(asked[0]!.context.messages[0].content, /\[user\]\ngo\n\n\[assistant\]\ndone[\s\S]*goal was set: 1\./u);
  await turn();
  assert.match(asked[1]!.context.messages[0].content, /goal was set: 2\./u);
  assert.equal(told.length, 1);
  assert.match(notices.at(-1)!, /^✔ Goal achieved \(0s · 2 turns · 8 tokens\)$/u);
  assert.deepEqual(entries.at(-1), { type: GOAL_ENTRY_TYPE, data: { condition: null } });
  assert.match(describeGoal(currentGoal(ctx)), /^✔ Goal achieved\n  tests pass\n/u);
  await turn();
  assert.equal(asked.length, 2, "nothing more to check");
});

test("a goal ends when it can't be met or at its own limit", async (t) => {
  const { goal, turn, judge, notices } = await session(t, "goal-ends");
  await goal("x");
  judge({ ok: false, impossible: true, reason: "no such file" });
  await turn();
  assert.match(notices.at(-1)!, /^✘ Goal couldn't be achieved \(.*\)\n  no such file$/u);
  await goal("x or stop after 1 turn");
  judge({ ok: true, unfinished: true, reason: "two tests fail" });
  await turn();
  assert.match(notices.at(-1)!, /^⚠ Goal ended by its own stop rule \(.*\)\n  two tests fail$/u);
});

test("a goal pauses when Claude only answers the checks, and goes on with the user's next message", async (t) => {
  const { goal, turn, judge, told, notices, fire, ctx } = await session(t, "goal-cap");
  await goal("x");
  judge(...Array.from({ length: 30 }, () => ({ ok: false, reason: "no" })));
  // A turn that used a tool starts the count again.
  await turn([{ role: "user", content: "go" }, ASSISTANT(""), { role: "toolResult", toolName: "Bash", content: "1" }, ASSISTANT("ok")]);
  for (let count = 0; count < 9; count++) await turn();
  assert.equal(told.length, 9);
  assert.equal(notices.at(-1), "Goal paused · goal checks kept finding it unmet this turn · send a message to continue");
  assert.match(describeGoal(currentGoal(ctx)), /^Goal paused\n[\s\S]*Last check: no/u);
  await fire("input", { text: "go on", source: "interactive" });
  assert.equal(currentGoal(ctx)!.paused, undefined);
});

test("the check waits for background work and for what Claude has yet to read", async (t) => {
  const { goal, turn, judge, asked, told, ctx } = await session(t, "goal-waits");
  const before = process.env.CLAUDE_CODE_GOAL_CHECKIN_MINUTES;
  t.after(() => (before === undefined ? delete process.env.CLAUDE_CODE_GOAL_CHECKIN_MINUTES : (process.env.CLAUDE_CODE_GOAL_CHECKIN_MINUTES = before)));
  process.env.CLAUDE_CODE_GOAL_CHECKIN_MINUTES = "5";
  await goal("x");
  judge({ ok: true, reason: "r" });
  const state = getSessionState(ctx);
  const task = { id: "b1", type: "local_bash" as const, command: "npm test", status: "running" as "running" | "completed", stop() {} };
  state.bgTasks.set("b1", task);
  await turn();
  assert.equal(asked.length, 0);
  // Overdue: Claude is asked to look at it.
  currentGoal(ctx)!.waitingSince! -= 5 * 60_000;
  await turn();
  assert.match(told[0]!, /<summary>Goal check-in: background work still running<\/summary>[\s\S]*«x» is still active, and evaluation has been deferred for 5 min because background work is still running:\n- b1 · shell · npm test\nCheck on/u);
  task.status = "completed";
  await turn(undefined, { context: { pendingMessages: [{}], llmMessages: [] } });
  state.wokenByEvent = true;
  await turn();
  assert.equal(asked.length, 0);
  await turn();
  assert.equal(asked.length, 1);
});

test("a failed turn clears, pauses or retries the goal", async (t) => {
  const { goal, turn, judge, notices, ctx } = await session(t, "goal-errors");
  const fail = (errorMessage: string) => turn([{ role: "user", content: "go" }, ASSISTANT("", { stopReason: "error", errorMessage })], { outcome: "error" });
  await goal("x");
  await fail("529 Overloaded");
  assert.equal(notices.at(-1), "Goal still active · the API was unavailable or the connection dropped · retrying in 1 min (1/3) · send a message to retry now");
  await fail("529 Overloaded");
  assert.match(notices.at(-1)!, /retrying in 5 min \(2\/3\)/u);
  await fail("400 weird");
  assert.match(notices.at(-1)!, /the API returned an unexpected response · retrying in 15 min \(3\/3\)/u);
  await fail("529 Overloaded");
  assert.match(notices.at(-1)!, /^Goal paused · /u);
  await goal("x");
  await fail("429 rate_limit_error");
  assert.equal(notices.at(-1), "Goal paused · the request was rate limited · send a message to retry");
  await goal("x");
  await fail("Claude usage limit reached (5-hour). Your limit resets at 2026-12-25 23:00 +08:00.");
  assert.equal(notices.at(-1), "Goal paused · the request was rate limited · send a message to retry");
  await goal("x");
  judge("not json", new Error("500"), "{}");
  await turn();
  assert.match(notices.at(-1)!, /^Goal still active · the goal check could not complete · retrying in 1 min/u);
  await fail("401 authentication_error");
  assert.equal(notices.at(-1), 'Goal cleared after an unrecoverable error (authentication failed): "x". Run /goal again to continue.');
  assert.ok(currentGoal(ctx)!.outcome);
  assert.equal(unrecoverable("Your credit balance is too low"), "credit balance too low");
  assert.equal(unrecoverable("prompt is too long: 9 tokens"), "context limit reached");
  assert.equal(unrecoverable("404 not_found_error"), "model unavailable");
  assert.equal(unrecoverable("529"), undefined);
});

test("/goal shows, clears and restores the goal", async (t) => {
  const { goal, notices, fire, ctx } = await session(t, "goal-commands", { branch: [{ type: "custom", customType: GOAL_ENTRY_TYPE, data: { condition: "from before" } }] });
  await goal("");
  assert.equal(notices.at(-1), "No goal set. Usage: `/goal <condition>`");
  await goal("clear");
  assert.equal(notices.at(-1), "No goal set");
  await goal("y".repeat(4_001));
  assert.match(notices.at(-1)!, /up to 4,000 characters/u);
  await fire("session_start", {});
  assert.equal(currentGoal(ctx)?.condition, "from before");
  await goal("stop");
  assert.equal(notices.at(-1), "Goal cleared: from before");
  assert.equal(currentGoal(ctx), undefined);
});

test("turns a conversation into text and reads verdicts", () => {
  const messages = [
    { role: "system", content: "s" },
    { role: "user", content: "do it" },
    { role: "assistant", content: [{ type: "thinking", thinking: "h" }, { type: "text", text: "ok" }, { type: "toolCall", name: "Bash", arguments: { command: "ls" } }] },
    { role: "toolResult", toolName: "Bash", isError: true, content: [{ type: "text", text: "no" }] },
  ];
  assert.equal(goalTranscript(messages, 1_000), '[user]\ndo it\n\n[assistant]\nok\n\n[assistant calls Bash]\n{"command":"ls"}\n\n[failed result of Bash]\nno');
  const long = goalTranscript([{ role: "user", content: "a".repeat(500) }, { role: "user", content: "THE END" }], 100);
  assert.match(long, /^\[user\]\naa+\n\n\[\d+ characters left out\]\n\n[\s\S]*THE END$/u);
  assert.deepEqual(parseVerdict('Here: {"ok": false, "impossible": true, "reason": " r "}'), { ok: false, impossible: true, reason: "r" });
  assert.deepEqual(parseVerdict('{"ok": true, "impossible": true, "reason": "r"}'), { ok: true, reason: "r" });
  assert.equal(parseVerdict("no"), undefined);
  assert.equal(parseVerdict('{"reason": "r"}'), undefined);
});
