/**
 * What the extension makes of Anthropic's prompt cache over a working day: real `pi` and
 * real, logged-in `claude`, a scripted model and a local model of the cache
 * (prompt-cache.ts). Nothing is sent to Anthropic: redirect.mjs sends the requests here, and
 * without it in place no prompt is run. That needs a `pi` that runs on Node, as npm installs
 * it. The clock is simulated, so hour-long breaks take no time.
 *
 *   npx tsx bench/cache.ts              this checkout
 *   BENCH_ROOT=/path/to/other/checkout npx tsx bench/cache.ts
 *
 * Runs with your own Pi settings, skills and instruction files, since those make up most of
 * the prompt. RESULTS=file writes every request's numbers, BODIES=file the requests.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PromptCache, weighted, type CacheUsage } from "./prompt-cache.ts";

const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, ".."));
const MODEL = process.env.MODEL ?? "claude-haiku-5-5";
/** Characters a tool call returns: about 7,000 tokens. */
const RESULT_CHARS = Number(process.env.RESULT_CHARS ?? 25_000);

interface Step {
  /** Minutes since the previous step ended. */
  after: number;
  session: "A" | "B" | "C";
  toolCalls: number;
  what: string;
}
const DAY: Step[] = [
  { after: 0, session: "A", toolCalls: 6, what: "new session, worktree A" },
  { after: 2, session: "A", toolCalls: 3, what: "follow-up after 2 min" },
  { after: 12, session: "A", toolCalls: 3, what: "follow-up after 12 min" },
  { after: 1, session: "B", toolCalls: 3, what: "new session, worktree B" },
  { after: 35, session: "A", toolCalls: 3, what: "follow-up after 36 min" },
  { after: 1, session: "C", toolCalls: 3, what: "new session, worktree C" },
  { after: 20, session: "B", toolCalls: 2, what: "follow-up after 57 min" },
  { after: 90, session: "A", toolCalls: 1, what: "follow-up after 112 min" },
];

const work = realpathSync(mkdtempSync(join(tmpdir(), "pi-claude-code-cache-bench-")));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
const project = join(work, "project");
execFileSync("git", ["init", "-q", "-b", "main", project]);
// A project skill: Pi lists it by its full path, which differs between the worktrees.
const skill = join(project, ".agents/skills/release-notes");
mkdirSync(skill, { recursive: true });
writeFileSync(join(skill, "SKILL.md"), "---\nname: release-notes\ndescription: Write this project's release notes.\n---\n\nList the changes.\n");
git(project, "add", ".");
git(project, "commit", "-m", "start");
for (const name of ["A", "B", "C"]) {
  git(project, "worktree", "add", "-b", `task-${name}`, join(work, name));
  git(join(work, name), "commit", "--allow-empty", "-m", `work on ${name}`);
}

const cache = new PromptCache();
let clock = 0;
let step = 0;
let callsLeft = 0;
let ids = 0;
let redirected = false;
const results: Array<{ step: number; request: number } & CacheUsage> = [];
const bodies: unknown[] = [];

const server = http.createServer(async (request, response) => {
  if (request.url === "/redirect-loaded") {
    redirected = true;
    response.end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (process.env.BODIES) bodies.push({ step, body });
  const usage = cache.request(body, clock);
  results.push({ step, request: results.filter((entry) => entry.step === step).length, ...usage });
  // A request takes some time, as in a real agent loop.
  clock += 15_000;

  const codemode = body.tools.some((tool: { name: string }) => tool.name === "mcp__pi__codemode");
  const input = codemode ? { code: `return "${++ids} ".repeat(${Math.round(RESULT_CHARS / 3)})` } : { command: `printf '${++ids} %.0s' $(seq 1 ${Math.round(RESULT_CHARS / 3)})` };
  const tool = callsLeft-- > 0;
  const native = {
    input_tokens: usage.uncached,
    output_tokens: 1,
    cache_read_input_tokens: usage.read,
    cache_creation_input_tokens: usage.write5m + usage.write1h,
  };
  const send = (event: Record<string, unknown>) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.writeHead(200, { "content-type": "text/event-stream" });
  send({ type: "message_start", message: { id: `msg_${ids}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: native } });
  send({ type: "content_block_start", index: 0, content_block: tool ? { type: "tool_use", id: `toolu_${ids}`, name: codemode ? "mcp__pi__codemode" : "Bash", input: {} } : { type: "text", text: "" } });
  send({ type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text: "Done." } });
  send({ type: "content_block_stop", index: 0 });
  send({ type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: native });
  send({ type: "message_stop" });
  response.end();
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

const environment = {
  ...process.env,
  PI_BENCH_UPSTREAM: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  NODE_OPTIONS: `--import=${pathToFileURL(join(import.meta.dirname, "redirect.mjs")).href}`,
};

/** Stop before the first prompt unless `pi` loads redirect.mjs: its requests would reach Anthropic. */
async function requireRedirect(): Promise<void> {
  const child = spawn("pi", ["--version"], { cwd: work, stdio: "ignore", env: environment });
  await new Promise((done, failed) => child.once("close", done).once("error", failed));
  if (redirected) return;
  throw new Error(
    "`pi` did not load bench/redirect.mjs, so its requests would go to Anthropic and use your plan. " +
      "Nothing was sent. The standalone `pi` binary ignores NODE_OPTIONS; use the npm package.",
  );
}

async function pi(session: string, prompt: string): Promise<void> {
  const args = ["-p", "--approve", "--no-mcp", "-ne", "-e", "builtin:codemode", "-e", join(root, "src/index.ts")];
  args.push("--session", join(work, `${session}.jsonl`), "--model", `claude-code/${MODEL}`, prompt);
  const child = spawn("pi", args, {
    cwd: join(work, session),
    stdio: ["ignore", "pipe", "pipe"],
    env: environment,
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise((done) => child.once("close", done));
  if (code !== 0 || !output.includes("Done.")) throw new Error(`pi failed (${code}): ${output.slice(-1_000)}`);
}

try {
  await requireRedirect();
  for (step = 0; step < DAY.length; step++) {
    const { after, session, toolCalls, what } = DAY[step]!;
    clock += after * 60_000;
    callsLeft = toolCalls;
    await pi(session, `Step ${step}: ${what}`);
  }
} finally {
  server.close();
  server.closeAllConnections();
  rmSync(work, { recursive: true, force: true });
}

const sum = (list: CacheUsage[], key: keyof CacheUsage) => list.reduce((total, usage) => total + usage[key], 0);
const row = (list: typeof results) => ({
  requests: list.length,
  read: sum(list, "read"),
  written: sum(list, "write5m") + sum(list, "write1h"),
  "first request": list[0] ? `${list[0].read} read, ${list[0].write5m + list[0].write1h} written` : "",
  "input cost": Math.round(list.reduce((total, usage) => total + weighted(usage), 0)),
});
console.table(Object.fromEntries(DAY.map(({ what }, index) => [`${index} ${what}`, row(results.filter((entry) => entry.step === index))])));
console.log(JSON.stringify({ root, model: MODEL, total: row(results) }));
if (process.env.RESULTS) writeFileSync(process.env.RESULTS, JSON.stringify({ root, day: DAY, results }));
if (process.env.BODIES) writeFileSync(process.env.BODIES, bodies.map((body) => JSON.stringify(body)).join("\n"));
