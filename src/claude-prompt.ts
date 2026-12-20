import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, release as osRelease, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";
import {
  captureEnvironment,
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
  stripClaudeCodeDescriptionPrefix,
  type ClaudeCodeCoreToolName,
  type ClaudeCodeToolName,
} from "./claude-tools/names.ts";
import { envFlagEnabled } from "./env.ts";

/**
 * Claude Code's own system prompt and tool definitions, for Claude models that Pi
 * reaches through other providers (Anthropic, Amazon Bedrock, OpenRouter, GitHub
 * Copilot, a company gateway, ...) and for codemode script declarations.
 *
 * Claude Code only builds them while it makes a request, so the extension runs the
 * user's `claude` once against a local server that records the request and answers
 * with an error. Nothing reaches Anthropic.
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
const IDENTITY = /^You are Claude Code\b/u;
// Claude Code's token budget for its own session; meaningless for another provider.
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
 * The Claude Code model id for a provider's model id: `claude-haiku-5.5` (GitHub
 * Copilot), `claude-opus-5-5@20261001` (Vertex), `anthropic.claude-haiku-4-5-20251001-v1:0`
 * (Bedrock), and `anthropic/claude-opus-5.5-batch` (OpenRouter) become `claude-haiku-5-5`,
 * `claude-opus-5-5`, `claude-haiku-4-5`, and `claude-opus-5-5`. Claude Code's prompt
 * depends on the model.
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

/** Set `PI_CLAUDE_CODE_PROMPT_CACHE=0` to disable the on-disk prompt capture cache. */
export const PROMPT_CACHE_ENV = "PI_CLAUDE_CODE_PROMPT_CACHE";

const PROMPT_CACHE_SCHEMA_VERSION = 1;

export interface CaptureInput {
  /** Claude Code model id; Claude Code's default model when left out. */
  model?: string;
  cwd: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Skip reading/writing the on-disk prompt cache (e.g. for /claude-code-status). */
  bypassCache?: boolean;
  /** Override the cache directory (for tests). */
  cacheDir?: string;
}

/** Claude Code's command line for a run against the local recorder. */
function recorderArgs(input: { model?: string; extraArgs: string[]; settingsPath: string; prompt: string }): string[] {
  return [
    "-p",
    ...(input.model ? ["--model", input.model] : []),
    "--tools",
    CLAUDE_CODE_ACTIVE_TOOL_NAMES.join(","),
    ...input.extraArgs,
    "--settings",
    input.settingsPath,
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--max-turns",
    "1",
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
    input.prompt,
  ];
}

/** A model's whole answer of `text`, streamed when the request asked for a stream. */
function answerWith(response: http.ServerResponse, payload: Record<string, unknown>, text: string): void {
  const model = typeof payload.model === "string" ? payload.model : "claude";
  const usage = { input_tokens: 0, output_tokens: 0 };
  const message = { id: `msg_pi_${randomBytes(8).toString("hex")}`, type: "message", role: "assistant", model };
  if (payload.stream !== true) {
    const body = Buffer.from(JSON.stringify({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage }));
    response.writeHead(200, { "content-type": "application/json", "content-length": body.length }).end(body);
    return;
  }
  const events: Array<[string, unknown]> = [
    ["message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } }],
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
    await writeFile(settingsPath, JSON.stringify(input.settings ?? workerSettings({}, [...CLAUDE_CODE_ACTIVE_TOOL_NAMES])), "utf8");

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
          answerWith(response, payload, input.reply);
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
    const args = recorderArgs({ model: input.model, extraArgs: ["--output-format", "stream-json", "--verbose"], settingsPath, prompt: input.prompt });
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
 * the first request it accepts (Claude Code may retry in another shape). Nothing
 * reaches Anthropic. `what` names the result in error messages.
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
    const settings = input.settings ?? workerSettings({}, [...CLAUDE_CODE_ACTIVE_TOOL_NAMES]);
    await writeFile(settingsPath, JSON.stringify(settings), "utf8");
    const extraArgs = (await input.args?.(root)) ?? [];

    let resolveCapture!: (value: T) => void;
    let lastError: unknown;
    const captured = new Promise<T>((resolve) => (resolveCapture = resolve));
    server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method !== "POST" || url.pathname !== `${prefix}/v1/messages` || request.headers.origin) {
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        response
          .writeHead(400, { "content-type": "application/json", "content-length": CAPTURE_REJECTION.length })
          .end(CAPTURE_REJECTION);
        // Claude Code may retry in another shape after the error; the first full request wins.
        try {
          resolveCapture(input.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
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
    const args = recorderArgs({ model: input.model, extraArgs, settingsPath, prompt: input.prompt });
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

function localDateKey(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Detect whether `cwd` is outside git, in a normal checkout, or in a linked worktree (zero subprocesses). */
async function gitRepoKind(cwd: string): Promise<"none" | "repo" | "worktree"> {
  let dir = resolve(cwd);
  for (;;) {
    try {
      const info = await lstat(join(dir, ".git"));
      if (info.isDirectory()) return "repo";
      if (info.isFile()) return "worktree";
    } catch {
      // Walk up.
    }
    const parent = dirname(dir);
    if (parent === dir) return "none";
    dir = parent;
  }
}

function defaultPromptCacheDir(env: Record<string, string | undefined>): string {
  const xdg = env.XDG_CACHE_HOME?.trim();
  const base = xdg || join(homedir(), ".cache");
  return join(base, "pi-claude-code", "prompts");
}

function promptCacheEnabled(env: Record<string, string | undefined>): boolean {
  const raw = env[PROMPT_CACHE_ENV];
  return raw === undefined || raw.trim() === "" ? true : envFlagEnabled(raw);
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

function isValidCachedPrompt(value: unknown): value is ClaudeCodePrompt {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value.system) || value.system.length === 0 || !value.system.every((s) => typeof s === "string")) {
    return false;
  }
  if (value.environment !== undefined && typeof value.environment !== "string") return false;
  if (!isRecord(value.tools)) return false;
  for (const name of CLAUDE_CODE_CORE_TOOL_NAMES) {
    const def = value.tools[name];
    if (!isRecord(def) || typeof def.description !== "string" || !isRecord(def.input_schema)) return false;
  }
  for (const [name, def] of Object.entries(value.tools)) {
    if (!isKnownClaudeCodeToolName(name) || !isRecord(def) || typeof def.description !== "string" || !isRecord(def.input_schema)) {
      return false;
    }
  }
  return true;
}

async function computePromptCacheFile(
  input: CaptureInput & { model: string },
  mergedEnv: Record<string, string | undefined>,
): Promise<{ dir: string; file: string } | undefined> {
  if (input.bypassCache || !promptCacheEnabled(mergedEnv)) return undefined;
  const executable = await resolveClaudeExecutable(mergedEnv);
  if (!executable) return undefined;
  try {
    const realExe = await realpath(executable);
    const [exeStat, git] = await Promise.all([stat(realExe), gitRepoKind(input.cwd)]);
    const digest = createHash("sha256")
      .update(
        JSON.stringify({
          schema: PROMPT_CACHE_SCHEMA_VERSION,
          executable: realExe,
          mtimeMs: exeStat.mtimeMs,
          size: exeStat.size,
          model: input.model,
          cwd: resolve(input.cwd),
          date: localDateKey(),
          git,
          platform: process.platform,
          release: osRelease(),
          shell: mergedEnv.SHELL ?? "",
          tools: CLAUDE_CODE_ACTIVE_TOOL_NAMES,
        }),
      )
      .digest("hex");
    const dir = input.cacheDir ?? defaultPromptCacheDir(mergedEnv);
    return { dir, file: join(dir, `${digest}.json`) };
  } catch {
    return undefined;
  }
}

async function readCachedPrompt(file: string): Promise<ClaudeCodePrompt | undefined> {
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return isValidCachedPrompt(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function writeCachedPrompt(dir: string, file: string, prompt: ClaudeCodePrompt): Promise<void> {
  if (!(await ensurePrivateCacheDir(dir))) return;
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(prompt), { encoding: "utf8", mode: 0o600 });
    await rename(tmp, file);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

/**
 * Run Claude Code once against a local server that records its first request, and
 * read its prompt and tools from it. Needs Claude Code installed and logged in.
 *
 * Results are cached on disk keyed by Claude Code binary identity, model, cwd,
 * git/worktree state, OS/shell, and local date so fresh Pi sessions and subagents
 * skip repeated subprocess captures.
 */
export async function captureClaudeCodePrompt(input: CaptureInput & { model: string }): Promise<ClaudeCodePrompt> {
  const mergedEnv = { ...process.env, ...input.env };
  const cacheTarget = await computePromptCacheFile(input, mergedEnv);
  if (cacheTarget) {
    const cached = await readCachedPrompt(cacheTarget.file);
    if (cached) return cached;
  }

  const marker = `PI_CLAUDE_CODE_PROMPT_END_${randomBytes(12).toString("hex")}`;
  const captured = await captureClaudeCodeRequest({
    ...input,
    what: "Claude Code's system prompt",
    prompt: "Reply with OK.",
    parse: (payload) => parseCapturedRequest(payload, marker),
    args: async (root) => {
      const appendPath = join(root, "append.md");
      await writeFile(appendPath, marker, "utf8");
      return ["--append-system-prompt-file", appendPath];
    },
  });
  if (cacheTarget) {
    await writeCachedPrompt(cacheTarget.dir, cacheTarget.file, captured);
  }
  return captured;
}

/** A tool definition with Claude Code's description and schema, when it is one of this extension's tools. */
function withClaudeCodeDefinition(tool: unknown, prompt: ClaudeCodePrompt): unknown {
  if (!isRecord(tool) || typeof tool.name !== "string" || typeof tool.description !== "string") return tool;
  if (!isKnownClaudeCodeToolName(tool.name)) return tool;
  const captured = prompt.tools[tool.name];
  if (!captured) return tool;
  const suffix = stripClaudeCodeDescriptionPrefix(tool.name, tool.description);
  // Another extension's tool named `Read` keeps its own definition.
  if (suffix === undefined) return tool;
  // `strict` was chosen for Pi's schema, not for Claude Code's.
  const { strict: _strict, ...rest } = tool;
  return {
    ...rest,
    // Keep what Pi appended, such as how codemode scripts call the tool.
    description: captured.description + suffix,
    input_schema: structuredClone(captured.input_schema),
  };
}

/** Claude Code's prompt and environment note, then Pi's prompt; cache markers stay where Pi put them. */
function withClaudeCodeSystem(system: unknown, prompt: ClaudeCodePrompt): unknown {
  const blocks = typeof system === "string" ? [{ type: "text", text: system }] : Array.isArray(system) ? system : [];
  if (blocks.length === 0) return system;
  const first = blocks[0];
  // Pi's client already starts an Anthropic OAuth request with Claude Code's identity line.
  const hasIdentity = isRecord(first) && typeof first.text === "string" && IDENTITY.test(first.text);
  const texts = [...prompt.system.filter((text) => !(hasIdentity && IDENTITY.test(text))), ...(prompt.environment ? [prompt.environment] : [])];
  const added = texts.map((text) => ({ type: "text", text }));
  return hasIdentity ? [first, ...added, ...blocks.slice(1)] : [...added, ...blocks];
}

/**
 * Give an Anthropic Messages request Claude Code's tool definitions for every
 * declared Claude Code tool, and, with `system`, Claude Code's system prompt
 * before Pi's. A request without a system prompt (a continued message thread)
 * keeps its own.
 */
export function applyClaudeCodePrompt(
  payload: Record<string, unknown>,
  prompt: ClaudeCodePrompt,
  options: { system: boolean },
): Record<string, unknown> {
  const output: Record<string, unknown> = { ...payload };
  if (Array.isArray(payload.tools)) output.tools = payload.tools.map((tool) => withClaudeCodeDefinition(tool, prompt));
  if (Array.isArray(payload.messages)) {
    // Tools added mid-conversation arrive as `tool_addition` blocks in system messages.
    output.messages = payload.messages.map((message) => {
      if (!isRecord(message) || !Array.isArray(message.content)) return message;
      let changed = false;
      const content = message.content.map((block) => {
        if (!isRecord(block) || block.type !== "tool_addition" || !isRecord(block.tool)) return block;
        const definition = withClaudeCodeDefinition(block.tool.definition, prompt);
        if (definition === block.tool.definition) return block;
        changed = true;
        return { ...block, tool: { ...block.tool, definition } };
      });
      return changed ? { ...message, content } : message;
    });
  }
  if (options.system && payload.system !== undefined) output.system = withClaudeCodeSystem(payload.system, prompt);
  return output;
}

function sanitizeCapturedParameters(inputSchema: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(inputSchema);
  delete copy.$schema;
  return copy;
}

/** A Pi transcript tool with Claude Code's description and parameters, when it is one of this extension's tools. */
function withClaudeCodeTranscriptTool(tool: unknown, prompt: ClaudeCodePrompt): unknown {
  if (!isRecord(tool) || typeof tool.name !== "string" || typeof tool.description !== "string") return tool;
  if (!isKnownClaudeCodeToolName(tool.name)) return tool;
  const captured = prompt.tools[tool.name];
  if (!captured) return tool;
  const suffix = stripClaudeCodeDescriptionPrefix(tool.name, tool.description);
  // Another extension's tool named `Read` keeps its own definition.
  if (suffix === undefined) return tool;
  return {
    ...tool,
    description: captured.description + suffix,
    parameters: sanitizeCapturedParameters(captured.input_schema),
  };
}

/** Prepend Claude Code's prompt and environment note to a Pi system message's `content`, ahead of Pi's `sections`. */
function prependSystemContent(content: unknown, prefix: string): unknown {
  if (!prefix) return content;
  if (typeof content === "string") {
    if (content === prefix || content.startsWith(`${prefix}\n\n`)) return content;
    return content ? `${prefix}\n\n${content}` : prefix;
  }
  if (Array.isArray(content)) {
    const first = content[0];
    if (isRecord(first) && first.type === "text" && typeof first.text === "string") {
      if (first.text === prefix || first.text.startsWith(`${prefix}\n\n`)) return content;
    }
    return [{ type: "text", text: prefix }, ...content];
  }
  return prefix;
}

/**
 * Give a Pi transcript (for non-`anthropic-messages` APIs such as Bedrock Converse,
 * OpenAI Completions on OpenRouter, or Pi Messages) Claude Code's tool definitions on
 * every system message's `toolsAdded`, and, with `system`, Claude Code's system prompt
 * and environment note ahead of Pi's structured prompt sections.
 */
export function applyClaudeCodeTranscript<T>(
  messages: readonly T[],
  prompt: ClaudeCodePrompt,
  options: { system: boolean },
): T[] {
  const prefix = [...prompt.system, ...(prompt.environment ? [prompt.environment] : [])].join("\n\n");
  let sawLeadingSystem = false;
  return messages.map((raw) => {
    if (!isRecord(raw) || raw.role !== "system") return raw;
    const isLeading = !sawLeadingSystem;
    sawLeadingSystem = true;
    let next: Record<string, unknown> | undefined;
    if (isLeading && options.system && prefix) {
      const updatedContent = prependSystemContent(raw.content, prefix);
      if (updatedContent !== raw.content) next = { ...raw, content: updatedContent };
    }
    if (Array.isArray(raw.toolsAdded)) {
      let toolsChanged = false;
      const toolsAdded = raw.toolsAdded.map((tool) => {
        const updated = withClaudeCodeTranscriptTool(tool, prompt);
        if (updated !== tool) toolsChanged = true;
        return updated;
      });
      if (toolsChanged) next = { ...(next ?? raw), toolsAdded };
    }
    return (next ?? raw) as T;
  });
}
