/**
 * What a new session sends before any work: the first request of real `pi` and real,
 * logged-in `claude`, by part, in characters. Nothing is sent to Anthropic: redirect.mjs
 * sends the requests here, and without it in place no prompt is run.
 *
 *   npx tsx bench/start-size.ts [setup...]
 *   BENCH_ROOT=/path/to/other/checkout npx tsx bench/start-size.ts
 *
 * Runs in an empty git project with Pi settings of its own, so that skills and instruction
 * files don't count. The scripted model then loads a deferred tool with tool_search, calls
 * it, and answers a second prompt; the cache columns say what each later request reads of
 * the one before (prompt-cache.ts). BODIES=folder writes the requests. Fails when the default
 * setup starts with more than LIMIT characters (13,000).
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PromptCache } from "./prompt-cache.ts";

const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, ".."));
const MODEL = process.env.MODEL ?? "claude-opus-5-6";
type Json = Record<string, any>;
/** The deferred tool that is loaded and called in mid-session. */
const LOAD = process.env.LOAD ?? "Grep";
const CALLS: Record<string, Json> = {
  Grep: { pattern: "hello", output_mode: "content" },
  Glob: { pattern: "*.txt" },
  Skill: { skill: "simplify" },
  Agent: { description: "Say hello", prompt: "Say hello.", subagent_type: "general-purpose", run_in_background: false },
};

/** Pi settings and environment of each setup. */
const SETUPS: Record<string, { settings?: Json; env?: Record<string, string> }> = {
  default: {},
  full: { env: { PI_CLAUDE_CODE_TOOLS: "full", PI_CLAUDE_CODE_SYSTEM_PROMPT: "claude" } },
  "pi-prompt": { env: { PI_CLAUDE_CODE_SYSTEM_PROMPT: "pi" } },
  "pi-tools": { env: { PI_CLAUDE_CODE_TOOLS: "0" } },
  "codemode-on": { settings: { defaultTools: ["+codemode"], codemode: { mode: "on" } } },
  "codemode-only": { settings: { defaultTools: ["+codemode"], codemode: { mode: "only" } } },
  "codemode-only-pi-prompt": {
    settings: { defaultTools: ["+codemode"], codemode: { mode: "only" } },
    env: { PI_CLAUDE_CODE_SYSTEM_PROMPT: "pi" },
  },
};
/** Other extensions to load, as paths, to see what they add. */
const EXTENSIONS = (process.env.EXTENSIONS ?? "").split(",").filter(Boolean);
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SETUPS);

const work = realpathSync(mkdtempSync(join(tmpdir(), "pi-claude-code-start-")));
const project = join(work, "project");
execFileSync("git", ["init", "-q", "-b", "main", project]);
writeFileSync(join(project, "a.txt"), "hello\n");

let bodies: Json[] = [];
let cache = new PromptCache();
let usages: ReturnType<PromptCache["request"]>[] = [];
let redirected = false;
const server = http.createServer(async (request, response) => {
  if (request.url === "/redirect-loaded") {
    redirected = true;
    response.end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json;
  bodies.push(body);
  usages.push(cache.request(body, bodies.length * 10_000));
  const search = body.tools?.find((tool: Json) => /tool_search$/u.test(tool.name))?.name;
  const turn = bodies.length;
  const call =
    turn === 1 && search
      ? { name: search, input: { query: LOAD, limit: 1 } }
      : turn === 2 && search
        ? { name: LOAD, input: CALLS[LOAD] ?? {} }
        : undefined;
  const usage = { input_tokens: 1, output_tokens: 1 };
  const send = (event: Json) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.writeHead(200, { "content-type": "text/event-stream" });
  send({ type: "message_start", message: { id: `msg_${turn}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
  send({ type: "content_block_start", index: 0, content_block: call ? { type: "tool_use", id: `toolu_${turn}`, name: call.name, input: {} } : { type: "text", text: "" } });
  send({ type: "content_block_delta", index: 0, delta: call ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) } : { type: "text_delta", text: "Done." } });
  send({ type: "content_block_stop", index: 0 });
  send({ type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage });
  send({ type: "message_stop" });
  response.end();
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

const base: Record<string, string | undefined> = { ...process.env };
// Settings of the session this runs in (a subagent, or T3 Code) must not leak in.
for (const key of Object.keys(base)) if (/^(?:PI_|CLAUDE_CODE_|CLAUDECODE)/u.test(key)) delete base[key];
// npx puts this project's own programs first, and with them the `pi` it was developed with.
base.PATH = (base.PATH ?? "").split(":").filter((folder) => !folder.endsWith("node_modules/.bin")).join(":");
const environment = (env: Record<string, string> = {}, agentDir?: string) => ({
  ...base,
  PI_CLAUDE_CODE_CLAUDE_MD: "0",
  ...env,
  ...(agentDir ? { PI_CODING_AGENT_DIR: agentDir } : {}),
  PI_BENCH_UPSTREAM: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  NODE_OPTIONS: `--import=${pathToFileURL(join(import.meta.dirname, "redirect.mjs")).href}`,
});

async function run(args: string[], env: Json, cwd: string): Promise<string> {
  const child = spawn("pi", args, { cwd, stdio: ["ignore", "pipe", "pipe"], env });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise((done, failed) => child.once("close", done).once("error", failed));
  if (code !== 0) throw new Error(`pi failed (${code}): ${output.slice(-1_000)}`);
  return output;
}

const size = (value: unknown) => JSON.stringify(value).length;
const text = (blocks: Json[]) => blocks.reduce((sum, block) => sum + (block.text?.length ?? 0), 0);
const rows: Record<string, Json> = {};
try {
  await run(["--version"], environment(), work);
  if (!redirected) throw new Error("`pi` did not load bench/redirect.mjs, so its requests would reach Anthropic. Nothing was sent.");
  for (const name of names) {
    const setup = SETUPS[name];
    if (!setup) throw new Error(`Unknown setup ${name}: ${Object.keys(SETUPS).join(", ")}`);
    bodies = [];
    usages = [];
    cache = new PromptCache();
    const agentDir = join(work, name);
    mkdirSync(agentDir);
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(setup.settings ?? {}));
    const args = ["-p", "--approve", "--no-mcp", "--no-skills", "--no-context-files", ...EXTENSIONS.flatMap((path) => ["-e", path]), "-e", join(root, "src/index.ts"), "--session", join(work, `${name}.jsonl`)];
    args.push("--model", `claude-code/${MODEL}`);
    for (const prompt of ["Say hello.", "Say it again."]) await run([...args, prompt], environment(setup.env, agentDir), project);
    const first = bodies[0]!;
    const direct = first.tools.filter((tool: Json) => !tool.defer_loading);
    const system = first.system.filter((block: Json) => !block.text.startsWith("x-anthropic-billing-header:"));
    const messages = first.messages.map((message: Json) => (typeof message.content === "string" ? [{ text: message.content }] : message.content));
    rows[name] = {
      tools: size(direct),
      deferred: size(first.tools.filter((tool: Json) => tool.defer_loading)),
      system: text(system),
      messages: messages.reduce((sum: number, blocks: Json[]) => sum + text(blocks), 0),
      total: size(direct) + text(system) + messages.reduce((sum: number, blocks: Json[]) => sum + text(blocks), 0),
      cache: usages.map((usage) => `${usage.read}r/${usage.write1h + usage.write5m}w`).join(" "),
    };
    console.log(name, direct.map((tool: Json) => `${tool.name} ${size(tool)}`).join(", "));
    if (process.env.BODIES) {
      mkdirSync(process.env.BODIES, { recursive: true });
      writeFileSync(join(process.env.BODIES, `${name}.json`), JSON.stringify(bodies, null, 1));
    }
  }
} finally {
  server.close();
  server.closeAllConnections();
  rmSync(work, { recursive: true, force: true });
}
console.table(rows);
const LIMIT = Number(process.env.LIMIT ?? 13_000);
if (rows.default && rows.default.total > LIMIT) {
  console.error(`The default setup starts with ${rows.default.total} characters, more than ${LIMIT}.`);
  process.exitCode = 1;
}
