/**
 * What one more tool call costs as a session grows, with the real, logged-in `claude` and a
 * local fake upstream. Nothing is sent to Anthropic.
 *
 *   npx tsx bench/scale.ts
 *   BENCH_ROOT=/path/to/other/checkout npx tsx bench/scale.ts
 *
 * TURNS lists the session lengths in tool calls, RESULT_CHARS is the size of each result and
 * CALLS how many more tool calls are measured. Every value is per measured tool call: CPU of
 * Pi's process and of all processes below it (read from `ps` ten times a second), processes
 * started, and the peak memory and number of processes. IMAGE=1 returns a small image from
 * every third call, STEER=1 adds a prompt of the user after every fifth, and FRESH=n closes the
 * process after every n-th. BODIES=file writes every upstream request, without per-process ids.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, ".."));
const load = (path: string) => import(pathToFileURL(join(root, path)).href);
const { runClaudeRequest, closeClaudeProcesses } = (await load("src/claude-cli.ts")) as typeof import("../src/claude-cli.ts");
const transcript = (await load("src/transcript.ts")) as typeof import("../src/transcript.ts");

const TURNS = (process.env.TURNS ?? "50,500,2000").split(",").map(Number);
const CALLS = Number(process.env.CALLS ?? 8);
const RESULT_CHARS = Number(process.env.RESULT_CHARS ?? 3_000);
const MODEL_MS = Number(process.env.MODEL_MS ?? 600);
const TOOL_MS = Number(process.env.TOOL_MS ?? 300);
const MODEL = process.env.MODEL ?? "claude-opus-5-5";
const CLAUDE_TOOLS = ["Read", "Edit", "Write", "Bash", "Glob", "Grep", "Skill", "Agent", "TaskCreate", "TaskUpdate"];
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const bodies: unknown[] = [];

function comparable(body: any): unknown {
  delete body.metadata;
  for (const block of body.system ?? []) {
    if (block.text?.startsWith("x-anthropic-billing-header:")) block.text = "billing header";
  }
  return body;
}

/** The calls the fake model makes, in turn. Claude Code tidies the input of the first and the third. */
const plans = [
  [["Write", { file_path: "/src/a.ts", content: "line   \nnext  \n" }]],
  [["mcp__pi__probe", { path: "a" }]],
  [["Bash", { command: "ls", timeout: "5000" }]],
  [["Grep", { pattern: "x" }], ["mcp__pi__probe", { path: "b" }]],
] as Array<Array<[string, Record<string, unknown>]>>;

let arrivedAt = 0;
let requests = 0;
let bodyBytes = 0;
let final = false;
const server = http.createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  arrivedAt = performance.now();
  bodyBytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  if (process.env.BODIES) bodies.push(comparable(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
  const id = ++requests;
  const send = (event: Record<string, unknown>) => response.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
  response.writeHead(200, { "content-type": "text/event-stream" });
  const usage = { input_tokens: 1, output_tokens: 1 };
  send({ type: "message_start", message: { id: "msg_" + id, type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage } });
  send({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
  send({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "thought " + id } });
  send({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: Buffer.from("signature " + id).toString("base64") } });
  send({ type: "content_block_stop", index: 0 });
  const calls = final ? [] : plans[id % plans.length]!;
  if (final) {
    send({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
    send({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "done" } });
    send({ type: "content_block_stop", index: 1 });
  }
  for (const [at, [name, input]] of calls.entries()) {
    send({ type: "content_block_start", index: 1 + at, content_block: { type: "tool_use", id: "toolu_" + id + "_" + at, name, input: {} } });
    if (at === 0) await sleep(MODEL_MS);
    send({ type: "content_block_delta", index: 1 + at, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
    send({ type: "content_block_stop", index: 1 + at });
  }
  send({ type: "message_delta", delta: { stop_reason: final ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } });
  send({ type: "message_stop" });
  response.end();
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const upstreamUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

type Message = Parameters<typeof transcript.prepareFrames>[0][number];
const claudeNames = new Set(CLAUDE_TOOLS);
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 }) as Message;
const text = (seed: string, length: number) => (seed + " const value = items.map((item) => item.name);\n").repeat(Math.ceil(length / 50)).slice(0, length);
const result = (id: string, seed: string, image = false) =>
  ({
    role: "toolResult",
    toolCallId: id,
    toolName: "probe",
    isError: false,
    content: [{ type: "text", text: text(seed, RESULT_CHARS) }, ...(image ? [{ type: "image", mimeType: "image/png", data: PNG }] : [])],
    timestamp: 0,
  }) as Message;
function reply(native: { content: any[]; model?: string }, initialSystemMessages?: unknown[], dateReminder?: string, reminders?: unknown[]): Message {
  const output = {
    role: "assistant",
    provider: "claude-code",
    api: "claude-code",
    model: MODEL,
    providerThinkingLevel: "high",
    timestamp: 0,
    content: native.content.map((block) =>
      block.type === "tool_use"
        ? { type: "toolCall", id: block.id, name: block.name.replace(transcript.TOOL_PREFIX, ""), arguments: block.input }
        : block.type === "thinking"
          ? { type: "thinking", thinking: block.thinking, thinkingSignature: block.signature }
          : { type: "text", text: block.text },
    ),
  };
  return { ...output, diagnostics: [transcript.makeReplayDiagnostic(native as never, output as never, initialSystemMessages, dateReminder, reminders)] } as never;
}

const PROBE_SCHEMA = { type: "object", properties: { path: { type: "string" } } };
async function ask(messages: Message[], sessionId: string) {
  const start = performance.now();
  const cpu = process.cpuUsage();
  // Pi hands providers a fresh copy of the history on every turn.
  const prepared = transcript.prepareMessages(structuredClone(messages) as never, { id: MODEL, provider: "claude-code", api: "claude-code" } as never);
  const output = await runClaudeRequest({
    model: MODEL,
    frames: transcript.prepareFrames(prepared, claudeNames, true),
    systemPrompt: "You are a benchmark.",
    manifest: [{ name: "probe", description: "Probe", inputSchema: PROBE_SCHEMA }],
    // As the provider does: the request brings its own tool list.
    extraBody: { tools: [{ name: "mcp__pi__probe", description: "Probe", input_schema: PROBE_SCHEMA }] },
    claudeTools: CLAUDE_TOOLS,
    upstreamUrl,
    sessionId,
    keepThinking: true,
    initialSystemMessages: transcript.getInitialSystemMessages(prepared),
    dateReminders: transcript.getDateReminders(prepared),
    reminders: transcript.getReminders?.(prepared),
    effortPlan: transcript.planEffortMessages({ id: MODEL, provider: "claude-code" } as never, prepared, { reasoning: "high" } as never),
  });
  return { output, wait: arrivedAt - start, cpu };
}

interface Sample { at: number; processes: Map<number, { parent: number; rss: number; cpu: number; claude: boolean }> }
/** Everything below this process except the sampler, from the sampler's log. */
function readSamples(file: string, sampler: number): Sample[] {
  return readFileSync(file, "utf8").split(/^@@@ /mu).slice(1, -1).map((part) => {
    const [at, ...lines] = part.trim().split("\n");
    const all = new Map<number, { parent: number; rss: number; cpu: number; claude: boolean }>();
    for (const line of lines) {
      const [, pid, parent, rss, minutes, seconds, args] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+):([\d.]+)\s+(.*)$/u.exec(line) ?? [];
      if (pid) all.set(Number(pid), { parent: Number(parent), rss: Number(rss), cpu: Number(minutes) * 60_000 + Number(seconds) * 1_000, claude: args!.includes("--input-format") });
    }
    const below = (pid: number): boolean => {
      for (let at = all.get(pid), steps = 0; at && steps < 20; at = all.get(at.parent), steps++) if (at.parent === process.pid) return true;
      return false;
    };
    const samplerTree = (pid: number): boolean => pid === sampler || (all.has(pid) && samplerTree(all.get(pid)!.parent));
    return { at: Number(at), processes: new Map([...all].filter(([pid]) => below(pid) && !samplerTree(pid))) };
  });
}
// A folder of its own, so that other sessions' files aren't counted.
const temporary = mkdtempSync(join(tmpdir(), "pi-scale-"));
process.env.TMPDIR = temporary;
process.on("exit", () => rmSync(temporary, { recursive: true, force: true }));
const folders = () => readdirSync(temporary).filter((name) => name.startsWith("pi-claude-code-")).length;

for (const turns of TURNS) {
  const sessionId = "scale-" + turns;
  final = false;
  requests = 0;
  const messages: Message[] = [user("Fix the bug")];
  for (let index = 0; index < turns; index++) {
    const id = "toolu_h" + index;
    messages.push(
      reply({
        model: MODEL,
        content: [
          { type: "thinking", thinking: "I should look at the next file.", signature: "c2lnbmF0dXJl" },
          { type: "tool_use", id, name: index % 2 ? "Bash" : "mcp__pi__probe", input: index % 2 ? { command: "cat " + index } : { path: "file-" + index } },
        ],
      }),
      result(id, "line " + index),
    );
  }
  messages.push(reply({ model: MODEL, content: [{ type: "text", text: "All done." }] }), user("Go on"));

  // Settle: the first request always replays everything into a fresh process.
  const first = await ask(messages, sessionId);
  const answer = async (output: Awaited<ReturnType<typeof ask>>["output"]) => {
    messages.push(reply(output.message as never, output.initialSystemMessages, output.dateReminder, output.reminders));
    await sleep(TOOL_MS);
    let index = 0;
    for (const block of output.message.content) {
      if (block.type === "tool_use") messages.push(result(block.id, "new " + block.id, !!process.env.IMAGE && requests % 3 === 0 && index++ === 0));
    }
    if (process.env.STEER && requests % 5 === 0) messages.push(user("Also look at the tests"));
    // The next request then replays everything into a fresh process, as after an expiry.
    if (process.env.FRESH && requests % Number(process.env.FRESH) === 0) await closeClaudeProcesses(sessionId);
  };
  await answer(first.output);
  await sleep(3_000);

  const folder = mkdtempSync(join(tmpdir(), "scale-bench-"));
  const log = join(folder, "ps.log");
  const sampler = spawn("sh", ["-c", 'while :; do echo "@@@ $(perl -MTime::HiRes=time -e "print int(time*1000)")"; ps -A -o pid=,ppid=,rss=,time=,args= | cut -c1-200; sleep 0.1; done > "$0"', log], { stdio: "ignore" });
  await sleep(400);
  const waits: number[] = [];
  const cpuStart = process.cpuUsage();
  const from = Date.now();
  let peakFolders = 0;
  for (let call = 0; call < CALLS; call++) {
    const { output, wait } = await ask(messages, sessionId);
    waits.push(wait);
    peakFolders = Math.max(peakFolders, folders());
    await answer(output);
  }
  // Work that a call left running still belongs to it.
  await sleep(Math.min(10_000, 1_500 + turns * 4));
  const own = process.cpuUsage(cpuStart);
  await sleep(300);
  sampler.kill();
  const samples = readSamples(log, sampler.pid!);
  rmSync(folder, { recursive: true, force: true });

  const base = samples.filter((sample) => sample.at < from).at(-1)!;
  const cpuOf = new Map<number, number>();
  const claudes = new Set<number>();
  for (const { processes } of samples) for (const [pid, entry] of processes) {
    cpuOf.set(pid, Math.max(cpuOf.get(pid) ?? 0, entry.cpu));
    if (entry.claude && !base.processes.has(pid)) claudes.add(pid);
  }
  const below = [...cpuOf].reduce((sum, [pid, cpu]) => sum + cpu - (base.processes.get(pid)?.cpu ?? 0), 0);
  const rss = samples.map(({ processes }) => [...processes.values()].reduce((sum, entry) => sum + entry.rss, 0) / 1024);
  (globalThis as { gc?: () => void }).gc?.();
  const memory = process.memoryUsage();
  final = true;
  const last = await ask(messages, sessionId);
  if (last.output.message.stop_reason !== "end_turn") throw new Error("unexpected answer");
  console.log(
    JSON.stringify({
      turns,
      requestMB: Math.round(bodyBytes / 1e5) / 10,
      waitMs: Math.round(median(waits)),
      waitRange: [Math.round(Math.min(...waits)), Math.round(Math.max(...waits))],
      piCpuMs: Math.round((own.user + own.system) / 1_000 / CALLS),
      claudeCpuMs: Math.round(below / CALLS),
      claudesStarted: claudes.size,
      peakProcesses: Math.max(...samples.map(({ processes }) => processes.size)),
      peakChildrenMB: Math.round(Math.max(...rss)),
      idleChildrenMB: Math.round(rss.at(-1)!),
      piHeapMB: Math.round(memory.heapUsed / 1e6),
      piRssMB: Math.round(memory.rss / 1e6),
      peakFolders,
    }),
  );
  await closeClaudeProcesses(sessionId);
}
if (process.env.BODIES) writeFileSync(process.env.BODIES, bodies.map((body) => JSON.stringify(body)).join("\n"));
server.close();
server.closeAllConnections();
process.exit(0);
