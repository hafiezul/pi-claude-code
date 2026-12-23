/** The process that keeps running across a tool call. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as http from "node:http";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { cachedClaudeProcessCount, closeClaudeProcesses, getClaudeStatus, runClaudeRequest } from "../src/claude-cli.ts";
import type { NativeFrame } from "../src/native-types.ts";

type LogEntry = { pid: number; event: "auth" | "start" | "frame"; frame?: NativeFrame };

const user = (text: string): NativeFrame => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
const past = (frame: NativeFrame): NativeFrame => ({ ...frame, shouldQuery: false });
const assistant = (content: unknown[]): NativeFrame => ({ type: "assistant", message: { role: "assistant", content } });
const toolResult = (text: string): NativeFrame => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: text }] },
});

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting until ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A fake Claude Code that sends its request through the relay, as the real one does, and
 * logs what it was given. The fake upstream answers a prompt containing "tool" with a tool
 * call, and one containing "hang" with a tool call it never finishes. Like the real one, the
 * fake answers its own tool calls, fills in a default in their input, and keeps its answer
 * when a second one with the same id arrives. With LOSE set, its history no longer lines up
 * with Pi's after a tool call. With ODD_END set, a tool call doesn't end at the turn limit.
 * With DEAF set, it never reads its input. With LOCK set, its folder can't be removed.
 */
async function setup(t: TestContext) {
  const upstreamBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const upstream = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    upstreamBodies.push(parsed);
    const prompt = JSON.stringify(parsed.messages.at(-1).content);
    const usage = { input_tokens: 1, output_tokens: 1 };
    const send = (event: Record<string, unknown>) => response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.writeHead(200, { "content-type": "text/event-stream" });
    send({ type: "message_start", message: { id: `m${upstreamBodies.length}`, role: "assistant", model: "sonnet", content: [], usage } });
    const tool = prompt.includes("use the tool") || prompt.includes("hang");
    if (tool) {
      send({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "mcp__pi__echo", input: {} } });
      if (prompt.includes("hang")) return;
      send({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"value":"x"}' } });
    } else {
      send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } });
    }
    send({ type: "content_block_stop", index: 0 });
    send({ type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage });
    send({ type: "message_stop" });
    response.end();
  });
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));

  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-code-reuse-")));
  const logPath = join(root, "log.jsonl");
  await writeFile(logPath, "");
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import readline from "node:readline";
const log = (entry) => appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
if (process.argv.includes("auth")) {
  log({ event: "auth" });
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }));
  process.exit(0);
}
log({ event: "start" });
if (process.env.LOCK) {
  const folder = join(dirname(process.argv[process.argv.indexOf("--settings") + 1]), "locked");
  mkdirSync(folder);
  writeFileSync(join(folder, "file"), "");
  chmodSync(folder, 0o500);
}
if (process.env.DEAF) await new Promise(() => setInterval(() => {}, 1_000));
const post = (messages) =>
  fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", body: JSON.stringify({ messages }) });
const history = [];
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { uuid, ...frame } = JSON.parse(line);
  if (frame.type !== "user" && frame.type !== "assistant") continue;
  log({ event: "frame", frame });
  const { role, content } = frame.message;
  const last = history.at(-1);
  if (role === "user" && last?.role === "user") {
    const answered = new Set(last.content.map((block) => block.tool_use_id));
    last.content.push(...content.filter((block) => block.type !== "tool_result" || !answered.has(block.tool_use_id)));
  } else history.push({ role, content: [...content] });
  if (role === "assistant") continue;
  if (frame.shouldQuery === false) {
    console.log(JSON.stringify({ type: "result", num_turns: 0 }));
    continue;
  }
  const body = await (await post(history)).text();
  const tool = body.includes('"tool_use"');
  if (tool) {
    history.push({ role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "mcp__pi__echo", input: { added: false, value: "x" } }] });
    const answer = { type: "tool_result", tool_use_id: "toolu_1", content: "inert", is_error: true };
    history.push({ role: "user", content: [answer] });
    if (process.env.LOSE) history.push({ role: "assistant", content: [] });
  } else history.push({ role: "assistant", content: [{ type: "text", text: "done" }] });
  console.log(JSON.stringify({ type: "result", subtype: tool ? (process.env.ODD_END ? "success" : "error_max_turns") : "success", is_error: tool, user_message_uuids: [uuid] }));
}
`,
  );
  await chmod(executable, 0o755);

  t.after(async () => {
    await closeClaudeProcesses();
    upstream.closeAllConnections();
    await new Promise<void>((done) => upstream.close(() => done()));
    await rm(root, { recursive: true, force: true });
  });

  const log = async (): Promise<LogEntry[]> =>
    (await readFile(logPath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const started = async () => (await log()).filter((entry) => entry.event === "start").map((entry) => entry.pid);
  const framesOf = async (pid: number) => (await log()).flatMap((entry) => (entry.pid === pid && entry.frame ? [entry.frame] : []));
  const env: Record<string, string> = { PI_CLAUDE_CODE_COMMAND: executable };
  const ask = (frames: NativeFrame[], options: { sessionId?: string; signal?: AbortSignal; model?: string } = {}) =>
    runClaudeRequest({
      model: "sonnet",
      cwd: root,
      frames,
      systemPrompt: "system",
      manifest: [],
      extraBody: {},
      env,
      upstreamUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      timeoutMs: 5_000,
      sessionId: "session",
      ...options,
    });
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  return { ask, env, framesOf, log, root, started, upstreamBodies, upstreamUrl };
}

const called = (content: unknown[]) => [past(user("use the tool")), assistant(content)];

test("a tool result goes to the process that made the call", async (t) => {
  const { ask, framesOf, started, upstreamBodies } = await setup(t);
  const call = await ask([user("use the tool")]);
  assert.equal(call.message.stop_reason, "tool_use");
  assert.equal(cachedClaudeProcessCount(), 1);

  const history = called(call.message.content);
  const after = await ask([...history, toolResult("x")]);
  assert.equal(after.message.stop_reason, "end_turn");
  const [pid, ...others] = await started();
  assert.deepEqual(others, [], "no other process was started");
  assert.deepEqual(await framesOf(pid!), [user("use the tool"), toolResult("x")], "nothing was replayed");
  // Claude gets Pi's result and its own input, not what the process recorded for them.
  assert.deepEqual(upstreamBodies[1]!.messages, [...history, toolResult("x")].map((frame) => frame.message));

  await ask([...history, past(toolResult("x")), assistant(after.message.content), user("thanks")]);
  assert.equal((await started()).length, 1);
  assert.equal(upstreamBodies.length, 3);
});

const imageResult = (size: number): NativeFrame => ({
  type: "user",
  message: {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "toolu_1",
        content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(size) } }],
      },
    ],
  },
});

test("an image result goes to the process that made the call, as Pi has it", async (t) => {
  const { ask, started, upstreamBodies } = await setup(t);
  const call = await ask([user("use the tool")]);
  const frames = [...called(call.message.content), imageResult(4)];
  await ask(frames);
  assert.equal((await started()).length, 1);
  assert.deepEqual(upstreamBodies.at(-1)!.messages, frames.map((frame) => frame.message));
});

test("a changed history, a changed model or an image near Claude Code's limits gets a fresh process", async (t) => {
  const { ask, framesOf, started, upstreamBodies } = await setup(t);
  const cases: Array<[string, (content: unknown[]) => NativeFrame[], { model?: string }]> = [
    ["history", () => [user("something else")], {}],
    ["model", (content) => [...called(content), toolResult("x")], { model: "claude-opus-5-5" }],
    ["image", (content) => [...called(content), imageResult(5_000_004)], {}],
  ];
  for (const [sessionId, next, options] of cases) {
    const before = (await started()).length;
    const call = await ask([user("use the tool")], { sessionId });
    const frames = next(call.message.content);
    await ask(frames, { sessionId, ...options });
    const [old, fresh, ...others] = (await started()).slice(before) as [number, number];
    assert.ok(fresh, `a fresh process ran the turn (${sessionId})`);
    assert.deepEqual(others, []);
    assert.deepEqual(await framesOf(fresh), frames);
    assert.deepEqual(upstreamBodies.at(-1)!.messages, frames.map((frame) => frame.message));
    await until(() => !alive(old), "the old process has exited");
    await closeClaudeProcesses(sessionId);
  }
});

test("a kept process whose history doesn't line up is replaced before anything is sent", async (t) => {
  const { ask, env, started, upstreamBodies } = await setup(t);
  env.LOSE = "1";
  const call = await ask([user("use the tool")]);
  const frames = [...called(call.message.content), toolResult("x")];
  const after = await ask(frames);
  assert.equal(after.message.stop_reason, "end_turn");
  assert.equal((await started()).length, 2);
  assert.equal(upstreamBodies.length, 2, "the failed attempt never reached the upstream");
  assert.deepEqual(upstreamBodies[1]!.messages, frames.map((frame) => frame.message));
});

test("a process whose tool call ended another way isn't kept", async (t) => {
  const { ask, env, started } = await setup(t);
  env.ODD_END = "1";
  await ask([user("use the tool")]).catch(() => undefined);
  assert.equal(cachedClaudeProcessCount(), 0);
  const [pid] = await started();
  await until(() => !alive(pid!), "the process has exited");
});

test("exiting leaves no process folder behind", async (t) => {
  const { env, root, started, upstreamUrl } = await setup(t);
  const temporary = join(root, "tmp");
  const script = join(root, "exit.mts");
  await mkdir(temporary);
  await writeFile(
    script,
    `import { readdirSync } from "node:fs";
import { closeClaudeProcesses, runClaudeRequest } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../src/claude-cli.ts")).href)};
void (async () => {
  await runClaudeRequest(${JSON.stringify({
    model: "sonnet",
    cwd: root,
    frames: [user("use the tool")],
    systemPrompt: "system",
    manifest: [],
    extraBody: {},
    env,
    upstreamUrl,
    timeoutMs: 5_000,
    sessionId: "session",
  })});
  console.log(readdirSync(${JSON.stringify(temporary)}).filter((name) => name.startsWith("pi-claude-code-")).length);
  // As Pi does: it starts the cleanup and exits without waiting.
  void closeClaudeProcesses("session");
  setImmediate(() => process.exit(0));
})();
`,
  );
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", script], {
    cwd: join(import.meta.dirname, ".."),
    env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
  });
  assert.ok(Number(stdout) >= 1, "a folder existed before the exit");
  assert.deepEqual((await readdir(temporary)).filter((name) => name.startsWith("pi-claude-code-")), []);
  await until(async () => (await started()).every((pid) => !alive(pid)), "all processes have exited");
});

test("an aborted tool call leaves no process behind", async (t) => {
  const { ask, started, upstreamBodies } = await setup(t);
  const controller = new AbortController();
  const turn = ask([user("hang")], { signal: controller.signal });
  turn.catch(() => undefined);
  await until(async () => upstreamBodies.length === 1, "the model has begun the call");
  controller.abort();
  await assert.rejects(turn);
  const pids = await started();
  await until(() => pids.every((pid) => !alive(pid)), "the process has exited");
  assert.equal(cachedClaudeProcessCount(), 0);
});

test("aborting while Claude Code hasn't read its input doesn't end Pi", async (t) => {
  const { ask, env, started } = await setup(t);
  env.DEAF = "1";
  const errors: unknown[] = [];
  const caught = (error: unknown) => errors.push(error);
  process.prependListener("uncaughtException", caught);
  t.after(() => process.off("uncaughtException", caught));
  // More than a pipe holds, but not so much that Node reports the pipe as full.
  const part = "x".repeat(30_000);
  const controller = new AbortController();
  const turn = ask([...Array.from({ length: 3 }, () => assistant([{ type: "text", text: part }])), user("go on")], { signal: controller.signal });
  turn.catch(() => undefined);
  await until(async () => (await started()).length === 1, "the process has started");
  controller.abort();
  await assert.rejects(turn);
  await new Promise((done) => setTimeout(done, 200));
  assert.deepEqual(errors, []);
});

test("a prompt that names one of Claude Code's commands goes to Claude", async (t) => {
  const { ask, framesOf, started, upstreamBodies } = await setup(t);
  const frames = [...called((await ask([user("use the tool")])).message.content), toolResult("x")];
  frames.at(-1)!.message.content.push({ type: "text", text: "/clear" });
  await ask(frames);
  // Claude Code runs a command only when the text starts with it.
  const [pid] = await started();
  assert.deepEqual((await framesOf(pid!)).at(-1)!.message.content.at(-1), { type: "text", text: " /clear" });
  assert.deepEqual(upstreamBodies[1]!.messages.at(-1), frames.at(-1)!.message);
});

test("many large messages leave no listeners behind", async (t) => {
  const { ask } = await setup(t);
  const warnings: Error[] = [];
  const warned = (warning: Error) => warnings.push(warning);
  process.on("warning", warned);
  t.after(() => process.off("warning", warned));
  const large = "x".repeat(100_000);
  const history = Array.from({ length: 12 }, () => [past(user(large)), assistant([{ type: "text", text: "ok" }])]).flat();
  await ask([...history, user("hi")]);
  assert.deepEqual(warnings, []);
});

test("an idle process is closed at the end of its lifetime, even when the timer fires early", async (t) => {
  const { ask, started } = await setup(t);
  // Only the timers move here. Real ones also fire up to a few milliseconds before the clock says so.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await ask([user("use the tool")]);
  assert.equal(cachedClaudeProcessCount(), 1);
  t.mock.timers.tick(10 * 60 * 1_000);
  t.mock.timers.reset();
  const [pid] = await started();
  await until(() => !alive(pid!), "the process has exited");
  assert.equal(cachedClaudeProcessCount(), 0);
});

test("a process folder that can't be removed doesn't fail the turn", { skip: process.platform === "win32" }, async (t) => {
  const { ask, env, root } = await setup(t);
  const temporary = join(root, "tmp");
  await mkdir(temporary);
  const { TMPDIR } = process.env;
  process.env.TMPDIR = temporary;
  t.after(() => {
    if (TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = TMPDIR;
  });
  env.LOCK = "1";
  const answer = await ask([user("hi")], { sessionId: undefined });
  assert.equal(answer.message.stop_reason, "end_turn");
  const [folder] = await readdir(temporary);
  await chmod(join(temporary, folder!, "locked"), 0o700);
});

test("closing the session right after a tool call closes its process", async (t) => {
  const { ask, started } = await setup(t);
  for (const when of ["during", "after"]) {
    const sessionId = `closed-${when}`;
    const turn = ask([user("use the tool")], { sessionId }).catch(() => undefined);
    if (when === "after") await turn;
    else await until(async () => (await started()).length >= 1, "the turn has started");
    await closeClaudeProcesses(sessionId);
    await turn;
    await until(async () => (await started()).every((pid) => !alive(pid)), `all processes have exited (${when})`);
    assert.equal(cachedClaudeProcessCount(), 0);
  }
});

test("a process lives on while it is used and ends after ten idle minutes or at midnight", async (t) => {
  const { ask, started } = await setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 0, 5, 23, 25) });
  const frames: NativeFrame[] = [];
  const say = async (minutesLater: number) => {
    t.mock.timers.tick(minutesLater * 60_000);
    const answer = await ask([...frames, user("hi")]);
    frames.push(past(user("hi")), assistant(answer.message.content));
    return (await started()).length;
  };
  assert.equal(await say(0), 1);
  assert.equal(await say(9), 1);
  assert.equal(await say(9), 1, "eighteen minutes old, but used nine minutes ago");
  assert.equal(await say(10), 2);
  assert.equal(await say(9), 3, "two minutes past midnight");
});

test("a request without a session keeps nothing", async (t) => {
  const { ask, started } = await setup(t);
  await ask([user("use the tool")], { sessionId: undefined });
  await new Promise((done) => setTimeout(done, 200));
  assert.equal((await started()).length, 1);
  assert.equal(cachedClaudeProcessCount(), 0);
});

test("login checks at the same time share one process, which one caller's abort doesn't stop", async (t) => {
  const { env, log } = await setup(t);
  const checked = async () => (await log()).filter((entry) => entry.event === "auth").length;
  const given = { ...process.env, ...env };
  const first = new AbortController();
  const checks = [getClaudeStatus(given, first.signal), getClaudeStatus(given, new AbortController().signal), getClaudeStatus(given)];
  first.abort(new Error("no longer needed"));
  await assert.rejects(checks[0]!, /no longer needed/u);
  assert.deepEqual((await Promise.all(checks.slice(1))).map((status) => status.loggedIn), [true, true]);
  assert.equal(await checked(), 1);
  // A later check asks again: the user may have logged in or out since.
  await getClaudeStatus(given);
  assert.equal(await checked(), 2);
});

test("the first request reuses the login check Pi made at startup", async (t) => {
  const { ask, env, log } = await setup(t);
  assert.equal((await getClaudeStatus({ ...process.env, ...env })).loggedIn, true);
  await ask([user("hi")]);
  assert.equal((await log()).filter((entry) => entry.event === "auth").length, 1);
});
