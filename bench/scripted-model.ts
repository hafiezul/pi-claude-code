import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** What parity.ts and parity-interactive.ts share: a scripted model on a local port, and how two runs are compared. */

export type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: Record<string, unknown> };
export const say = (text: string): Block[] => [{ type: "text", text }];
export const call = (name: string, input: Record<string, unknown>): Block[] => [{ type: "tool_use", name, input }];
export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** What the model sees: its first prompt, how often this agent has asked, and the request. */
export interface Asked {
  prompt: string;
  turn: number;
  body: any;
  /** The latest subagent's or command's ID. */
  id: string | undefined;
}
export interface Script {
  /** The verdict on a goal, by how often it was asked for. */
  judge?: (count: number, question: string) => Record<string, unknown> | undefined;
  /** The answer to any other request without tools, such as reading a web page. */
  side?: (question: string) => string | undefined;
  answer: (asked: Asked) => Block[] | undefined | Promise<Block[] | undefined>;
}

export interface Model {
  port: number;
  /** Every distinct text Claude got from the harness, in order. */
  told: string[];
  efforts: string[];
  close: () => void;
}

// ---------------------------------------------------------------- the scripted model

export const blockText = (content: any): string =>
  typeof content === "string"
    ? content
    : (content ?? [])
        .map((block: any) => (block.type === "text" ? block.text : block.type === "tool_result" ? `→ ${blockText(block.content)}` : ""))
        .filter(Boolean)
        .join("\n");

const HARNESS_EVENTS = /One of your commands was slow\.[^\n]*?asked you to\.|Ultracode is on: [\s\S]*?trivial turns\.|Ultracode is off — [^\n]*?applies again\.|Plan mode is active\.[\s\S]*?(?=\n\nWhile auto mode|$(?![\s\S]))|## Exited Plan Mode[\s\S]*?reference it\.|\[Truncated: PARTIAL view[\s\S]*?in the file\.\]|\[SYSTEM NOTIFICATION[\s\S]*?<\/task-notification>|The coordinator sent a message[\s\S]*?current task\./gu;

/** What Claude Code tells every session about itself, which Pi puts in its own words. */
const SESSION_CONTEXT = /^(?:As you answer|Attribution for|# Environment|The user's message|You are powered|The following skills|Available agent types|Today's date)/u;

/** Leaves out what each harness adds about its session, and what differs between any two runs. */
export function comparable(text: string): string {
  return text
    .replace(/<system-reminder>\n(?:As you answer|Attribution for|# |The user's message|You are powered|The following skills|Available agent types|Today's date)[\s\S]*?<\/system-reminder>\s*/gu, "")
    .replace(/<output-file>[^<]*<\/output-file>/gu, "<output-file>…</output-file>")
    .replace(/\/[^\s'"]*\/(?=(?:workflows\/scripts|subagents\/workflows)\/)/gu, "SESSION/")
    .replace(/(full result in )[^)]*/gu, "$1…")
    .replace(/\/\S*\/plans\/[\w-]+\.md/gu, "PLAN_FILE")
    .replace(/\bwf_[0-9a-f]+-[0-9a-f]+/gu, "RUN")
    // /doctor measures the machine as it is at that moment.
    .replace(/(Memory used by [^\n]*?: )[\d.]+[KMG]?B/gu, "$1…")
    // Where in the script an error was thrown reads differently in Claude Code's JavaScript engine.
    .replace(/\n    at [^\n]*?(?=<\/|\n|$)/gu, "")
    .replace(/^(Script parse error: [^(\n]*) \(\d+:\d+\)/gmu, "$1")
    .replace(/(job|task) [0-9a-f]{8}(?= \()/gu, "$1 ID")
    .replace(/(Next run: )[^.]*\./gu, "$1….")
    .replace("This session can't save jobs to disk, because it started without project settings. ", "")
    .replace(/(Next wakeup scheduled for )\S+ \(in \d+s\)/gu, "$1…")
    .replace(/output_file: \S+|written to: \S+/gu, "written to …")
    .replace(/(ID: |task: |task_id":")[ab][0-9a-z]{8}\b/gu, "$1ID")
    .replace(/(due to an API error: |failed: API Error: )[^<\n]*/gu, "$1…")
    .replace(/\b[ab](?=[0-9a-z]*\d)[0-9a-z]{6,16}\b/gu, "ID")
    .replace(/(<task-id>|Monitor started \(task )\w+/gu, "$1ID")
    .replace(/(Shell start, [^\n]*?: )\d+ ms/gu, "$1…")
    .replace(/\btoolu_\w+/gu, "TOOLU")
    .replace(/"ref":"\w+"/gu, '"ref":"…"')
    .replace(/agent ID\w*/gu, "agent ID")
    .replace(/(ID: |task )w[0-9a-z]{8}\b|(?<=task_id":"|task: |<task-id>)w[0-9a-z]{8}\b/gu, "$1ID")
    .replace(/(tokens|tool_uses|duration_ms)(>|: )\d+/gu, "$1$2N")
    .replace(/\/\S*\/bundled-skills\/\S+/gu, "SKILL_DIR")
    .replace(/\/\S*\/(?:claude|pi)-repo/gu, "REPO")
    .trim();
}

export const work = realpathSync(mkdtempSync(join(tmpdir(), "pi-claude-code-parity-")));

export function repository(name: string, settings?: Record<string, unknown>): string {
  const cwd = join(work, name);
  rmSync(cwd, { recursive: true, force: true });
  rmSync(`${cwd}.git`, { recursive: true, force: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.com", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      stdio: "ignore",
      env: { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" },
    });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "a.js"), "export const add = (a, b) => a + b;\n");
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "start");
  git("clone", "-q", "--bare", ".", `${cwd}.git`);
  git("remote", "add", "origin", `${cwd}.git`);
  git("fetch", "-q");
  git("remote", "set-head", "origin", "main");
  git("checkout", "-qb", "feature");
  writeFileSync(join(cwd, "a.js"), "export const add = (a, b) => a - b;\n");
  git("commit", "-qam", "local work");
  if (settings) {
    mkdirSync(join(cwd, ".claude", "workflows"), { recursive: true });
    writeFileSync(join(cwd, ".claude", "settings.local.json"), JSON.stringify(settings));
    writeFileSync(join(cwd, ".claude", "workflows", "mine.js"), "export const meta = { name: 'mine', description: 'My saved' }\nreturn { got: args }");
    writeFileSync(join(cwd, "child.js"), "export const meta = { name: 'child', description: 'C' }\nreturn [args, await agent('SUB kid')]");
  }
  return cwd;
}

/** The model's scripted answer, as the API streams it. */
function respond(response: http.ServerResponse, body: any, blocks: Block[], message: number): void {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const stop = blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
  const send = (event: Record<string, unknown>) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.writeHead(200, { "content-type": "text/event-stream" });
  send({ type: "message_start", message: { id: `msg_${message}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
  blocks.forEach((block, index) => {
    const tool = block.type === "tool_use";
    send({ type: "content_block_start", index, content_block: tool ? { type: "tool_use", id: `toolu_${message}_${index}`, name: block.name, input: {} } : { type: "text", text: "" } });
    send({ type: "content_block_delta", index, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text } });
    send({ type: "content_block_stop", index });
  });
  send({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage });
  send({ type: "message_stop" });
  response.end();
}



/** Answers every request as `script` says, and notes what Claude is told. */
export async function startModel(script: Script): Promise<Model> {
  const seen = new Set<string>();
  const told: string[] = [];
  const efforts: string[] = [];
  const turns = new Map<string, number>();
  let ids = 0;
  let judged = 0;
  const server = http.createServer(async (request, response) => {
    if (request.url === "/redirect-loaded") return void response.end();
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (request.method !== "POST" || !request.url?.includes("/v1/messages") || request.url.includes("count_tokens")) {
      response.writeHead(404).end();
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const reject = () => response.writeHead(400, { "content-type": "application/json" }).end('{"type":"error","error":{"type":"invalid_request_error","message":"scripted failure"}}');
    if (!body.tools?.length) {
      const question = blockText(body.messages.findLast((message: any) => message.role === "user")?.content);
      const verdict = script.judge && /stopping condition/u.test(question) ? script.judge(++judged, question) : undefined;
      const aside = verdict ? undefined : script.side?.(question);
      if (aside !== undefined) return void respond(response, body, say(aside), ++ids);
      if (!verdict) return void reject();
      told.push(`check ${judged}: ${/^Turns worked.*?: \d+/mu.exec(question)?.[0]} / ${/^Condition: .*/mu.exec(question)?.[0]} / effort ${body.output_config?.effort}`);
      return void respond(response, body, say(JSON.stringify({ parts: [], failing: "none", ...verdict })), ++ids);
    }
    const users = body.messages.filter((message: any) => message.role === "user");
    const prompt = comparable(blockText(users[0]?.content));
    // Block by block: how texts are spread over messages depends on when they arrive. Within a
    // turn Claude Code sends events as system messages, which Pi has no way to do.
    const texts: string[] = body.messages
      .flatMap((message: any) =>
        message.role === "user"
          ? (typeof message.content === "string" ? [message.content] : message.content.map((block: any) => blockText([block])))
          : message.role === "system"
            ? (blockText(message.content).match(HARNESS_EVENTS) ?? [])
            : [],
      )
      .flatMap((text: string) => text.split(/\n*<\/?system-reminder>\n*|(?<=<\/(?:command-(?:name|args)|local-command-stdout|local-command-caveat|skill-format)>)\n\n|\n\n(?=\[Truncated: PARTIAL view)/u))
      .map(comparable)
      .filter((text: string) => text && !SESSION_CONTEXT.test(text));
    const turn = (turns.get(prompt) ?? 0) + 1;
    turns.set(prompt, turn);
    const effort = body.messages.findLast?.((message: any) => message.output_config?.effort)?.output_config.effort ?? body.output_config?.effort;
    if (turn === 1) efforts.push(`${/(?:SUB|INNER)[^\n]{0,20}/u.exec(prompt)?.[0] ?? "main"}: ${effort}`);
    for (const [plan] of JSON.stringify(body.messages).matchAll(/\/[^\s"\\]*\/plans\/[\w-]+\.md/gu)) plans.add(plan);
    for (const text of texts) {
      if (seen.has(text)) continue;
      seen.add(text);
      told.push(text);
    }
    const raw = JSON.stringify(body.messages);
    const id = [...raw.matchAll(/(?:agentId|with ID): ([ab][0-9a-z]{8,16})/gu)].at(-1)?.[1];
    const blocks = await script.answer({ prompt, turn, body, id });
    if (!blocks) return void reject();
    respond(response, body, blocks, ++ids);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: (server.address() as AddressInfo).port,
    told,
    efforts,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Stop before the first prompt unless `pi` loads redirect.mjs: its requests would reach Anthropic. */
export async function requireRedirect(): Promise<void> {
  let redirected = false;
  const server = http.createServer((_request, response) => {
    redirected = true;
    response.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const child = spawn("pi", ["--version"], {
    stdio: "ignore",
    env: {
      ...process.env,
      PI_BENCH_UPSTREAM: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      NODE_OPTIONS: `--import=${pathToFileURL(join(import.meta.dirname, "redirect.mjs")).href}`,
    },
  });
  await new Promise((done, failed) => child.once("close", done).once("error", failed));
  server.closeAllConnections();
  server.close();
  if (!redirected) throw new Error("`pi` did not load bench/redirect.mjs, so its requests would go to Anthropic. Nothing was sent; use the npm package of Pi.");
}

/** Say where two runs differ. Returns whether they are the same. */
export function report(name: string, native: { told: string[]; efforts: string[]; output: string }, ported: { told: string[]; efforts: string[]; output: string }): boolean {
  const only = (left: string[], right: string[]) => left.filter((text) => !right.includes(text));
  const missing = only(native.told, ported.told);
  const extra = only(ported.told, native.told);
  const sameOutput = comparable(native.output) === comparable(ported.output);
  const sameEffort = JSON.stringify(native.efforts.sort()) === JSON.stringify(ported.efforts.sort());
  const same = !missing.length && !extra.length && sameOutput && sameEffort;
  console.log(`${same ? "same     " : "DIFFERENT"} ${name}`);
  if (same && !process.env.VERBOSE) return true;
  const show = (label: string, texts: string[]) => texts.forEach((text) => console.log(`  ${label}: ${text.slice(0, process.env.VERBOSE ? 2_500 : 400).replaceAll("\n", "\n    ")}`));
  if (process.env.LINES) {
    const lines = (texts: string[]) => texts.flatMap((text) => text.split("\n"));
    const [left, right] = [lines(missing), lines(extra)];
    show("- Claude Code", only(left, right));
    show("+ Pi", only(right, left));
  } else {
    show("only Claude Code tells Claude", missing);
    show("only Pi tells Claude", extra);
  }
  if (process.env.VERBOSE) show("both tell Claude", native.told.filter((text) => ported.told.includes(text)));
  if (!sameOutput) console.log(`  Claude Code printed: ${JSON.stringify(native.output.slice(-600))}\n  Pi printed:          ${JSON.stringify(ported.output.slice(-600))}`);
  if (!sameEffort) console.log(`  effort in Claude Code: ${native.efforts.join(" | ")}\n  effort in Pi:          ${ported.efforts.join(" | ")}`);
  return same;
}

/** Plan files Claude was told to write, which go to the user's own folder for Pi. */
const plans = new Set<string>();

export function cleanUp(): void {
  for (const plan of plans) rmSync(plan, { force: true });
  rmSync(work, { recursive: true, force: true });
  // Claude Code keeps a workflow's transcripts in its own folder, named after the directory it ran in.
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  const ours = work.replace(/[^A-Za-z0-9]/gu, "-");
  for (const name of existsSync(projects) ? readdirSync(projects) : []) {
    if (name.startsWith(ours)) rmSync(join(projects, name), { recursive: true, force: true });
  }
}
