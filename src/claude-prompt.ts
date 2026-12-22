import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";
import {
  captureEnvironment,
  claudeAccount,
  killProcessTree,
  readyClaudeCommand,
  resolveClaudeExecutable,
  spawnCommand,
  workerSettings,
} from "./claude-cli.ts";
import {
  CLAUDE_CODE_ACTIVE_TOOL_NAMES,
  CLAUDE_CODE_CORE_TOOL_NAMES,
  isKnownClaudeCodeToolName,
  type ClaudeCodeCoreToolName,
  type ClaudeCodeToolName,
} from "./claude-tools/names.ts";
import { claudeConfigDir } from "./claude-md.ts";
import { workflowSettings } from "./workflow-settings.ts";
import { envFlagEnabled } from "./env.ts";

/**
 * Claude Code's own system prompt and tool definitions, read for this extension's
 * `claude-code` provider: Pi's tool definitions are re-registered with Claude Code's
 * (so codemode script declarations show them, and the provider can send Pi's full
 * tool list and keep the prompt cache when tools are added mid-conversation). The
 * same local recorder expands Claude Code's slash commands, formats /code-review
 * findings and reads built-in output styles.
 *
 * Claude Code only builds them while it makes a request, so the extension runs the
 * user's `claude` once against a local server that records the request and answers
 * with an error. Nothing reaches Anthropic. Nothing here touches other providers'
 * requests.
 */

export interface ClaudeCodeToolDefinition {
  description: string;
  input_schema: Record<string, unknown>;
}

export type CapturedClaudeCodeTools = Partial<Record<ClaudeCodeToolName, ClaudeCodeToolDefinition>> &
  Record<ClaudeCodeCoreToolName, ClaudeCodeToolDefinition>;

export interface ClaudeCodePrompt {
  /** Claude Code's system prompt blocks, without its billing header and without Pi's prompt. */
  system: string[];
  /** Claude Code's environment note (working directory, platform, model, date), when it sent one. */
  environment?: string;
  tools: CapturedClaudeCodeTools;
}

const BILLING_HEADER = /^x-anthropic-billing-header:/u;
// Claude Code's token budget for its own session; meaningless outside it.
const TOTAL_TOKENS = /\s*<total_tokens>[^<]*<\/total_tokens>\s*/gu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : "")).join("\n");
}

function withoutTotalTokens(text: string): string {
  return text.replace(TOTAL_TOKENS, "\n\n").trim();
}

/**
 * The Claude Code model id for a model id, normalised (`claude-haiku-5.5`,
 * `claude-opus-5-5@20261001`, `anthropic.claude-haiku-4-5-20251001-v1:0` and
 * `anthropic/claude-opus-5.5-batch` become `claude-haiku-5-5`, `claude-opus-5-5`,
 * `claude-haiku-4-5` and `claude-opus-5-5`). Claude Code's prompt depends on the model.
 */
export function claudeCodeModelId(id: string): string {
  let model = id.toLowerCase();
  const start = model.indexOf("claude");
  if (start > 0) model = model.slice(start);
  return model
    .replace(/[@:].*$/u, "")
    .replace(/(\d)\.(?=\d)/gu, "$1-")
    .replace(/(?:-(?:v\d+|\d{8}|batch|fast))+$/u, "");
}

/**
 * Read Claude Code's prompt and tools from a request it made. `marker` is the text
 * of the appended system prompt file, which marks where Claude Code's prompt ends.
 * Core tools (Read, Edit, Write, Bash) are required; every other known Claude Code
 * tool present in the request is captured as well.
 */
export function parseCapturedRequest(payload: unknown, marker: string): ClaudeCodePrompt {
  if (!isRecord(payload)) throw new Error("Claude Code's request was not a JSON object");
  const blocks =
    typeof payload.system === "string"
      ? [payload.system]
      : Array.isArray(payload.system)
        ? payload.system.map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : ""))
        : [];
  const system: string[] = [];
  let ended = false;
  for (const text of blocks) {
    if (BILLING_HEADER.test(text)) continue;
    const at = text.indexOf(marker);
    const own = withoutTotalTokens(at >= 0 ? text.slice(0, at) : text);
    if (own) system.push(own);
    if (at >= 0) {
      ended = true;
      break;
    }
  }
  if (!ended || system.length === 0) throw new Error("Claude Code's request had no recognisable system prompt");

  const tools: Partial<Record<ClaudeCodeToolName, ClaudeCodeToolDefinition>> = {};
  for (const tool of Array.isArray(payload.tools) ? payload.tools : []) {
    if (!isRecord(tool) || typeof tool.name !== "string" || typeof tool.description !== "string") continue;
    if (!isKnownClaudeCodeToolName(tool.name) || !isRecord(tool.input_schema)) continue;
    tools[tool.name] = { description: tool.description, input_schema: tool.input_schema };
  }
  const missing = CLAUDE_CODE_CORE_TOOL_NAMES.filter((name) => !tools[name]);
  if (missing.length) throw new Error(`Claude Code's request lacked these tools: ${missing.join(", ")}`);

  // Claude Code sends its environment note as a system message after the first user
  // message. Its reminders in the user message (account e-mail, attribution) stay out.
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const note = messages.find((message) => isRecord(message) && message.role === "system" && contentText(message.content).trim());
  const environment = isRecord(note) ? withoutTotalTokens(contentText(note.content)) : undefined;

  return { system, ...(environment ? { environment } : {}), tools: tools as CapturedClaudeCodeTools };
}

const CAPTURE_REJECTION = Buffer.from(
  JSON.stringify({
    type: "error",
    error: { type: "invalid_request_error", message: "Pi recorded this request to read Claude Code's prompt; it was not sent." },
  }),
);

/** Set `PI_CLAUDE_CODE_PROMPT_CACHE=0` to disable the on-disk cache of captured tool definitions. */
export const PROMPT_CACHE_ENV = "PI_CLAUDE_CODE_PROMPT_CACHE";

export interface CaptureInput {
  /** Claude Code model id; Claude Code's default model when left out. */
  model?: string;
  /** Effort level; Claude Code's default when left out. Some commands' prompts depend on it. */
  effort?: string;
  cwd: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Claude Code's command line for a run against the local recorder. */
function recorderArgs(input: {
  model?: string;
  effort?: string;
  extraArgs: string[];
  settingsPath: string;
  prompt: string;
  permissionMode?: string;
  maxTurns?: number;
}): string[] {
  return [
    "-p",
    ...(input.model ? ["--model", input.model] : []),
    ...(input.effort ? ["--effort", input.effort] : []),
    "--tools",
    CLAUDE_CODE_ACTIVE_TOOL_NAMES.join(","),
    ...input.extraArgs,
    "--settings",
    input.settingsPath,
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--max-turns",
    String(input.maxTurns ?? 1),
    "--permission-mode",
    input.permissionMode ?? "dontAsk",
    "--no-session-persistence",
    input.prompt,
  ];
}

/** What the recorder answers a request with, as the model's whole answer. */
export type RecorderAnswer = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

/** Answer a request with one block, streamed when the request asked for a stream. */
function answerWith(response: http.ServerResponse, payload: Record<string, unknown>, block: RecorderAnswer): void {
  const model = typeof payload.model === "string" ? payload.model : "claude";
  const usage = { input_tokens: 0, output_tokens: 0 };
  const message = { id: `msg_pi_${randomBytes(8).toString("hex")}`, type: "message", role: "assistant", model };
  const stop_reason = block.type === "text" ? "end_turn" : "tool_use";
  if (payload.stream !== true) {
    const body = Buffer.from(JSON.stringify({ ...message, content: [block], stop_reason, stop_sequence: null, usage }));
    response.writeHead(200, { "content-type": "application/json", "content-length": body.length }).end(body);
    return;
  }
  const [start, delta] =
    block.type === "text"
      ? [{ type: "text", text: "" }, { type: "text_delta", text: block.text }]
      : [{ ...block, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(block.input) }];
  const events: Array<[string, unknown]> = [
    ["message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: start }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 0 } }],
    ["message_stop", { type: "message_stop" }],
  ];
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.end(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""));
}

/**
 * Run Claude Code once with `prompt` against a local server that answers the first
 * request `accept` takes with `reply` as the model's whole answer, and every other
 * request with an error, and return what `claude -p` prints as its result. That
 * is how Claude Code presents an answer it post-processes (code-review's findings).
 * Nothing reaches Anthropic.
 */
export async function replayClaudeCodeRequest(
  input: CaptureInput & {
    what: string;
    prompt: string;
    reply: string;
    accept: (payload: unknown) => boolean;
    settings?: Record<string, unknown>;
  },
): Promise<string> {
  const command = await readyClaudeCommand({ ...process.env, ...input.env }, input.signal);
  const prefix = `/capture/${randomBytes(24).toString("base64url")}`;
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-replay-"));
  let server: http.Server | undefined;
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  try {
    const settingsPath = join(root, "settings.json");
    await writeFile(settingsPath, JSON.stringify({ ...(input.settings ?? workerSettings({}, [...CLAUDE_CODE_ACTIVE_TOOL_NAMES])), ...workflowSettings(input.cwd ?? process.cwd()) }), "utf8");

    let answered = false;
    server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method !== "POST" || url.pathname !== `${prefix}/v1/messages` || request.headers.origin) {
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        let payload: unknown;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          payload = undefined;
        }
        if (!answered && isRecord(payload) && input.accept(payload)) {
          answered = true;
          answerWith(response, payload, { type: "text", text: input.reply });
          return;
        }
        response.writeHead(400, { "content-type": "application/json", "content-length": CAPTURE_REJECTION.length }).end(CAPTURE_REJECTION);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;

    const env = { ...captureEnvironment(input.env), ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}${prefix}` };
    // Claude Code formats code-review's findings in its stream-json result; its plain json result keeps the raw text.
    const args = recorderArgs({ model: input.model, effort: input.effort, extraArgs: ["--output-format", "stream-json", "--verbose"], settingsPath, prompt: input.prompt });
    child = spawnCommand(command, args, {
      cwd: input.cwd,
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Only the result event is kept: the others repeat the whole prompt.
    let pending = "";
    let result: unknown;
    let stdout = "";
    let stderr = "";
    const readLine = (line: string) => {
      if (!line.includes('"result"')) return;
      try {
        const event: unknown = JSON.parse(line);
        if (isRecord(event) && event.type === "result") result = event;
      } catch {
        // Not an event.
      }
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-4_000);
      pending += chunk;
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        readLine(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-4_000)));

    const failure = (why: string) => {
      const said = (stderr || stdout).trim().slice(-1_000);
      return new Error(`Couldn't read ${input.what}: ${why}.${said ? ` Claude Code said: ${said}` : ""}`);
    };
    const finished = new Promise<string>((resolve, reject) => {
      child!.once("error", reject);
      child!.once("close", () => {
        if (pending.trim()) readLine(pending);
        if (!answered) reject(failure("Claude Code never asked for the answer"));
        else if (result === undefined) reject(failure("Claude Code printed no result"));
        else if (!isRecord(result) || result.is_error === true || typeof result.result !== "string") reject(failure("Claude Code reported an error"));
        else resolve(result.result);
      });
    });
    const stopped = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(failure("Claude Code took too long")), input.timeoutMs ?? 60_000);
      onAbort = () => reject(input.signal?.reason ?? new Error("Aborted"));
      if (input.signal?.aborted) onAbort();
      else input.signal?.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([finished, stopped]);
  } finally {
    clearTimeout(timer);
    if (onAbort) input.signal?.removeEventListener("abort", onAbort);
    if (child && child.exitCode === null) killProcessTree(child);
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Run Claude Code once with `prompt` against a local server that records its
 * requests and answers each with an error, and return what `parse` reads from
 * the first request it accepts (Claude Code may retry in another shape). With
 * `answer`, the first request it takes gets that as the model's answer instead, so
 * `parse` can read what Claude Code makes of it. Nothing reaches Anthropic. `what`
 * names the result in error messages.
 */
export async function captureClaudeCodeRequest<T>(
  input: CaptureInput & {
    what: string;
    prompt: string;
    parse: (payload: unknown) => T;
    /** Extra arguments; `root` is a private temporary folder for files they name. */
    args?: (root: string) => Promise<string[]>;
    /** Claude Code settings; by default every Claude Code tool call is denied. */
    settings?: Record<string, unknown>;
    permissionMode?: string;
    answer?: (payload: Record<string, unknown>) => RecorderAnswer | undefined;
  },
): Promise<T> {
  const command = await readyClaudeCommand({ ...process.env, ...input.env }, input.signal);
  const prefix = `/capture/${randomBytes(24).toString("base64url")}`;
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-prompt-"));
  let server: http.Server | undefined;
  let child: ChildProcess | undefined;
  let output = "";
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  try {
    const settingsPath = join(root, "settings.json");
    // Claude Code gets no answer, so it never calls a tool; the deny rules hold anyway.
    const settings = { ...(input.settings ?? workerSettings({}, [...CLAUDE_CODE_ACTIVE_TOOL_NAMES])), ...workflowSettings(input.cwd ?? process.cwd()) };
    await writeFile(settingsPath, JSON.stringify(settings), "utf8");
    const extraArgs = (await input.args?.(root)) ?? [];

    let resolveCapture!: (value: T) => void;
    let lastError: unknown;
    const captured = new Promise<T>((resolve) => (resolveCapture = resolve));
    let answered = false;
    server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method !== "POST" || url.pathname !== `${prefix}/v1/messages` || request.headers.origin) {
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        let payload: unknown;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch (error) {
          lastError = error;
        }
        const answer = !answered && isRecord(payload) ? input.answer?.(payload) : undefined;
        if (answer) {
          answered = true;
          answerWith(response, payload as Record<string, unknown>, answer);
          return;
        }
        response
          .writeHead(400, { "content-type": "application/json", "content-length": CAPTURE_REJECTION.length })
          .end(CAPTURE_REJECTION);
        if (payload === undefined) return;
        // Claude Code may retry in another shape after the error; the first full request wins.
        try {
          resolveCapture(input.parse(payload));
        } catch (error) {
          lastError = error;
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;

    const env = { ...captureEnvironment(input.env), ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}${prefix}` };
    const args = recorderArgs({
      model: input.model,
      effort: input.effort,
      extraArgs,
      settingsPath,
      prompt: input.prompt,
      permissionMode: input.permissionMode,
      // The turn after the answer is the one to read.
      maxTurns: input.answer ? 2 : 1,
    });
    child = spawnCommand(command, args, {
      // Claude Code's environment note names its working directory.
      cwd: input.cwd,
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Claude Code prints why it stopped without a request (a failed `!` command, an
    // unknown command) on stdout, and other problems on stderr.
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding("utf8");
      stream?.on("data", (chunk: string) => (output = (output + chunk).slice(-4_000)));
    }

    const failure = (why: string) => {
      const reason = lastError instanceof Error ? ` ${lastError.message}.` : "";
      const said = output.trim() ? ` Claude Code said: ${output.trim()}` : "";
      return new Error(`Couldn't read ${input.what}: ${why}.${reason}${said}`);
    };
    const exited = new Promise<never>((_, reject) => {
      child!.once("error", reject);
      child!.once("exit", (code) => reject(failure(`Claude Code exited (code ${code ?? "none"})`)));
    });
    const stopped = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(failure("Claude Code took too long")), input.timeoutMs ?? 60_000);
      onAbort = () => reject(input.signal?.reason ?? new Error("Aborted"));
      input.signal?.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([captured, exited, stopped]);
  } finally {
    clearTimeout(timer);
    if (onAbort) input.signal?.removeEventListener("abort", onAbort);
    if (child) killProcessTree(child);
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await rm(root, { recursive: true, force: true });
  }
}

function promptCacheEnabled(env: Record<string, string | undefined>): boolean {
  const raw = env[PROMPT_CACHE_ENV];
  return raw === undefined || raw.trim() === "" ? true : envFlagEnabled(raw);
}

/**
 * Run Claude Code once against a local server that records its first request, and
 * read its prompt and tools from it. Needs Claude Code installed and logged in.
 */
export async function captureClaudeCodePrompt(input: CaptureInput & { model: string }): Promise<ClaudeCodePrompt> {
  const marker = `PI_CLAUDE_CODE_PROMPT_END_${randomBytes(12).toString("hex")}`;
  return captureClaudeCodeRequest({
    ...input,
    what: "Claude Code's system prompt",
    prompt: "Reply with OK.",
    parse: (payload) => parseCapturedRequest(payload, marker),
    args: async (root) => {
      const appendPath = join(root, "append.md");
      await writeFile(appendPath, marker, "utf8");
      // Claude Code leaves out the tools that ask the user something unless something can answer.
      return ["--append-system-prompt-file", appendPath, "--permission-prompt-tool", "stdio"];
    },
  });
}

/** Captured again after this long, in case something the key doesn't cover has changed them. */
const TOOLS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const TOOLS_FILE_PREFIX = "tools-";
/** Files of earlier versions, whose key held the date: none is read after its day. */
const LEGACY_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

/**
 * Settings that can change what Claude Code's tool descriptions say. Which ones do isn't
 * documented and changes between versions (its git instructions, Read's token limit and the
 * cache lifetime all do), so every one of them counts.
 */
const TOOL_TEXT_ENV = /^(?:CLAUDE_CODE_|BASH_)|_PROMPT_CACHING_/u;
/**
 * Except those that Claude Code gives each of its sessions, which Pi inherits when it is
 * started from one: every such session would need a capture of its own. They change no tool
 * definition (checked with 2.1.355).
 */
const PER_SESSION_ENV = new Set([
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_TASK_LIST_ID",
]);

/** The settings a capture would run with that its tool definitions may depend on. */
function toolTextSettings(env: Record<string, string | undefined>): Array<[string, string]> {
  return Object.entries(captureEnvironment(env))
    .filter(([name]) => TOOL_TEXT_ENV.test(name) && !PER_SESSION_ENV.has(name))
    .sort(([left], [right]) => (left < right ? -1 : 1));
}

/**
 * Where the tool definitions of this Claude Code, login and model are cached. The login
 * counts because Claude Code words some of them by the plan. Not per folder, git state or
 * date: those only appear in Claude Code's prompt, never in its tool definitions.
 */
async function toolsCacheFile(
  input: { model: string; cwd?: string; cacheDir?: string; signal?: AbortSignal },
  env: Record<string, string | undefined>,
): Promise<{ dir: string; name: string } | undefined> {
  if (!promptCacheEnabled(env)) return undefined;
  const executable = await resolveClaudeExecutable(env);
  if (!executable) return undefined;
  try {
    const realExe = await realpath(executable);
    const { mtimeMs, size } = await stat(realExe);
    const key = [
      realExe,
      mtimeMs,
      size,
      input.model,
      process.platform,
      env.SHELL ?? "",
      CLAUDE_CODE_ACTIVE_TOOL_NAMES,
      toolTextSettings(env),
      claudeConfigDir(env),
      workflowSettings(input.cwd ?? process.cwd()),
      await claudeAccount(env, input.signal),
    ];
    const digest = createHash("sha256").update(JSON.stringify(key)).digest("hex");
    const base = env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
    return { dir: input.cacheDir ?? join(base, "pi-claude-code", "prompts"), name: `${TOOLS_FILE_PREFIX}${digest}.json` };
  } catch {
    return undefined;
  }
}

function isValidCachedTools(value: unknown): value is CapturedClaudeCodeTools {
  if (!isRecord(value) || !CLAUDE_CODE_CORE_TOOL_NAMES.every((name) => name in value)) return false;
  return Object.entries(value).every(
    ([name, tool]) =>
      isKnownClaudeCodeToolName(name) && isRecord(tool) && typeof tool.description === "string" && isRecord(tool.input_schema),
  );
}

async function readCachedTools(file: string): Promise<CapturedClaudeCodeTools | undefined> {
  try {
    if (Date.now() - (await stat(file)).mtimeMs > TOOLS_MAX_AGE_MS) return undefined;
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    return isValidCachedTools(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function ensurePrivateCacheDir(dir: string): Promise<boolean> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      if (info.uid !== process.getuid()) return false;
      if ((info.mode & 0o077) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Remove cache files that no session will read again. */
async function removeStaleFiles(dir: string): Promise<void> {
  const names = (await readdir(dir)).filter((name) => /\.(?:json|tmp)$/u.test(name));
  await Promise.allSettled(
    names.map(async (name) => {
      const file = join(dir, name);
      const maxAge = name.startsWith(TOOLS_FILE_PREFIX) ? TOOLS_MAX_AGE_MS : LEGACY_MAX_AGE_MS;
      if (Date.now() - (await stat(file)).mtimeMs > maxAge) await rm(file, { force: true });
    }),
  );
}

async function writeCachedTools(dir: string, name: string, tools: CapturedClaudeCodeTools): Promise<void> {
  if (!(await ensurePrivateCacheDir(dir))) return;
  const file = join(dir, name);
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(tools), { encoding: "utf8", mode: 0o600 });
    await rename(tmp, file);
    await removeStaleFiles(dir);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

/**
 * Claude Code's tool definitions for a model, from the on-disk cache or else from a capture,
 * so new sessions and subagents, also in new folders, need no extra Claude Code run.
 */
export async function claudeCodeTools(
  input: CaptureInput & {
    model: string;
    /** Override the cache directory (for tests). */
    cacheDir?: string;
  },
): Promise<CapturedClaudeCodeTools> {
  const target = await toolsCacheFile(input, { ...process.env, ...input.env });
  const cached = target && (await readCachedTools(join(target.dir, target.name)));
  if (cached) return cached;
  const { tools } = await captureClaudeCodePrompt(input);
  if (target) await writeCachedTools(target.dir, target.name, tools);
  return tools;
}
