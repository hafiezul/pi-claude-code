/**
 * CPU the extension spends in Pi's process. No `claude` and no network.
 *
 *   npx tsx bench/cpu.ts
 *   BENCH_ROOT=/path/to/other/checkout npx tsx bench/cpu.ts
 */
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, ".."));
const load = (path: string) => import(pathToFileURL(join(root, path)).href);
const cli = (await load("src/claude-cli.ts")) as typeof import("../src/claude-cli.ts");
const relay = (await load("src/turn-relay.ts")) as typeof import("../src/turn-relay.ts");
const transcript = (await load("src/transcript.ts")) as typeof import("../src/transcript.ts");
const { streamClaudeCode } = (await load("src/stream.ts")) as typeof import("../src/stream.ts");

const MODEL_ID = "claude-opus-5-5";
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const round = (value: number) => Math.round(value * 100) / 100;
const report: Record<string, number> = {};

function time(name: string, iterations: number, run: () => void): void {
  for (let index = 0; index < 3; index++) run();
  const samples: number[] = [];
  for (let index = 0; index < iterations; index++) {
    const start = performance.now();
    run();
    samples.push(performance.now() - start);
  }
  report[name] = round(median(samples));
}

const model = { id: MODEL_ID, provider: "claude-code", api: "claude-code", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never;
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
/** Source code with braces and quotes, as real writes have. */
const words = 'if (ready) { items.push({ name: "a", tags: ["b"] }); } // a line\n';

/** A long agent session: 300 tool calls with 6 KB results, one 1.5 MB screenshot. */
const environment = [{ role: "system", content: [{ type: "text", text: "environment ".repeat(925) }] }];
const messages: unknown[] = [
  {
    role: "system",
    content: "You are a coding agent.",
    timestamp: 0,
    toolsAdded: Array.from({ length: 28 }, (_, index) => ({
      name: `tool_${index}`,
      description: "Describes the tool at length. ".repeat(80),
      parameters: { type: "object", properties: { path: { type: "string", description: "A path" }, limit: { type: "number" } }, required: ["path"] },
    })),
  },
  {
    role: "user",
    timestamp: 0,
    content: [
      { type: "text", text: "Fix the bug" },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgo".repeat(136_000) },
    ],
  },
];
const TURNS = 300;
for (let index = 0; index < TURNS; index++) {
  const native = {
    id: `msg_${index}`,
    type: "message",
    role: "assistant" as const,
    model: MODEL_ID,
    stop_reason: "tool_use",
    content: [
      { type: "thinking" as const, thinking: "I should look at the file. ".repeat(20), signature: "c2ln".repeat(150) },
      { type: "text" as const, text: "Reading the file next." },
      { type: "tool_use" as const, id: `toolu_${index}`, name: "mcp__pi__tool_1", input: { path: `/src/file-${index}.ts`, limit: 200 } },
    ],
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const output = {
    role: "assistant",
    provider: "claude-code",
    api: "claude-code",
    model: MODEL_ID,
    providerThinkingLevel: "high",
    stopReason: "toolUse",
    timestamp: 0,
    usage,
    content: [
      { type: "thinking", thinking: native.content[0]!.thinking, thinkingSignature: "c2ln".repeat(150) },
      { type: "text", text: "Reading the file next." },
      { type: "toolCall", id: `toolu_${index}`, name: "tool_1", arguments: { path: `/src/file-${index}.ts`, limit: 200 } },
    ],
  };
  messages.push({ ...output, diagnostics: [transcript.makeReplayDiagnostic(native as never, output as never, environment)] });
  messages.push({ role: "toolResult", toolCallId: `toolu_${index}`, toolName: "tool_1", isError: false, timestamp: 0, content: [{ type: "text", text: words.repeat(95) }] });
}
const history = messages as never[];

time("prepare request from history", 15, () => {
  const prepared = transcript.prepareMessages(history, model);
  transcript.prepareNativeTranscript(prepared, true);
  transcript.prepareFrames(prepared, new Set(), true);
  transcript.planEffortMessages(model, prepared, { reasoning: "high" } as never);
  transcript.getInitialSystemMessages(prepared);
});

const frames = transcript.prepareFrames(history, new Set(), true);
const wire = Buffer.from(
  JSON.stringify({
    model: MODEL_ID,
    system: [{ type: "text", text: "prompt ".repeat(4_000), cache_control: { type: "ephemeral", ttl: "1h" } }],
    tools: transcript.prepareNativeTranscript(history, true)!.requestTools,
    messages: frames.map((frame) => ({ role: frame.message.role, content: frame.message.content })),
  }),
);
time("rewrite request in the relay", 15, () => {
  cli.rewriteInitialRequest(wire, frames, environment, [], { active: "high", history: Array(TURNS).fill("high") }, undefined, true);
});

/** One response's SSE bytes, in the small chunks a socket delivers. */
function sse(events: Array<Record<string, unknown>>, chunkBytes: number): Buffer[] {
  const body = Buffer.from(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  const chunks: Buffer[] = [];
  for (let at = 0; at < body.length; at += chunkBytes) chunks.push(body.subarray(at, at + chunkBytes));
  return chunks;
}
const file = words.repeat(3_200); // a 200 KB Write
const json = JSON.stringify({ file_path: "/a.ts", content: file });
const deltas: Array<Record<string, unknown>> = [];
for (let at = 0; at < json.length; at += 24) {
  deltas.push({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: json.slice(at, at + 24) } });
}
const start = { type: "message_start", message: { id: "m", role: "assistant", model: MODEL_ID, content: [], usage: { input_tokens: 1, output_tokens: 1 } } };
const toolEvents = [
  start,
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_x", name: "mcp__pi__write", input: {} } },
  ...deltas,
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
];
for (const size of [1_400, 65_536]) {
  const chunks = sse(toolEvents, size);
  time(`parse 200 KB tool call SSE (${size} B chunks)`, 9, () => {
    const capture = new relay.AnthropicCapture();
    for (const chunk of chunks) capture.feed(chunk);
    capture.finish();
    if (!capture.complete) throw new Error("incomplete");
  });
}

// Whole turns through streamClaudeCode, with a fake Claude Code that streams on stdout.
const folder = await mkdtemp(join(tmpdir(), "pi-claude-code-bench-"));
const fake = join(folder, "fake-claude.mjs");
await writeFile(join(folder, "events.json"), JSON.stringify(toolEvents));
await writeFile(
  fake,
  `#!/usr/bin/env node
import readline from "node:readline";
import { readFileSync } from "node:fs";
if (process.argv.includes("auth")) { console.log(JSON.stringify({ loggedIn: true, subscriptionType: "max" })); process.exit(0); }
const write = JSON.parse(readFileSync(${JSON.stringify(join(folder, "events.json"))}, "utf8"));
const usage = { input_tokens: 1, output_tokens: 1 };
const small = [
  { type: "message_start", message: { id: "m", role: "assistant", content: [], usage } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
  { type: "message_stop" },
];
for await (const line of readline.createInterface({ input: process.stdin })) {
  const zero = line.includes('"shouldQuery":false');
  const frame = zero ? undefined : JSON.parse(line);
  if (zero) { console.log(JSON.stringify({ type: "result", num_turns: 0 })); continue; }
  if (frame.type !== "user") continue;
  const wantsWrite = JSON.stringify(frame.message.content).includes("write-a-file");
  const events = wantsWrite ? write : small;
  process.stdout.write(events.map((event) => JSON.stringify({ type: "stream_event", event })).join("\\n") + "\\n");
  const content = wantsWrite
    ? [{ type: "tool_use", id: "toolu_x", name: "mcp__pi__write", input: JSON.parse(write.filter((event) => event.delta?.partial_json).map((event) => event.delta.partial_json).join("")) }]
    : [{ type: "text", text: "ok" }];
  console.log(JSON.stringify({ type: "assistant", message: { id: "m", role: "assistant", content, stop_reason: wantsWrite ? "tool_use" : "end_turn", usage } }));
  console.log(JSON.stringify({ type: "result", subtype: wantsWrite ? "error_max_turns" : "success", is_error: wantsWrite, usage }));
}
`,
);
await chmod(fake, 0o755);

async function turn(list: unknown[], sessionId?: string): Promise<{ cpu: number; message: any }> {
  const before = process.cpuUsage();
  const stream = streamClaudeCode(model, { messages: list } as never, { reasoning: "high", sessionId, env: { PI_CLAUDE_CODE_COMMAND: fake } } as never);
  for await (const _event of stream);
  const message = await stream.result();
  if (message.stopReason === "error") throw new Error(message.errorMessage);
  const used = process.cpuUsage(before);
  return { cpu: (used.user + used.system) / 1_000, message };
}
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
try {
  await turn([user("warm up")]);
  const writes: number[] = [];
  for (let index = 0; index < 5; index++) writes.push((await turn([user("write-a-file")])).cpu);
  report["CPU: turn that streams a 200 KB Write"] = round(median(writes));

  // Each prompt continues one warm process, as consecutive prompts in a session do.
  const list = [...messages, user("next")];
  const warm: number[] = [];
  let first = 0;
  for (let index = 0; index < 8; index++) {
    // Pi hands providers a fresh copy of the history on every turn.
    const { cpu, message } = await turn(structuredClone(list), "bench");
    if (index === 0) first = cpu;
    else warm.push(cpu);
    list.push(message, user(`next ${index}`));
  }
  report["CPU: first turn, long session (replay)"] = round(first);
  report["CPU: warm turn, long session"] = round(median(warm));

  // What this checkout itself stores: 30 more turns after one that holds the snapshot.
  const grown = messages.slice(0, 4);
  let stored = 0;
  for (let index = 0; index < 30; index++) {
    grown.push(user(`more ${index}`));
    const { message } = await turn(structuredClone(grown), "stored");
    stored += JSON.stringify(message.diagnostics).length;
    grown.push(message);
  }
  report["bytes: replay data stored per turn"] = Math.round(stored / 30);
} finally {
  await cli.closeClaudeProcesses();
  await rm(folder, { recursive: true, force: true });
}
console.log(JSON.stringify(report, null, 2));
