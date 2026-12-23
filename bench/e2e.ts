/**
 * Latency the extension adds before a model request leaves the machine, with the real,
 * logged-in `claude` and a local fake upstream. Nothing is sent to Anthropic.
 *
 *   npx tsx bench/e2e.ts            this checkout
 *   BENCH_ROOT=/path/to/other/checkout npx tsx bench/e2e.ts
 *
 * Simulates an agent loop: each response calls a tool, the "tool" takes TOOL_MS, and the
 * next turn carries its result. Reports the time from the request to its arrival upstream,
 * and from the upstream's last byte to the turn being handed back to Pi.
 *
 * MODEL_MS is how long the fake model takes to write the tool call, TOOL_MS how long the
 * tool runs. PROCESSES=1 also counts `claude` processes (polling `ps`, so ignore its times).
 * SIDE_EFFECTS=1 works in a small git project where each tool call commits, leaves a dirty
 * file, and adds a skill and a CLAUDE.md, in case Claude Code reads any of that on startup.
 * BODIES=file writes every upstream request, without per-process ids, to compare checkouts.
 */
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { subscribe } from "node:diagnostics_channel";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, ".."));
const load = (path: string) => import(pathToFileURL(join(root, path)).href);
const { runClaudeRequest, closeClaudeProcesses } = (await load("src/claude-cli.ts")) as typeof import("../src/claude-cli.ts");
const transcript = (await load("src/transcript.ts")) as typeof import("../src/transcript.ts");

const EXCHANGES = Number(process.env.EXCHANGES ?? 40);
const TOOL_TURNS = Number(process.env.TOOL_TURNS ?? 8);
const TOOL_MS = (process.env.TOOL_MS ?? "0,300,1500").split(",").map(Number);
/** How long the fake model takes to stream a tool call. */
const MODEL_MS = Number(process.env.MODEL_MS ?? 600);
const MODEL = "claude-haiku-5-5";
/** Claude Code's own tools to declare, as Claude Code mode does. CLAUDE_TOOLS= declares none. */
const CLAUDE_TOOLS = (process.env.CLAUDE_TOOLS ?? "Read,Edit,Write,Bash,Glob,Grep,Skill,Agent").split(",").filter(Boolean);

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** A request without what differs between any two Claude Code processes. */
function comparable(body: any): unknown {
  delete body.metadata;
  for (const block of body.system ?? []) {
    if (block.text?.startsWith("x-anthropic-billing-header:")) block.text = "billing header";
  }
  return body;
}
const bodies: unknown[] = [];

const seen = new Set<string>();
let peak = 0;
if (process.env.PROCESSES) {
  setInterval(() => {
    execFile("ps", ["-A", "-o", "pid=,ppid=,args="], { maxBuffer: 1 << 26 }, (_error, stdout) => {
      const mine = stdout.split("\n").flatMap((line) => {
        const [, pid, parent, args] = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line) ?? [];
        return pid && Number(parent) === process.pid && args!.includes("--input-format") ? [pid] : [];
      });
      for (const pid of mine) seen.add(pid);
      peak = Math.max(peak, mine.length);
    });
  }, 40).unref();
}

/** HTTP requests `claude` makes to the relay, during a turn and while a process waits for one. */
const relayHits = { duringTurns: 0, idle: 0, idlePaths: [] as string[] };
let inTurn = false;
subscribe("http.server.request.start", (event) => {
  const { request, server: target } = event as { request: http.IncomingMessage; server: http.Server };
  if (target === server) return;
  if (inTurn) relayHits.duringTurns += 1;
  else {
    relayHits.idle += 1;
    relayHits.idlePaths.push(`${request.method} ${request.url?.replace(/\/turn\/[^/]+/u, "")}`);
  }
});

let arrivedAt = 0;
let finishedAt = 0;
let requests = 0;
let answer: "tool" | "text" = "tool";
const server = http.createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  arrivedAt = performance.now();
  if (process.env.BODIES) bodies.push(comparable(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
  requests += 1;
  const send = (event: Record<string, unknown>) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.writeHead(200, { "content-type": "text/event-stream" });
  const usage = { input_tokens: 1, output_tokens: 1 };
  send({
    type: "message_start",
    message: { id: `msg_${requests}`, type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage },
  });
  const tool = answer === "tool";
  send({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
  send({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: `thought ${requests}` } });
  send({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: Buffer.from(`signature ${requests}`).toString("base64") } });
  send({ type: "content_block_stop", index: 0 });
  send({
    type: "content_block_start",
    index: 1,
    content_block: tool ? { type: "tool_use", id: `toolu_${requests}`, name: "mcp__pi__probe", input: {} } : { type: "text", text: "" },
  });
  await sleep(MODEL_MS);
  send({
    type: "content_block_delta",
    index: 1,
    delta: tool ? { type: "input_json_delta", partial_json: '{"path":"a"}' } : { type: "text_delta", text: "done" },
  });
  send({ type: "content_block_stop", index: 1 });
  send({ type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
  send({ type: "message_stop" });
  finishedAt = performance.now();
  response.end();
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const upstreamUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

type Message = Parameters<typeof transcript.prepareFrames>[0][number];
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 }) as Message;
/** The message Pi keeps for a response, with the replay data the extension stores in it. */
function reply(native: { content: any[]; model?: string }, initialSystemMessages?: unknown[]): Message {
  const output = {
    role: "assistant",
    provider: "claude-code",
    api: "claude-code",
    model: MODEL,
    timestamp: 0,
    content: native.content.map((block) =>
      block.type === "tool_use"
        ? { type: "toolCall", id: block.id, name: block.name.replace(transcript.TOOL_PREFIX, ""), arguments: block.input }
        : block.type === "thinking"
          ? { type: "thinking", thinking: block.thinking, thinkingSignature: block.signature }
          : { type: "text", text: block.text },
    ),
  };
  return { ...output, diagnostics: [transcript.makeReplayDiagnostic(native as never, output as never, initialSystemMessages)] } as never;
}
const history: Message[] = [];
for (let index = 0; index < EXCHANGES; index++) {
  history.push(user(`question ${index} ${"lorem ipsum ".repeat(100)}`));
  history.push(reply({ model: MODEL, content: [{ type: "text", text: `answer ${index} ${"dolor sit ".repeat(100)}` }] }));
}

/** The same path for every checkout: Claude Code tells the model its working directory. */
let cwd = process.cwd();
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" },
    stdio: "ignore",
  });
if (process.env.SIDE_EFFECTS) {
  const project = "/tmp/pi-claude-code-bench-project";
  rmSync(project, { recursive: true, force: true });
  mkdirSync(project);
  cwd = realpathSync(project);
  git("init", "-b", "main");
  git("commit", "--allow-empty", "-m", "start");
}
let effects = 0;
function sideEffects(): void {
  if (!process.env.SIDE_EFFECTS) return;
  effects += 1;
  appendFileSync(join(cwd, "tracked.txt"), `${effects}\n`);
  git("add", "tracked.txt");
  git("commit", "-m", `change ${effects}`);
  appendFileSync(join(cwd, "tracked.txt"), "dirty\n");
  mkdirSync(join(cwd, ".claude/skills", `skill-${effects}`), { recursive: true });
  writeFileSync(join(cwd, ".claude/skills", `skill-${effects}`, "SKILL.md"), `---\nname: skill-${effects}\ndescription: Skill ${effects}\n---\nDo it.\n`);
  writeFileSync(join(cwd, "CLAUDE.md"), `Rule ${effects}\n`);
}

const PROBE_SCHEMA = { type: "object", properties: { path: { type: "string" } } };
async function ask(messages: Message[], sessionId: string, kind: "tool" | "text") {
  answer = kind;
  const start = performance.now();
  inTurn = true;
  const output = await runClaudeRequest({
    model: MODEL,
    cwd,
    // Pi hands providers a fresh copy of the history on every turn.
    frames: transcript.prepareFrames(structuredClone(messages), new Set(), true),
    systemPrompt: "You are a benchmark.",
    manifest: [{ name: "probe", description: "Probe", inputSchema: PROBE_SCHEMA }],
    // The provider sends the whole tool list itself. OWN_TOOLS=0 measures the fallback, where
    // Claude Code declares Pi's tools from an MCP server.
    extraBody: process.env.OWN_TOOLS === "0" ? {} : { tools: [{ name: "mcp__pi__probe", description: "Probe", input_schema: PROBE_SCHEMA }] },
    claudeTools: CLAUDE_TOOLS,
    upstreamUrl,
    sessionId,
    keepThinking: true,
    initialSystemMessages: transcript.getInitialSystemMessages(messages),
  });
  inTurn = false;
  return { output, before: arrivedAt - start, after: performance.now() - finishedAt };
}

let expected = 0;
for (const toolMs of TOOL_MS) {
  const sessionId = `bench-${toolMs}`;
  const messages = [...history, user("go")];
  const before: number[] = [];
  const after: number[] = [];
  let first = 0;
  for (let turn = 0; turn <= TOOL_TURNS; turn++) {
    const kind = turn === TOOL_TURNS ? "text" : "tool";
    const result = await ask(messages, sessionId, kind);
    expected += 1;
    if (turn === 0) first = result.before;
    else before.push(result.before);
    after.push(result.after);
    messages.push(reply(result.output.message as never, result.output.initialSystemMessages));
    if (kind === "tool") {
      const call = result.output.message.content.find((block) => block.type === "tool_use") as { id: string };
      messages.push({ role: "toolResult", toolCallId: call.id, toolName: "probe", isError: false, content: [{ type: "text", text: "result" }], timestamp: 0 } as Message);
      await sleep(toolMs);
      sideEffects();
    }
  }
  console.log(
    JSON.stringify({
      modelMs: MODEL_MS,
      toolMs,
      firstRequestMs: Math.round(first),
      afterToolMs: Math.round(median(before)),
      afterToolRange: [Math.round(Math.min(...before)), Math.round(Math.max(...before))],
      handBackMs: Math.round(median(after)),
    }),
  );
  await closeClaudeProcesses(sessionId);
}

// A tool call whose result never comes: the user edits the prompt instead.
await ask([user("one")], "abandoned", "tool");
await sleep(1_000);
await ask([user("another")], "abandoned", "text");
expected += 2;
await sleep(500);
console.log(JSON.stringify({ upstreamRequests: requests, expected, relayHits, ...(process.env.PROCESSES ? { claudeProcesses: seen.size, peak } : {}) }));
await closeClaudeProcesses();
if (process.env.BODIES) writeFileSync(process.env.BODIES, bodies.map((body) => JSON.stringify(body)).join("\n"));
server.close();
server.closeAllConnections();
process.exit(requests === expected ? 0 : 1);
