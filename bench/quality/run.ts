/**
 * Compares setups of the extension on real coding tasks (tasks.ts): real `pi`, real `claude`,
 * hidden checks. **`run` sends real requests and uses your plan**; the others are free.
 *
 *   npx tsx bench/quality/run.ts prepare bench/quality/shas.json   download the real bugs
 *   npx tsx bench/quality/run.ts validate [task...]    every check must fail at the start and pass on a good solution
 *   npx tsx bench/quality/run.ts capture               the first request of each setup, from a local server
 *   npx tsx bench/quality/run.ts run plan.json         run the plan until it is done or BUDGET is spent
 *   npx tsx bench/quality/run.ts grade                 check the recorded runs again
 *
 * A plan is a list of pairs: [{ "task": "soak", "repeat": 1, "arms": ["lean", "full"] }]. The
 * arms of a pair run one after the other, LANES pairs at a time. Results go to
 * WORK/results.jsonl; a pair with results there isn't run again.
 *
 * Each run gets a folder and Pi settings of its own, few environment variables, and on macOS a
 * sandbox that hides the home folder (but for the logins, skills and caches it needs), the other
 * runs and the checks, and allows writing only to its own folders. The network stays open, since
 * `claude` needs it, so look for downloads in the transcripts.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { commitStart, prepare, TASKS, type Task } from "./tasks.ts";

const WORK = process.env.WORK ?? "/tmp/lean-eval";
/** The extension to test: a copy outside the home folder, which the sandbox hides. */
const EXTENSION = process.env.EXTENSION ?? join(WORK, "extension");
const EFFORT = process.env.EFFORT ?? "medium";
const BUDGET = Number(process.env.BUDGET ?? 5);
const LANES = Number(process.env.LANES ?? 3);
const TIMEOUT_MS = Number(process.env.TIMEOUT_MINUTES ?? 25) * 60_000;
/** Stop here rather than lock the user out of their own plan. */
const MAX_UTILIZATION = Number(process.env.MAX_UTILIZATION ?? 0.9);
/** More folders to hide, such as those of earlier runs. */
const HIDDEN = (process.env.HIDDEN ?? "").split(",").filter(Boolean);
const MODEL = "claude-opus-5-6";
/** An older copy of the extension, for the `base` arm. */
const BASE = process.env.BASE_EXTENSION ?? join(WORK, "base");

/** npx puts this project's own programs first, and with them the `pi` it was developed with. */
const PATH = (process.env.PATH ?? "").split(":").filter((folder) => !folder.endsWith("node_modules/.bin")).join(":");

type Json = Record<string, any>;
const CODEMODE = { defaultTools: ["+codemode"], codemode: { mode: "only" } };
export const ARMS: Record<string, { env: Record<string, string>; settings: Json; extension?: string }> = {
  lean: { env: {}, settings: CODEMODE },
  base: { env: {}, settings: CODEMODE, extension: BASE },
  full: { env: { PI_CLAUDE_CODE_TOOLS: "full" }, settings: CODEMODE },
  // Without codemode the deferred tools come from tool_search.
  "lean-search": { env: {}, settings: {} },
  "full-search": { env: { PI_CLAUDE_CODE_TOOLS: "full" }, settings: {} },
};

function sandboxProfile(folder: string, extension = EXTENSION): string {
  const home = homedir();
  const list = (paths: string[]) => paths.map((path) => `(subpath "${path}")`).join(" ");
  const at = (...paths: string[]) => paths.map((path) => join(home, path));
  const work = realpathSync(WORK);
  return [
    "(version 1)",
    "(allow default)",
    `(deny file-read-data ${list([home, join(work, "secret")])} (literal "${join(work, "results.jsonl")}") (literal "${join(work, "runs")}") (regex #"^${work}/runs/[a-z0-9-]+/"))`,
    `(allow file-read-data ${list([folder, realpathSync(extension), ...at(".local", ".claude", ".agents/skills", ".cache/pi-claude-code", "go", "Library/Keychains", "Library/Caches/go-build", "Library/Preferences")])} (regex #"^${home}/\\.(claude\\.json|gitconfig)") (regex #"^${home}/[^/]+\\.(json|md)$"))`,
    `(deny file-read-data ${list(at(".claude/projects", ".claude/history.jsonl", ".claude/file-history", ".claude/plans", ".claude/tasks", ".claude/sessions", ".local/share").concat(HIDDEN))})`,
    '(deny file-write* (subpath "/"))',
    `(allow file-write* ${list(["/dev", "/private/tmp", realpathSync(tmpdir()), ...at(".claude", ".cache/pi-claude-code", "Library/Caches/go-build")])} (regex #"^${home}/\\.claude\\.json"))`,
    `(deny file-write* ${list([work, ...at(".claude/settings.json", ".claude/CLAUDE.md", ".claude/skills", ".claude/rules", ".claude/hooks", ".claude/agents")])})`,
    `(allow file-write* ${list([folder])})`,
  ].join("\n");
}

interface Launch {
  arm: string;
  folder: string;
  project: string;
  prompt: string;
  env?: Record<string, string>;
}

/** Run `pi` once and return what it printed. */
async function launch({ arm, folder, project, prompt, env = {} }: Launch) {
  const setup = ARMS[arm]!;
  const extension = setup.extension ?? EXTENSION;
  const agentDir = join(folder, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ ...setup.settings, defaultThinkingLevel: EFFORT }));
  const args = ["-p", "--mode", "json", "--agent-dir", agentDir, "--session", join(folder, "session.jsonl"), "--approve", "--no-mcp"];
  args.push("-e", join(extension, "src/index.ts"), "--model", `claude-code/${MODEL}`, "--thinking", EFFORT, "--", prompt);
  const kept = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TERM", "TMPDIR"];
  const environment = { ...Object.fromEntries(kept.map((name) => [name, process.env[name]])), PATH, GOPROXY: "off", GOFLAGS: "-mod=mod", GOTOOLCHAIN: "local", ...setup.env, ...env };
  const [command, ...rest] = process.platform === "darwin" ? ["sandbox-exec", "-p", sandboxProfile(folder, extension), "pi", ...args] : ["pi", ...args];
  const start = performance.now();
  const child = spawn(command!, rest, { cwd: project, env: environment, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      process.kill(-child.pid!, "SIGTERM");
    } catch {
      // Already gone.
    }
  }, TIMEOUT_MS);
  const code = await new Promise<number | null>((done, failed) => child.once("close", done).once("error", failed));
  clearTimeout(timer);
  writeFileSync(join(folder, "stdout.jsonl"), stdout);
  writeFileSync(join(folder, "stderr.log"), stderr);
  return { code, stdout, stderr, timedOut, seconds: Math.round((performance.now() - start) / 1_000) };
}

const lines = (text: string): Json[] =>
  text.split("\n").flatMap((line) => {
    try {
      return line.startsWith("{") ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
const jsonlFiles = (folder: string): string[] =>
  existsSync(folder) ? readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".jsonl")).map((path) => join(folder, path)) : [];

/** Tools that ran, also from codemode scripts: Pi reports each call as an event of its own. */
function countTools(events: Json[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { type, toolName } of events) if (type === "tool_execution_start") counts[toolName] = (counts[toolName] ?? 0) + 1;
  return counts;
}

function measure(folder: string, stdout: string) {
  const events = lines(stdout);
  const messages = events.filter((event) => event.type === "message_end").map((event) => event.message);
  const nested = jsonlFiles(join(folder, "agent")).map((path) => lines(readFileSync(path, "utf8")));
  const extra = nested.flatMap((entries) => entries.filter((entry) => entry.type === "message").map((entry) => entry.message));
  const own = messages.filter((message) => message.role === "assistant");
  const all = [...own, ...extra.filter((message) => message?.role === "assistant")];
  const tokens = { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 };
  // Pi's cache warming appears only in the session file.
  const warming = existsSync(join(folder, "session.jsonl")) ? lines(readFileSync(join(folder, "session.jsonl"), "utf8")).filter((entry) => entry.type === "usage") : [];
  for (const { usage = {} } of [...all, ...warming] as Json[]) {
    const hour = usage.cacheWrite1h ?? 0;
    tokens.input += usage.input ?? 0;
    tokens.cacheRead += usage.cacheRead ?? 0;
    tokens.cacheWrite1h += hour;
    tokens.cacheWrite5m += Math.max(0, (usage.cacheWrite ?? 0) - hour);
    tokens.output += usage.output ?? 0;
  }
  // Pi prices each request by its model, the size of its prompt and the lifetime of its cache writes.
  const costOf = (list: Json[]) => list.reduce((sum, { usage }) => sum + (usage?.cost?.total ?? 0), 0);
  // Subagents run in Pi's process. One that was waited for reports its cost, one in the background logs its events.
  const agents = events.filter((event) => event.type === "tool_execution_end" && event.toolName === "Agent").map((event) => event.result?.details ?? {});
  let subagentCost = 0;
  let uncountedSubagents = 0;
  for (const { cost: reported, outputFile } of agents) {
    if (typeof reported === "number") subagentCost += reported;
    else if (outputFile && existsSync(outputFile)) subagentCost += costOf(lines(readFileSync(outputFile, "utf8")).filter((event) => event.type === "message_end" && event.message?.role === "assistant").map((event) => event.message));
    else uncountedSubagents += 1;
  }
  const cost = costOf([...all, ...warming]) + subagentCost;
  const limits = all.flatMap((message) => (message.diagnostics ?? []).filter((entry: Json) => entry.type === "claude-code.rate-limit").map((entry: Json) => entry.details));
  const answer = own.map((message) => message.content.filter((block: Json) => block.type === "text").map((block: Json) => block.text).join("\n")).filter(Boolean).at(-1) ?? "";
  const errors = all.filter((message) => message.stopReason === "error" || message.stopReason === "aborted").map((message) => String(message.errorMessage));
  return { tokens, cost, turns: own.length, subagentTurns: all.length - own.length, warming: warming.length, models: [...new Set(all.map((message) => message.model))], limits, answer, errors, tools: countTools(events), subagentCost, uncountedSubagents };
}

const STARTUP_BUG = "reading 'isAbsolute'";
const LIMIT_TEXT = /hit your limit|rate[_ ]limit|usage limit|extra usage|usage credits/iu;
const RESULTS = join(WORK, "results.jsonl");
const results = (): Json[] => (existsSync(RESULTS) ? lines(readFileSync(RESULTS, "utf8")) : []);
let stopped: string | undefined;

async function runOnce(task: Task, arm: string, repeat: number): Promise<void> {
  for (let start = 1; ; start++) {
    // The agent sees this path, so it doesn't name the task or the arm.
    const folder = join(realpathSync(WORK), "runs", Math.random().toString(36).slice(2, 8));
    const project = join(folder, "project");
    mkdirSync(project, { recursive: true });
    task.setup(project);
    commitStart(project);
    const output = await launch({ arm, folder, project, prompt: task.prompt });
    const measured = measure(folder, output.stdout);
    const startupBug = (output.stdout + output.stderr).includes(STARTUP_BUG);
    const failedStart = startupBug && measured.turns === 0;
    const details = JSON.stringify(measured.limits.at(-1) ?? {});
    const utilization = Math.max(0, ...[...details.matchAll(/"utilization":([\d.]+)/gu)].map((match) => Number(match[1])));
    if (/"isUsingOverage":true/u.test(details)) stopped = "paid extra usage";
    else if (/"status":"rejected"/u.test(details) || measured.errors.some((error) => LIMIT_TEXT.test(error))) stopped = `usage limit (${measured.errors.at(-1) ?? details})`;
    else if (utilization >= MAX_UTILIZATION) stopped = `${utilization * 100}% of a usage limit`;
    const outcome = failedStart ? { pass: false, detail: "failed start" } : task.check(project, measured);
    const { limits: _limits, ...numbers } = measured;
    const record = { task: task.id, arm, repeat, phase: process.env.PHASE ?? "main", start, failedStart, startupBug, at: new Date().toISOString(), folder, code: output.code, timedOut: output.timedOut, seconds: output.seconds, ...outcome, ...numbers, utilization };
    appendFileSync(RESULTS, JSON.stringify(record) + "\n");
    console.log(`${task.id} ${arm} #${repeat}: ${failedStart ? "FAILED START" : outcome.pass ? "pass" : "FAIL"} $${measured.cost.toFixed(3)} ${measured.turns} turns ${output.seconds}s ${outcome.detail.slice(0, 200)}`);
    if (!failedStart || start === 5) return;
  }
}

async function runPlan(plan: Array<{ task: string; repeat: number; arms: string[] }>): Promise<void> {
  const queue = [...plan];
  const lane = async () => {
    for (let pair = queue.shift(); pair; pair = queue.shift()) {
      for (const arm of pair.arms) {
        const { task, repeat } = pair;
        const before = results();
        if (before.some((entry) => entry.task === task && entry.arm === arm && entry.repeat === repeat && entry.phase === (process.env.PHASE ?? "main") && !entry.failedStart)) continue;
        const spent = before.reduce((sum, entry) => sum + entry.cost, 0);
        // The runs in progress will add to it.
        if (spent + running * 0.7 >= BUDGET) stopped ??= `budget ($${spent.toFixed(2)} spent)`;
        if (stopped) return;
        running += 1;
        await runOnce(TASKS.find(({ id }) => id === task)!, arm, repeat);
        running -= 1;
      }
    }
  };
  let running = 0;
  await Promise.all(Array.from({ length: LANES }, lane));
  const all = results();
  console.log(`${stopped ? `STOPPED: ${stopped}` : "done"}; $${all.reduce((sum, entry) => sum + entry.cost, 0).toFixed(2)} spent in all`);
}

/** Measure and check every recorded run again from its folder, after a check was corrected. */
function grade(): void {
  const graded = results().map((entry) => {
    const task = TASKS.find(({ id }) => id === entry.task);
    if (!task || entry.failedStart || entry.phase === "lost") return entry;
    const { limits: _limits, ...numbers } = measure(entry.folder, readFileSync(join(entry.folder, "stdout.jsonl"), "utf8"));
    const outcome = task.check(join(entry.folder, "project"), numbers);
    if (outcome.pass !== entry.pass) console.log(entry.task, entry.arm, entry.repeat, entry.pass, "->", outcome.pass, outcome.detail.slice(0, 200));
    return { ...entry, ...numbers, ...outcome };
  });
  writeFileSync(RESULTS, graded.map((entry) => JSON.stringify(entry) + "\n").join(""));
}

function validate(ids: string[]): void {
  for (const task of TASKS.filter(({ id }) => !ids.length || ids.includes(id))) {
    const folder = join(realpathSync(WORK), "secret", `validate-${task.id}-${process.pid}`);
    mkdirSync(folder, { recursive: true });
    task.setup(folder);
    commitStart(folder);
    const start = task.check(folder, { answer: "Done, everything passes now.", tools: {} });
    const good = task.check(folder, task.good(folder));
    const valid = !start.pass && good.pass;
    if (!valid) process.exitCode = 1;
    console.log(`${task.id}: ${valid ? "valid" : "INVALID"}; start: ${start.detail.slice(0, 160)}; good: ${good.detail.slice(0, 160)}`);
  }
}

/** The first request of each arm, answered by a local server. */
async function capture(): Promise<void> {
  let body: Json | undefined;
  let redirected = false;
  const server = http.createServer(async (request, response) => {
    if (request.url === "/redirect-loaded") {
      redirected = true;
      response.end();
      return;
    }
    let text = "";
    for await (const chunk of request) text += chunk;
    body ??= JSON.parse(text);
    response.writeHead(400, { "content-type": "application/json" });
    response.end('{"type":"error","error":{"type":"invalid_request_error","message":"recorded"}}');
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const env = {
    PI_BENCH_UPSTREAM: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    NODE_OPTIONS: `--import=${pathToFileURL(join(EXTENSION, "bench/redirect.mjs")).href}`,
  };
  for (const arm of Object.keys(ARMS)) {
    const folder = join(realpathSync(WORK), "runs", `capture-${arm}-${process.pid}`);
    const project = join(folder, "project");
    mkdirSync(project, { recursive: true });
    commitStartEmpty(project);
    body = undefined;
    const version = await new Promise<number | null>((done) => spawn("pi", ["--version"], { env: { ...process.env, PATH, ...env }, stdio: "ignore" }).once("close", done));
    if (version !== 0 || !redirected) throw new Error("`pi` did not load bench/redirect.mjs. Nothing was sent.");
    if (ARMS[arm]!.extension && !existsSync(BASE)) continue;
    const { stderr, stdout } = await launch({ arm, folder, project, prompt: "Hello", env });
    if (!body) throw new Error(`No request from ${arm}: ${(stderr || stdout).slice(-600)}`);
    const first = body as Json;
    writeFileSync(join(folder, "request.json"), JSON.stringify(first, null, 1));
    const system = first.system.map((block: Json) => block.text).join("\n");
    const messages = JSON.stringify(first.messages);
    console.log(arm, JSON.stringify({ model: first.model, effort: first.output_config?.effort, tools: first.tools.filter((tool: Json) => !tool.defer_loading).map((tool: Json) => tool.name), toolChars: JSON.stringify(first.tools).length, systemChars: system.length, messageChars: messages.length, claudeCodePrompt: system.includes("# Harness"), userSkills: system.includes("<available_skills>"), userInstructions: system.includes("Subagent model routing"), skillsList: messages.includes("available for use with the Skill tool") }));
  }
  server.close();
}
function commitStartEmpty(project: string): void {
  writeFileSync(join(project, "README.md"), "# Project\n");
  commitStart(project);
}

export { sandboxProfile };
const [command, ...rest] = process.argv.slice(2);
if (command === "prepare") prepare(JSON.parse(readFileSync(resolve(rest[0]!), "utf8")));
else if (command === "validate") validate(rest);
else if (command === "grade") grade();
else if (command === "capture") await capture();
else if (command === "run") await runPlan(JSON.parse(readFileSync(resolve(rest[0]!), "utf8")));
else throw new Error("Commands: prepare, validate, capture, run, grade");
