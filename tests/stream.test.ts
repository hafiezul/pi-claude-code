import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cachedClaudeProcessCount, closeClaudeProcesses } from "../src/claude-cli.ts";
import { CLAUDE_CODE_MODELS } from "../src/model-catalog.ts";
import { clearSessionOptions, updateSessionOptions } from "../src/claude-session-options.ts";
import { ADVISOR_REVIEWED, advisorForRequest, advisorModelName, advisorOutcome, streamClaudeCode } from "../src/stream.ts";
import { prepareFrames } from "../src/transcript.ts";
import { queueCommand, queuedCommandCall } from "../src/command-reply.ts";

test("hands Pi a tool call for a tool it never declared", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-stream-"));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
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
  if (frame.type !== "user") continue;
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  const content = [{type: "tool_use", id: "tool_fake", name: "mcp__pi__aggregate_rum_events", input: {query: "*"}}];
  const events = [
    {type: "message_start", message: {id: "m_fake", role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: {type: "tool_use", id: "tool_fake", name: "mcp__pi__aggregate_rum_events", input: {}}},
    {type: "content_block_delta", index: 0, delta: {type: "input_json_delta", partial_json: '{"query":"*"}'}},
    {type: "content_block_stop", index: 0},
    {type: "message_delta", delta: {stop_reason: "tool_use"}, usage},
    {type: "message_stop"}
  ];
  for (const event of events) console.log(JSON.stringify({type: "stream_event", event}));
  console.log(JSON.stringify({type: "assistant", message: {id: "m_fake", role: "assistant", content, stop_reason: "tool_use", usage}}));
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
        messages: [{ role: "user", content: [{ type: "text", text: "count errors" }], timestamp: 0 }],
        tools: [{ name: "mcp__datadog__aggregate_rum_events", description: "Aggregate RUM", parameters: { type: "object" } }],
      } as never,
      { env: { PI_CLAUDE_CODE_COMMAND: executable }, timeoutMs: 5_000, cacheRetention: "none" } as never,
    );
    const message = await stream.result();
    assert.equal(message.stopReason, "toolUse", message.errorMessage);
    assert.deepEqual(
      message.content.map((block) => (block.type === "toolCall" ? [block.name, block.arguments] : block.type)),
      [["aggregate_rum_events", { query: "*" }]],
    );
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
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
  const events = [
    {type: "message_start", message: {id, role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: {type: "text", text: ""}},
    {type: "content_block_delta", index: 0, delta: {type: "text_delta", text}},
    {type: "content_block_stop", index: 0},
    {type: "message_delta", delta: {stop_reason: stop}, usage},
    {type: "message_stop"}
  ];
  for (const event of events) console.log(JSON.stringify({type: "stream_event", event}));
  console.log(JSON.stringify({type: "assistant", message: {id, role: "assistant", content: [{type: "text", text}], stop_reason: stop, usage}}));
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
  if (frame.type !== "user" || frame.shouldQuery === false) continue;
  const usage = {input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  const events = [
    {type: "message_start", message: {id: "m_none", role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: {type: "text", text: ""}},
    {type: "content_block_delta", index: 0, delta: {type: "text_delta", text: "ok"}},
    {type: "content_block_stop", index: 0},
    {type: "message_delta", delta: {stop_reason: "end_turn"}, usage},
    {type: "message_stop"}
  ];
  for (const event of events) console.log(JSON.stringify({type: "stream_event", event}));
  console.log(JSON.stringify({type: "assistant", message: {id: "m_none", role: "assistant", content: [{type: "text", text: "ok"}], stop_reason: "end_turn", usage}}));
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

test("shows the server-side advisor as Claude Code does, and replays it natively", async () => {
  updateSessionOptions("advisor-display-test", { advisorModel: "opus" });
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-advisor-"));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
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
  if (frame.type !== "user") continue;
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  const result = {type: "advisor_tool_result", tool_use_id: "srvtoolu_1", content: {type: "advisor_redacted_result", encrypted_content: "opaque"}};
  const content = [
    {type: "server_tool_use", id: "srvtoolu_1", name: "advisor", input: {}},
    result,
    {type: "text", text: "Done."}
  ];
  const events = [
    {type: "message_start", message: {id: "m_adv", role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: {type: "server_tool_use", id: "srvtoolu_1", name: "advisor", input: {}}},
    {type: "content_block_stop", index: 0},
    {type: "content_block_start", index: 1, content_block: result},
    {type: "content_block_stop", index: 1},
    {type: "content_block_start", index: 2, content_block: {type: "text", text: ""}},
    {type: "content_block_delta", index: 2, delta: {type: "text_delta", text: "Done."}},
    {type: "content_block_stop", index: 2},
    {type: "message_delta", delta: {stop_reason: "end_turn"}, usage},
    {type: "message_stop"}
  ];
  for (const event of events) console.log(JSON.stringify({type: "stream_event", event}));
  console.log(JSON.stringify({type: "assistant", message: {id: "m_adv", role: "assistant", content, stop_reason: "end_turn", usage}}));
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, result: "Done.", usage}));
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
            toolsAdded: [{ name: "lookup", description: "Look something up", parameters: { type: "object" } }],
            timestamp: 0,
          },
          { role: "user", content: [{ type: "text", text: "check my plan" }], timestamp: 0 },
        ],
      } as never,
      {
        env: { PI_CLAUDE_CODE_COMMAND: executable },
        timeoutMs: 5_000,
        cacheRetention: "none",
        sessionId: "advisor-display-test",
      } as never,
    );
    const seen: string[] = [];
    for await (const event of stream) {
      if (event.type === "text_delta") seen.push("delta:" + event.delta);
      else if (event.type === "text_end") seen.push("end:" + event.content);
      else if (event.type === "text_start") seen.push("start");
    }
    // "Advising using Opus 5.5" shows while the advisor runs; the outcome line follows when the result arrives.
    const shown = "Advising using Opus 5.5  \n⎿  " + ADVISOR_REVIEWED;
    assert.deepEqual(seen, [
      "start", "delta:Advising using Opus 5.5", "delta:  \n⎿  " + ADVISOR_REVIEWED, "end:" + shown,
      "start", "delta:Done.", "end:Done.",
    ]);
    const message = await stream.result();
    assert.equal(message.stopReason, "stop", message.errorMessage);
    assert.deepEqual(message.content, [
      { type: "text", text: shown, advisor: true },
      { type: "text", text: "Done." },
    ]);

    // Replay sends the native advisor blocks, never the display text.
    const history = [
      { role: "user", content: [{ type: "text", text: "check my plan" }], timestamp: 0 },
      message,
      { role: "user", content: [{ type: "text", text: "thanks" }], timestamp: 1 },
    ] as never;
    const replayed = JSON.stringify(prepareFrames(history)[1]!.message.content);
    assert.match(replayed, /"server_tool_use"/u);
    assert.match(replayed, /"advisor_tool_result"/u);
    assert.doesNotMatch(replayed, /Advisor has reviewed|Advising/u);

    // Without the native carrier (an edited message), the display text is still left out.
    const edited = [
      { role: "user", content: [{ type: "text", text: "check my plan" }], timestamp: 0 },
      { ...message, diagnostics: [] },
      { role: "user", content: [{ type: "text", text: "thanks" }], timestamp: 1 },
    ] as never;
    assert.deepEqual(prepareFrames(edited)[1]!.message.content, [{ type: "text", text: "Done." }]);
  } finally {
    clearSessionOptions("advisor-display-test");
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
});

test("leaves the advisor out of a request with no loaded tool, such as Pi's compaction summary", () => {
  // Anthropic rejects a request whose tools are all deferred, and the advisor is deferred.
  assert.equal(advisorForRequest("opus", []), undefined, "no tools at all");
  assert.equal(advisorForRequest("opus", [{ name: "later", defer_loading: true }]), undefined, "only deferred tools");
  assert.equal(advisorForRequest("opus", [{ name: "lookup" }]), "opus");
  assert.equal(advisorForRequest("opus", undefined), "opus", "Claude Code's own tool list stands");
  assert.equal(advisorForRequest(undefined, [{ name: "lookup" }]), undefined);
});

test("names the advisor and words its outcome the way Claude Code does", () => {
  assert.equal(advisorModelName("claude-opus-5-5"), "Opus 5.5");
  assert.equal(advisorModelName("claude-fable-5-2"), "Fable 5.2");
  assert.equal(advisorModelName("claude-sonnet-5-5"), "Sonnet 5.5");
  assert.equal(advisorModelName("gpt-5"), undefined);
  assert.equal(
    advisorOutcome({ content: { type: "advisor_tool_result_error", error_code: "overloaded" } }),
    "Advisor unavailable (overloaded)",
  );
  assert.equal(advisorOutcome({ content: { type: "advisor_result", text: "advice" } }), ADVISOR_REVIEWED);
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
