import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cachedClaudeProcessCount, closeClaudeProcesses } from "../src/claude-cli.ts";
import { lastRequest } from "../src/last-request.ts";
import { CLAUDE_CODE_MODELS } from "../src/model-catalog.ts";
import { JsonProgress, streamClaudeCode } from "../src/stream.ts";
import { queueCommand, queuedCommandCall } from "../src/command-reply.ts";

const longName = "mcp__cloudflare_builds__workers_builds_get_build_logs";
for (const [label, declaredName, expectedName, discover] of [
  ["hands Pi a tool call for a tool it never declared", "mcp__datadog__aggregate_rum_events", "aggregate_rum_events", false],
  ["maps a tool whose name is too long for Claude Code back to its Pi name", longName, longName, true],
] as const) test(label, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-stream-"));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
import { ask, remember } from ${JSON.stringify(new URL("./fake-claude.mjs", import.meta.url).href)};
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
${discover ? `
const { readFileSync } = await import("node:fs");
const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const settings = JSON.parse(readFileSync(option("--settings"), "utf8"));
const wireName = JSON.parse(settings.env.CLAUDE_CODE_EXTRA_BODY).tools.find(t => t.name.startsWith("mcp__pi__")).name;
// The request brings the tools, so no server declares them. Claude Code would tell the
// model that it has no tools if it knew none, so it knows one, which it can't run.
if (option("--mcp-config") !== '{"mcpServers":{}}') throw new Error("Unneeded MCP server: " + option("--mcp-config"));
if (option("--tools") !== "Read" || settings.permissions.deny[0] !== "Read(//**)" || !settings.hooks.PreToolUse.length) {
  throw new Error("Expected one denied tool: " + option("--tools"));
}
` : 'const wireName = "mcp__pi__aggregate_rum_events";'}
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({type: "control_response", response: {subtype: "success", request_id: frame.request_id, response: {models: []}}}));
    continue;
  }
  remember(frame);
  if (frame.type !== "user") continue;
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  const content = [{type: "tool_use", id: "tool_fake", name: wireName, input: {query: "*"}}];
  await ask({id: "m_fake", role: "assistant", content, stop_reason: "tool_use", usage});
  console.log(JSON.stringify({type: "result", subtype: "error_max_turns", is_error: true, usage}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);

  try {
    const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
    const stream = streamClaudeCode(
      model,
      {
        systemPrompt: "system",
        messages: [
          {
            role: "system",
            content: "system",
            toolsAdded: [{ name: declaredName, description: "Probe", parameters: { type: "object" } }],
            timestamp: 0,
          },
          { role: "user", content: [{ type: "text", text: "count errors" }], timestamp: 1 },
        ],
      } as never,
      { env: { PI_CLAUDE_CODE_COMMAND: executable }, timeoutMs: 5_000, cacheRetention: "none" } as never,
    );
    const message = await stream.result();
    assert.equal(message.stopReason, "toolUse", message.errorMessage);
    assert.deepEqual(
      message.content.map((block) => (block.type === "toolCall" ? [block.name, block.arguments] : block.type)),
      [[expectedName, { query: "*" }]],
    );
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
});


test("keeps the upstream response of a plan limit for debugging", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-stream-"));
  t.after(async () => {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  });
  const executable = join(root, "fake-claude.mjs");
  const refusal = {
    status: 429,
    headers: {
      "request-id": "req_1",
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-representative-claim": "seven_day",
      "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600),
    },
    body: { type: "error", error: { type: "rate_limit_error", message: "over the rate limit" } },
  };
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("auth")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
for await (const line of readline.createInterface({input: process.stdin})) {
  const {type, message} = JSON.parse(line);
  if (type !== "user") continue;
  const body = JSON.stringify({messages: [message], refusal: ${JSON.stringify(refusal)}});
  await (await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {method: "POST", body})).text();
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: true}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);
  const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
  const context = { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] };
  const options = { env: { PI_CLAUDE_CODE_COMMAND: executable }, timeoutMs: 5_000, cacheRetention: "none" };
  const message = await streamClaudeCode(model, context as never, options as never).result();
  assert.match(message.errorMessage!, /^Claude usage limit reached \(weekly\)\. /);
  assert.deepEqual(
    message.diagnostics?.map(({ type, details }) => ({ type, details })),
    [{ type: "claude-code.plan-limit", details: { status: 429, requestId: "req_1", error: "over the rate limit" } }],
  );
});

test("replays a cache-warming request on a one-shot process and keeps the session's warm one", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-stream-"));
  const executable = join(root, "fake-claude.mjs");
  const processLog = join(root, "processes.log");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import readline from "node:readline";
import { ask, remember } from ${JSON.stringify(new URL("./fake-claude.mjs", import.meta.url).href)};
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
const cap = process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? "";
appendFileSync(process.env.PROCESS_LOG, process.pid + " " + cap + "\\n");
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
let turn = 0;
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({type: "control_response", response: {subtype: "success", request_id: frame.request_id, response: {models: []}}}));
    continue;
  }
  remember(frame);
  if (frame.type !== "user") continue;
  if (frame.shouldQuery === false) {
    console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, num_turns: 0, usage: {input_tokens: 0, output_tokens: 0}}));
    continue;
  }
  turn += 1;
  const id = "m_" + process.pid + "_" + turn;
  const capped = cap === "1";
  const usage = {input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0};
  const text = capped ? "O" : "reply " + turn;
  const stop = capped ? "max_tokens" : "end_turn";
  await ask({id, role: "assistant", content: [{type: "text", text}], stop_reason: stop, usage});
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, usage}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);

  const sessionId = "cache-warming-session";
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const spawned = async () =>
    (await readFile(processLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => {
        const [pid, cap] = line.split(" ");
        return { pid: Number(pid), cap: cap ?? "" };
      });

  try {
    const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
    const options = { env: { PI_CLAUDE_CODE_COMMAND: executable, PROCESS_LOG: processLog }, timeoutMs: 5_000, sessionId };
    const first = { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 0 };
    const context = (messages: unknown[]) => ({ systemPrompt: "system", messages }) as never;

    const answer = await streamClaudeCode(model, context([first]), options as never).result();
    assert.equal(answer.stopReason, "stop", answer.errorMessage);
    assert.equal(cachedClaudeProcessCount(), 1);
    const [warm] = await spawned();
    const remembered = lastRequest(sessionId)!;
    assert.deepEqual(remembered.context.messages, [first]);
    assert.equal(remembered.answer, answer);

    // Pi's CacheWarmer: the same request with a one-token cap and continuation disabled.
    const refresh = await streamClaudeCode(model, context([first]), {
      ...options,
      maxTokens: 1,
      maxRetries: 0,
      disableContinuation: true,
    } as never).result();
    assert.equal(refresh.stopReason, "length", refresh.errorMessage);
    assert.deepEqual(refresh.content, [{ type: "text", text: "O" }]);
    assert.equal(refresh.usage.input, 2);
    assert.equal(refresh.usage.output, 1);
    assert.equal(refresh.usage.cacheRead, 4000);
    assert.ok(refresh.usage.cost.total > 0);
    // It is still the session's last request, and its cache entry lives longer now.
    assert.equal(lastRequest(sessionId), remembered);
    assert.equal(remembered.answer, answer);
    assert.equal(remembered.cachedAt, refresh.timestamp);

    const afterRefresh = await spawned();
    assert.equal(afterRefresh.length, 2);
    assert.equal(afterRefresh[1]!.cap, "1");
    // The one-shot process is gone; the session's warm process is untouched.
    assert.equal(alive(afterRefresh[1]!.pid), false);
    assert.equal(alive(warm!.pid), true);
    assert.equal(cachedClaudeProcessCount(), 1);

    // The next real request continues on the warm process.
    const next = await streamClaudeCode(
      model,
      context([first, answer, { role: "user", content: [{ type: "text", text: "again" }], timestamp: 1 }]),
      options as never,
    ).result();
    assert.equal(next.stopReason, "stop", next.errorMessage);
    assert.deepEqual(next.content, [{ type: "text", text: "reply 2" }]);
    assert.equal((await spawned()).length, 2);
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
});

test('cacheRetention "none" runs on a one-shot process and leaves warm-process reuse to cached turns', async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-stream-"));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
import { ask, remember } from ${JSON.stringify(new URL("./fake-claude.mjs", import.meta.url).href)};
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({type: "control_response", response: {subtype: "success", request_id: frame.request_id, response: {models: []}}}));
    continue;
  }
  remember(frame);
  if (frame.type !== "user" || frame.shouldQuery === false) continue;
  const usage = {input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  await ask({id: "m_none", role: "assistant", content: [{type: "text", text: "ok"}], stop_reason: "end_turn", usage});
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, usage}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);

  try {
    const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
    const context = { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }] } as never;
    const run = (cacheRetention: "none" | "short") =>
      streamClaudeCode(model, context, {
        env: { PI_CLAUDE_CODE_COMMAND: executable },
        timeoutMs: 5_000,
        cacheRetention,
        sessionId: `retention-${cacheRetention}`,
      } as never).result();

    const uncached = await run("none");
    assert.equal(uncached.stopReason, "stop", uncached.errorMessage);
    assert.equal(cachedClaudeProcessCount(), 0, "no warm process is kept for cacheRetention none");

    const cached = await run("short");
    assert.equal(cached.stopReason, "stop", cached.errorMessage);
    assert.equal(cachedClaudeProcessCount(), 1, "a cached turn keeps its warm process");
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
});

test("answers a typed command's turn with its tool call, then its result, without starting Claude Code", async () => {
  const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
  // A missing executable: the turn would fail if it reached Claude Code.
  const options = { env: { PI_CLAUDE_CODE_COMMAND: "/nonexistent/claude" }, sessionId: "command-reply", timeoutMs: 5_000 } as never;
  const call = { id: "toolu_pi01", name: "Skill", arguments: { skill: "code-review" } };
  const asked = [
    { role: "system", content: "system", timestamp: 0 },
    { role: "user", content: [{ type: "text", text: "<command-name>/code-review</command-name>" }], timestamp: 1 },
  ];
  queueCommand("command-reply", "<command-name>/code-review</command-name>", "", call);
  const run = async (messages: unknown[]) => {
    const stream = streamClaudeCode(model, { messages } as never, options);
    const events: string[] = [];
    for await (const event of stream) events.push(event.type);
    return { events, message: await stream.result() };
  };

  const first = await run(asked);
  assert.deepEqual(first.events, ["start", "toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
  assert.equal(first.message.stopReason, "toolUse");
  assert.deepEqual(first.message.content, [{ type: "toolCall", ...call }]);

  queuedCommandCall("toolu_pi01")!.finish("Code review found no issues.");
  const ran = [
    ...asked,
    first.message,
    { role: "toolResult", toolCallId: "toolu_pi01", toolName: "Skill", content: [{ type: "text", text: "raw" }], isError: false, timestamp: 2 },
  ];
  const second = await run(ran);
  assert.deepEqual(second.events, ["start", "text_start", "text_delta", "text_end", "done"]);
  assert.equal(second.message.stopReason, "stop");
  assert.deepEqual(second.message.content, [{ type: "text", text: "Code review found no issues." }]);
  assert.equal(second.message.usage.input + second.message.usage.output, 0);

  // Handed out once: the same request again goes to Claude Code (here: fails to start it).
  assert.equal((await run(ran)).message.stopReason, "error");
});

test("recognizes a complete tool input however it is split", () => {
  const values = [{}, { a: 1 }, { path: 'a"}{\\', nested: { list: [1, { b: "]" }] } }, { text: "\\\\" }, { emoji: "\u{1f600}" }];
  for (const value of values) {
    const json = JSON.stringify(value);
    for (const size of [1, 2, 3, json.length]) {
      const progress = new JsonProgress();
      for (let at = 0; at < json.length; at += size) {
        const done = at + size >= json.length;
        assert.equal(progress.closes(json.slice(at, at + size)), done, `${json} in pieces of ${size}, at ${at}`);
      }
    }
  }
  assert.equal(new JsonProgress().closes(""), false);
});
