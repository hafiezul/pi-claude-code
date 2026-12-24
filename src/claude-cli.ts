import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync, mkdtempSync, rmSync } from "node:fs";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { spawn, type ChildProcess } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { TurnRelay } from "./turn-relay.ts";
import {
  PlanLimitError,
  rejectingPlanLimit,
  resetSentence,
  resetsWithinRetries,
  usageCreditsAllowed,
  usageCreditsChargeError,
  type RateLimitInfo,
} from "./billing.ts";
import { CLAUDE_CODE_TOOL_NAMES, denyRulesForTools } from "./claude-tools/names.ts";
import { contentText, isBlankText, isRecord } from "./shared.ts";
import { claudeCodeToolsMode, envFlagEnabled } from "./env.ts";
import { relayCacheControl, rememberBilling, requestRetention, type CacheControl, type CacheRetention } from "./cache-retention.ts";
import type { DiscoveredClaudeModel } from "./model-catalog.ts";
import type {
  AnthropicStreamEvent,
  NativeFrame,
  NativeMessage,
  NativeOutputEvent,
  NativeResult,
  NativeUsage,
} from "./native-types.ts";
import type { EffortMessagePlan, NativeSystemInjection, ToolManifestEntry } from "./transcript.ts";

export const INSTALL_HINT =
  "Claude Code is not installed. Install it with `npm install -g @anthropic-ai/claude-code` " +
  "or set PI_CLAUDE_CODE_COMMAND to the executable.";
export const LOGIN_HINT = "Claude Code is installed but not logged in. Run `claude auth login` and try again.";
/** Optional PowerShell host used to launch a configured `.ps1` Claude Code command. */
export const POWERSHELL_ENV = "PI_CLAUDE_CODE_POWERSHELL";

export interface ClaudeStatus {
  available: boolean;
  loggedIn: boolean;
  /** True when Claude Code reports a Claude Pro/Max-style subscription login. */
  subscription: boolean;
  authMethod?: string;
  plan?: string;
  /** Changes with the account, its organization and its plan. A hash, since it covers the e-mail address. */
  account?: string;
  detail?: string;
  command?: string;
  /**
   * Set when `claude auth status` could not be spawned, exited without a JSON
   * payload, or returned unparsable JSON. A genuine logout leaves this unset.
   */
  diagnostic?: boolean;
}

export interface RunClaudeInput {
  /** The name Claude Code is started with. */
  model: string;
  /** Working directory exposed to Claude and used for Pi tool paths. */
  cwd?: string;
  frames: NativeFrame[];
  systemPrompt: string;
  /** The end of `systemPrompt` that only this session has, as one or more blocks; the rest is cached separately. */
  sessionPrompt?: string | readonly string[];
  manifest: ToolManifestEntry[];
  extraBody: Record<string, unknown>;
  /**
   * True when this request belongs to an in-process subagent session. Subagents use a
   * dedicated warm worker pool so concurrent subagents keep their own warm workers
   * across tool rounds without evicting the parent session's warm worker.
   */
  subagent?: boolean;
  /**
   * Claude Code's own tools (such as Read and Bash) whose definitions Claude Code
   * sends itself. The launch settings stop Claude Code from running them, so the
   * model's calls come back to Pi like any other tool call.
   */
  claudeTools?: string[];
  /**
   * Pi's definitions for `claudeTools`. Claude Code leaves some of its tools out
   * of the request (Monitor and PushNotification under
   * CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC; Workflow, whose settings it isn't given), so the relay adds
   * any that are missing. Calls to them come back to Pi like any other tool call.
   */
  claudeToolDefinitions?: ClaudeToolDefinition[];
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  upstreamUrl?: string;
  /** Native system messages Claude Code injected immediately after that user message. */
  initialSystemMessages?: unknown[];
  /** For each replayed assistant turn, the date reminder first sent right before it. */
  dateReminders?: Array<string | undefined>;
  /** For each replayed assistant turn, Claude Code's other reminders sent right before it. */
  reminders?: Array<unknown[] | undefined>;
  /** Pi system/tool deltas to restore at their historical assistant boundaries. */
  nativeSystemInjections?: NativeSystemInjection[];
  /** Beta features appended to Claude Code's own request header by the turn relay. */
  betas?: string[];
  /** Per-message effort levels to insert so effort changes keep the prompt cache. */
  effortPlan?: EffortMessagePlan;
  /** Enable Claude Code fast mode (`speed: "fast"`). */
  fastMode?: boolean;
  /**
   * Keep earlier turns' thinking in the request. Without it the relay drops replayed
   * thinking everywhere, also from the turn a warm process holds itself, so warm and
   * fresh processes send the same prefix.
   */
  keepThinking?: boolean;
  /**
   * Pi's prompt cache retention. Every `cache_control` marker in the request is set to
   * it: 5 minutes for "short" and for "none", 1 hour for "long". The relay never strips
   * Claude Code's markers (see `relayCacheControl`); callers that want no caching leave out
   * `sessionId` to run on a one-shot process instead.
   * Unset, it is resolved from `PI_CACHE_RETENTION`, and without that Claude Code decides,
   * except on usage credits (see `requestRetention`).
   */
  cacheRetention?: CacheRetention;
  onEvent?: (event: AnthropicStreamEvent) => void;
  /** Pi session whose linear continuation may reuse a warm Claude process. */
  sessionId?: string;
}

export interface RunClaudeOutput {
  message: NativeMessage;
  result: NativeResult;
  usage: NativeUsage;
  exitCode: number;
  relay: {
    upstreamRequests: number;
    blockedRequests: number;
    requestId?: string;
  };
  initialSystemMessages?: unknown[];
  /** The date reminder this request ended with, if the date had changed. */
  dateReminder?: string;
  /** Claude Code's other reminders at the end of this request. */
  reminders?: unknown[];
  /** Latest plan-limit status Claude Code reported for this turn. */
  rateLimit?: RateLimitInfo;
}

function configuredCommand(env: Record<string, string | undefined>): string {
  return envValue(env, "PI_CLAUDE_CODE_COMMAND") || "claude";
}

/**
 * Read an environment entry. Windows environment blocks are case-insensitive
 * (`Path`, not `PATH`), and copying `process.env` into a plain object loses
 * Node's case-insensitive proxy, so look the name up case-insensitively there.
 */
function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  if (process.platform !== "win32") return undefined;
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Candidate paths for a command name, in the order Windows would resolve them. */
function commandCandidates(command: string, env: Record<string, string | undefined>): string[] {
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) return [resolve(command)];

  const extensions =
    process.platform === "win32"
      ? (envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").flatMap((suffix) => [suffix, suffix.toLowerCase()])
      : [""];
  const candidates: string[] = [];
  for (const directory of (envValue(env, "PATH") || "").split(delimiter)) {
    if (!directory) continue;
    for (const suffix of extensions) {
      candidates.push(join(directory, process.platform === "win32" && extname(command) ? command : command + suffix));
    }
  }
  return candidates;
}

export async function resolveClaudeExecutable(
  env: Record<string, string | undefined> = process.env,
): Promise<string | undefined> {
  for (const candidate of commandCandidates(configuredCommand(env), env)) {
    if (await executable(candidate)) return candidate;
  }
  return undefined;
}

/**
 * PowerShell host for a configured `.ps1` command. Noninteractive and
 * deterministic: an explicit override wins, then PowerShell 7 (`pwsh`) because
 * its native argument forwarding preserves embedded quotes, then the Windows
 * PowerShell that ships with every supported Windows release.
 */
function resolvePowerShell(env: Record<string, string | undefined>): string {
  const configured = envValue(env, POWERSHELL_ENV)?.trim();
  if (configured) return configured;
  for (const command of ["pwsh", "powershell"]) {
    const candidate = commandCandidates(command, env).find((path) => existsSync(path));
    if (candidate) return candidate;
  }
  return "powershell.exe";
}

/** The environment Claude Code runs with: no `ANTHROPIC_API_KEY`, and `PI_CLAUDE_CODE_CONFIG_DIR` mapped. */
export function claudeEnvironment(env: Record<string, string | undefined>): Record<string, string> {
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    // Windows environment names are case-insensitive, so strip every spelling.
    const apiKey = process.platform === "win32" ? key.toUpperCase() === "ANTHROPIC_API_KEY" : key === "ANTHROPIC_API_KEY";
    if (!apiKey) output[key] = value;
  }
  const configDir = envValue(output, "PI_CLAUDE_CODE_CONFIG_DIR");
  if (configDir) output.CLAUDE_CONFIG_DIR = configDir;
  return output;
}

const OUTPUT_GRACE_MS = 1_000;

/** Run a Claude Code command to completion and capture its output. Exported for tests. */
export async function captureProcess(
  command: string,
  args: string[],
  env: Record<string, string>,
  signal?: AbortSignal,
  timeoutMs = 20_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  signal?.throwIfAborted();
  const child = spawnCommand(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => (stdout = (stdout + chunk).slice(-1_000_000)));
  child.stderr?.on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-65_536)));

  const abort = () => killProcessTree(child);
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let grace: NodeJS.Timeout | undefined;
  try {
    const code = await childExit(child);
    // The last output can still be unread at `exit`. A process it left behind may keep the
    // pipes open, so don't wait for `close` for long.
    await Promise.race([closed, new Promise<void>((resolve) => (grace = setTimeout(resolve, OUTPUT_GRACE_MS)))]);
    signal?.throwIfAborted();
    return { code, stdout, stderr };
  } finally {
    clearTimeout(grace);
    child.stdout?.destroy();
    child.stderr?.destroy();
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function outputTail(text: string, limit = 500): string {
  const trimmed = text.trim();
  return trimmed.length > limit ? `...${trimmed.slice(-limit)}` : trimmed;
}

/** Parse the `claude auth status` payload, tolerating leading non-JSON noise. */
function statusPayload(stdout: string): Record<string, unknown> | undefined {
  const text = stdout.trim();
  if (!text) return undefined;
  const candidates = [text];
  const brace = text.indexOf("{");
  if (brace > 0) candidates.push(text.slice(brace));
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      // Try the next candidate; a parse failure is reported by the caller.
    }
  }
  return undefined;
}

const statusChecks = new Map<string, Promise<ClaudeStatus>>();

export async function getClaudeStatus(
  envInput: Record<string, string | undefined> = process.env,
  signal?: AbortSignal,
): Promise<ClaudeStatus> {
  signal?.throwIfAborted();
  const env = claudeEnvironment(envInput);
  const key = readyStatusKey(env);
  // Pi asks up to four times at once when it starts. They share one process, so an abort
  // only ends the wait of the caller it belongs to.
  let check = statusChecks.get(key);
  if (!check) statusChecks.set(key, (check = checkClaudeStatus(env).finally(() => statusChecks.delete(key))));
  const done = new AbortController();
  const aborted = new Promise<never>((_, reject) =>
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true, signal: done.signal }),
  );
  const status = await Promise.race([check, aborted]).finally(() => done.abort());
  // Pi checks the login when it starts, so the first request needn't check again.
  if (status.loggedIn && status.command) {
    readyStatusCache.set(key, { command: status.command, account: status.account, expires: Date.now() + READY_STATUS_TTL_MS });
    rememberLoginBilling(status);
  } else {
    readyStatusCache.delete(key);
  }
  return status;
}

/** Where the last login seen with these settings is noted: only whether it is a plan, and which. */
function lastLoginFile(env: Record<string, string>, command: string): string {
  const base = envValue(env, "XDG_CACHE_HOME")?.trim() || join(homedir(), ".cache");
  return join(base, "pi-claude-code", `login-${digest([readyStatusKey(env), command])}.json`);
}

/**
 * The login as Pi's own checks need it, to show or hide the models. Pi waits for those
 * before it shows its editor, also when another provider is in use, so they get the last
 * login right away while Claude Code is asked again. Requests wait for that answer
 * (`readyClaudeCommand`, `claudeAccount`), and so does a first start or one after a logout.
 */
export async function lastClaudeStatus(
  envInput: Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<ClaudeStatus> {
  signal?.throwIfAborted();
  const env = claudeEnvironment(envInput);
  // Started first, so that a request right after this joins it.
  const check = getClaudeStatus(env);
  check.catch(() => undefined);
  const command = await resolveClaudeExecutable(env);
  if (command) {
    try {
      const { plan, authMethod, account } = JSON.parse(await readFile(lastLoginFile(env, command), "utf8")) as Partial<ClaudeStatus>;
      const status = { available: true, loggedIn: true, subscription: !!plan, command, plan, authMethod, account };
      rememberLoginBilling(status);
      return status;
    } catch {
      // Not seen before.
    }
  }
  return getClaudeStatus(env, signal);
}

async function noteLogin(env: Record<string, string>, command: string, status: ClaudeStatus): Promise<void> {
  const file = lastLoginFile(env, command);
  if (!status.loggedIn) return rm(file, { force: true });
  const login = JSON.stringify({ plan: status.plan, authMethod: status.authMethod, ...(status.account ? { account: status.account } : {}) });
  if ((await readFile(file, "utf8").catch(() => undefined)) === login) return;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, login, { mode: 0o600 });
}

/** A long-lived token (`claude setup-token`) reports no plan either, but draws on one. */
function rememberLoginBilling(status: ClaudeStatus): void {
  rememberBilling({ apiKey: !status.plan && !!status.authMethod?.startsWith("api_key") });
}

async function checkClaudeStatus(env: Record<string, string>): Promise<ClaudeStatus> {
  const command = await resolveClaudeExecutable(env);
  if (!command) return { available: false, loggedIn: false, subscription: false, detail: INSTALL_HINT };
  const status = await askClaudeStatus(env, command);
  await noteLogin(env, command, status).catch(() => undefined);
  return status;
}

async function askClaudeStatus(env: Record<string, string>, command: string): Promise<ClaudeStatus> {
  let result: { code: number; stdout: string; stderr: string };
  try {
    result = await captureProcess(command, ["auth", "status"], env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      available: true,
      loggedIn: false,
      subscription: false,
      command,
      diagnostic: true,
      detail: `Claude Code status check failed: ${message}`,
    };
  }

  const payload = statusPayload(result.stdout);
  if (!payload) {
    // A launch or CLI failure must not masquerade as a logged-out account.
    const output = outputTail(result.stdout) || outputTail(result.stderr) || "(no output)";
    return {
      available: true,
      loggedIn: false,
      subscription: false,
      command,
      diagnostic: true,
      detail: `Claude Code status check failed (exit ${result.code}): unexpected auth status output: ${output}`,
    };
  }

  // Claude Code reports a logout as JSON with `loggedIn: false`, sometimes with
  // a non-zero exit code. Only a JSON payload is authoritative for login state.
  const loggedIn = payload.loggedIn === true;
  const plan = typeof payload.subscriptionType === "string" ? payload.subscriptionType : undefined;
  return {
    available: true,
    loggedIn,
    subscription: loggedIn && !!plan,
    command,
    authMethod: typeof payload.authMethod === "string" ? payload.authMethod : undefined,
    plan,
    account: loggedIn ? digest([payload.authMethod, payload.orgId, payload.email, plan, payload.planTier]) : undefined,
    detail: loggedIn ? undefined : LOGIN_HINT,
  };
}

const READY_STATUS_TTL_MS = 300_000;
const readyStatusCache = new Map<string, { command: string; account?: string; expires: number }>();

function readyStatusKey(env: Record<string, string>): string {
  return JSON.stringify([
    configuredCommand(env),
    envValue(env, "PATH"),
    envValue(env, "HOME") ?? envValue(env, "USERPROFILE"),
    env.CLAUDE_CONFIG_DIR,
    envValue(env, POWERSHELL_ENV),
  ]);
}

/**
 * Resolve a logged-in Claude Code executable. Successful checks (getClaudeStatus)
 * are cached briefly because a session goes through many workers, and an extra
 * `claude auth status` process before each of them adds latency.
 */
export async function readyClaudeCommand(
  envInput: Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<string> {
  const env = claudeEnvironment(envInput);
  const cached = readyStatusCache.get(readyStatusKey(env));
  if (cached && cached.expires > Date.now()) return cached.command;

  const status = await getClaudeStatus(env, signal);
  if (!status.available || !status.command) throw new Error(INSTALL_HINT);
  if (!status.loggedIn) throw new Error(status.detail ?? LOGIN_HINT);
  return status.command;
}

/** The login of a Claude Code (`ClaudeStatus.account`), from the same short-lived cache; undefined when logged out. */
export async function claudeAccount(
  envInput: Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const env = claudeEnvironment(envInput);
  const cached = readyStatusCache.get(readyStatusKey(env));
  if (cached && cached.expires > Date.now()) return cached.account;
  // Read the non-PII account hash noted in login-*.json if available so prompt-cache
  // key computation doesn't block on spawning a 355 ms `claude auth status` process.
  const command = await resolveClaudeExecutable(env);
  if (command) {
    try {
      const saved = JSON.parse(await readFile(lastLoginFile(env, command), "utf8")) as Partial<ClaudeStatus>;
      if (typeof saved.account === "string" && saved.account) return saved.account;
    } catch {
      // Not cached on disk yet.
    }
  }
  return (await getClaudeStatus(env, signal)).account;
}

function isDiscoveredModel(value: unknown): value is DiscoveredClaudeModel {
  if (!value || typeof value !== "object") return false;
  const model = value as Partial<DiscoveredClaudeModel>;
  return (
    typeof model.value === "string" &&
    typeof model.displayName === "string" &&
    typeof model.description === "string" &&
    (model.resolvedModel === undefined || typeof model.resolvedModel === "string")
  );
}

/** Ask the installed Claude Code process for the account's selectable model catalog. */
export async function discoverClaudeModels(
  envInput: Record<string, string | undefined> = process.env,
  signal?: AbortSignal,
  timeoutMs = 20_000,
): Promise<DiscoveredClaudeModel[]> {
  signal?.throwIfAborted();
  const env = processEnvironment(envInput, {}, "discovery");
  const command = await resolveClaudeExecutable(env);
  if (!command) throw new Error(INSTALL_HINT);

  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    "default",
    "--tools",
    "",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--no-session-persistence",
    "--mcp-config",
    JSON.stringify({ mcpServers: {} }),
  ];
  const child = spawnCommand(command, args, {
    cwd: process.cwd(),
    env,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-65_536)));

  const abort = () => killProcessTree(child);
  signal?.addEventListener("abort", abort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child);
  }, timeoutMs);

  const requestId = `pi-models-${Date.now()}`;
  child.stdin?.write(
    `${JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } })}\n`,
  );
  child.stdin?.end(
    `${JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "model-catalog-probe" }] },
      shouldQuery: false,
    })}\n`,
  );

  let models: DiscoveredClaudeModel[] | undefined;
  try {
    const reader = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    for await (const line of reader) {
      if (!line.trim()) continue;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (event.type !== "control_response") continue;
      const envelope = event.response as Record<string, unknown> | undefined;
      if (envelope?.request_id !== requestId || envelope.subtype !== "success") continue;
      const response = envelope.response as Record<string, unknown> | undefined;
      if (Array.isArray(response?.models)) {
        models = response.models.filter(isDiscoveredModel);
        if (models.length > 0) return models;
      }
    }
    const exitCode = await childExit(child);
    signal?.throwIfAborted();
    if (timedOut) throw new Error("Claude Code model discovery timed out");
    if (exitCode !== 0) throw new Error(`Claude Code model discovery failed${stderr ? `: ${stderr.trim().slice(-500)}` : ""}`);
    if (!models?.length) throw new Error("Claude Code returned no selectable models");
    return models;
  } catch (error) {
    if (timedOut) throw new Error("Claude Code model discovery timed out", { cause: error });
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    if (child.exitCode === null) killProcessTree(child);
  }
}

// cmd.exe reparses the whole `/c` string, so tokens need cmd-level escaping in
// addition to the quoting the receiving program's own command line parser
// (CommandLineToArgvW) expects. The token rules below follow https://qntm.org/cmd.
const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/gu;

function escapeCmdCommand(value: string): string {
  return value.replace(CMD_META_CHARS, "^$1");
}

function escapeCmdArgument(value: string): string {
  // Double backslashes that precede a quote, or that would precede the closing
  // quote added below, so the child's parser restores them verbatim.
  const quoted = `"${value.replace(/(?=(\\+?)?)\1"/gu, '$1$1\\"').replace(/(?=(\\+?)?)\1$/u, "$1$1")}"`;
  return quoted.replace(CMD_META_CHARS, "^$1");
}

/** PowerShell single-quoted literal: everything is literal except `'`, which doubles. */
function powershellLiteral(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

/**
 * Launch a configured `.ps1` Claude Code command through a noninteractive
 * PowerShell. The script text travels as `-EncodedCommand` so the Windows
 * command line parser never sees the scripts' arguments.
 */
function spawnPowerShellScript(
  command: string,
  args: string[],
  options: Parameters<typeof spawn>[2],
): ChildProcess {
  const shell = resolvePowerShell(options?.env ?? process.env);
  // `-Command` collapses a script's exit code to 0 or 1, so forward it explicitly.
  const script = [
    [`& ${powershellLiteral(command)}`, ...args.map(powershellLiteral)].join(" "),
    "$ok = $?",
    "if ($LASTEXITCODE) { exit $LASTEXITCODE }",
    "if (-not $ok) { exit 1 }",
  ].join("; ");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return spawn(
    shell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    options,
  );
}

/**
 * Spawn Claude Code. `.cmd`/`.bat` shims need a cmd.exe command line that is
 * escaped once and passed verbatim; `.ps1` needs a PowerShell host. Native
 * executables (and every POSIX command) are spawned directly.
 */
export function spawnCommand(
  command: string,
  args: string[],
  options: Parameters<typeof spawn>[2],
): ChildProcess {
  if (process.platform !== "win32") return spawn(command, args, options);
  if (/\.(?:cmd|bat)$/iu.test(command)) {
    const comspec = envValue(options?.env ?? {}, "COMSPEC") || process.env.COMSPEC || "cmd.exe";
    const line = `"${[escapeCmdCommand(command), ...args.map(escapeCmdArgument)].join(" ")}"`;
    return spawn(comspec, ["/d", "/s", "/c", line], { ...options, windowsVerbatimArguments: true });
  }
  if (/\.ps1$/iu.test(command)) return spawnPowerShellScript(command, args, options);
  return spawn(command, args, options);
}

function childExit(child: ChildProcess): Promise<number> {
  // It may have exited while its output was being read.
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code !== null) resolve(code);
      else reject(new Error(`Claude Code exited from signal ${signal ?? "unknown"}`));
    });
  });
}

export function killProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.unref();
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // It exited between the checks.
    }
  }
}

class AsyncQueue<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(value: IteratorResult<T>) => void> = [];
  private ended = false;
  private failure?: Error;

  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.values.push(value);
  }

  end(error?: Error): void {
    this.ended = true;
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  async next(signal: AbortSignal | undefined, timeoutMs: number): Promise<T | undefined> {
    if (this.values.length) return this.values.shift();
    if (this.ended) {
      if (this.failure) throw this.failure;
      return undefined;
    }
    signal?.throwIfAborted();

    return new Promise<T | undefined>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        fn();
      };
      const waiter = (item: IteratorResult<T>) =>
        finish(() => {
          if (item.done && this.failure) reject(this.failure);
          else resolve(item.done ? undefined : item.value);
        });
      const onAbort = () => finish(() => reject(signal?.reason ?? new Error("Claude Code request aborted")));
      const timer = setTimeout(() => finish(() => reject(new Error("Claude Code stream timed out"))), timeoutMs);
      this.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

function conflictingEnvironment(env: Record<string, string>): string[] {
  const conflicts = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_FOUNDRY_API_KEY"].filter(
    (key) => !!env[key],
  );
  for (const key of ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) {
    if (envFlagEnabled(env[key])) conflicts.push(key);
  }
  return conflicts;
}

function processEnvironment(
  input: Record<string, string | undefined> | undefined,
  extraBody: Record<string, unknown>,
  purpose: "request" | "discovery" = "request",
): Record<string, string> {
  const env = claudeEnvironment({ ...process.env, ...input });
  const conflicts = conflictingEnvironment(env);
  if (conflicts.length) {
    throw new Error(`Claude Code subscription provider refuses conflicting auth/backend overrides: ${conflicts.join(", ")}`);
  }
  delete env.CLAUDE_CODE_EXTRA_BODY;
  applyWorkerFlags(env, purpose);
  if (typeof extraBody.max_tokens === "number") env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(extraBody.max_tokens);
  return env;
}

/**
 * Environment for a Claude Code run that only records its request to a local server
 * (see claude-prompt.ts). Nothing is sent upstream, so the auth/backend checks of
 * conversation workers don't apply, but a cloud backend must be off: Claude Code
 * would send it the request instead of the local server.
 */
export function captureEnvironment(input: Record<string, string | undefined> | undefined): Record<string, string> {
  const env = claudeEnvironment({ ...process.env, ...input });
  for (const key of [
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_EXTRA_BODY",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
  ]) {
    delete env[key];
  }
  applyWorkerFlags(env, "request");
  return env;
}

function applyWorkerFlags(env: Record<string, string>, purpose: "request" | "discovery"): void {
  Object.assign(env, {
    CLAUDE_CODE_ENTRYPOINT: "pi-agent",
    ENABLE_TOOL_SEARCH: "false",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_FEEDBACK_COMMAND: "1",
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
    CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
    // Deprecated. An inherited opt-in or managed settings could still turn it on, and Pi's
    // tool list would then lack the tool that Claude Code refers to.
    CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
    // Claude Code would add these as reminders to user messages and tool
    // results. The relay also strips anything else it adds there.
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
    CLAUDE_CODE_MAX_RETRIES: "0",
    DISABLE_AUTO_COMPACT: "1",
    DISABLE_COMPACT: "1",
    CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off",
    DISABLE_ERROR_REPORTING: "1",
  });
  // These flags also disable the feature flags that unlock Claude Code's served
  // model catalog. Discovery inherits the user's choices instead of forcing them;
  // conversation workers remain isolated from nonessential traffic.
  if (purpose === "request") {
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    env.DISABLE_TELEMETRY = "1";
  }
}

/**
 * Writes a frame stamped with a fresh uuid, which Claude Code echoes back on that frame's result.
 * Claude Code would run a prompt like "/clear" itself instead of sending it. A space ahead
 * prevents that, and never gets to Claude: the relay puts Pi's own text in its place.
 */
async function writeFrame(child: ChildProcess, frame: NativeFrame): Promise<string> {
  if (!child.stdin?.writable) throw new Error("Claude Code stdin closed during history replay");
  const uuid = randomUUID();
  const { stdin } = child;
  const content = frame.message.content.map((block) =>
    frame.type === "user" && isRecord(block) && block.type === "text" && String(block.text).startsWith("/")
      ? { ...block, text: ` ${block.text}` }
      : block,
  );
  await new Promise<void>((resolve, reject) => {
    stdin.write(`${JSON.stringify({ ...frame, message: { ...frame.message, content }, uuid })}\n`, (error) => (error ? reject(error) : resolve()));
  });
  return uuid;
}

/**
 * Anthropic error types that stand for a server-side failure (HTTP 500 and 529).
 * Sent as an error event inside a 200 stream, they are as transient as the status.
 */
const SERVER_STREAM_ERROR_TYPES = new Set(["api_error", "overloaded_error"]);

/** True when the result names user messages and this turn's frame is not one of them. */
function resultIsForAnotherMessage(result: NativeResult, uuid: string): boolean {
  const ids = result.user_message_uuids;
  return Array.isArray(ids) && ids.length > 0 && !ids.includes(uuid);
}

function nativeErrorText(event: Extract<NativeOutputEvent, { type: "assistant" }>): string | undefined {
  const messageError = (event.message as Record<string, unknown>).error;
  if (!event.error && !messageError) return undefined;
  return event.message.content
    .filter((block): block is Extract<(typeof event.message.content)[number], { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function withoutCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheControl);
  if (!value || typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key !== "cache_control") output[key] = withoutCacheControl(child);
  }
  return output;
}

interface NativeRequestMessage {
  role?: string;
  content?: unknown;
}

function requestMessages(body: Buffer | undefined): NativeRequestMessage[] | undefined {
  if (!body) return undefined;
  try {
    const payload = JSON.parse(body.toString("utf8")) as { messages?: unknown };
    return Array.isArray(payload.messages) ? (payload.messages as NativeRequestMessage[]) : undefined;
  } catch {
    return undefined;
  }
}

function deriveInitialSystemMessages(messages: NativeRequestMessage[] | undefined): unknown[] | undefined {
  if (messages?.[0]?.role !== "user") return undefined;
  let end = 1;
  while (messages[end]?.role === "system") end += 1;
  const systems = messages.slice(1, end);

  // A replayed history from an older carrier has the date reminder at the
  // moving tail rather than in the initial environment reminder. Snapshot it
  // beside the environment so the next request has a stable prefix.
  let trailingStart = messages.length;
  while (trailingStart > end && messages[trailingStart - 1]?.role === "system") trailingStart -= 1;
  if (trailingStart < messages.length) systems.push(...messages.slice(trailingStart));
  return systems.length ? structuredClone(systems) : undefined;
}

/** Claude Code's date reminder, alone or as the last paragraph of another reminder. */
const DATE_REMINDER = /(?:^|\n\n)(Today's date is \d{4}-\d{2}-\d{2}\.)\s*$/u;

/** Take the date reminders out of the system messages from `start` on. Returns the newest one. */
function takeDateReminders(messages: NativeRequestMessage[], start: number): string | undefined {
  let newest: string | undefined;
  const strip = (text: string) => {
    const match = DATE_REMINDER.exec(text);
    if (!match) return text;
    newest = match[1]!;
    return text.slice(0, match.index);
  };
  for (let index = start; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role !== "system" || !contentText(message.content, "")) continue;
    message.content =
      typeof message.content === "string"
        ? strip(message.content)
        : (message.content as unknown[]).flatMap((block) => {
            if (!isRecord(block) || typeof block.text !== "string") return [block];
            const text = strip(block.text);
            return text || text === block.text ? [{ ...block, text }] : [];
          });
    if ((message.content as string | unknown[]).length === 0) messages.splice(index--, 1);
  }
  return newest;
}

/** Repeat each date reminder where it was first sent: right before the assistant turn that answered it. */
function insertDateReminders(
  messages: NativeRequestMessage[],
  reminders: Array<string | undefined>,
): NativeRequestMessage[] {
  let ordinal = 0;
  return messages.flatMap((message) => {
    const reminder = message.role === "assistant" ? reminders[ordinal++] : undefined;
    return reminder ? [dateMessage(reminder), message] : [message];
  });
}

function dateMessage(text: string): NativeRequestMessage {
  return { role: "system", content: [{ type: "text", text }] };
}

/** Mark a message's last block. False when it has no block that can carry a marker. */
function setCacheBreakpoint(message: NativeRequestMessage, marker: CacheControl): boolean {
  if (typeof message.content === "string") {
    if (!message.content) return false;
    message.content = [{ type: "text", text: message.content, cache_control: { ...marker } }];
    return true;
  }
  if (!Array.isArray(message.content) || message.content.length === 0) return false;
  const last: unknown = message.content.at(-1);
  if (!isRecord(last)) return false;
  last.cache_control = { ...marker };
  return true;
}

/**
 * Take a block's marker away. Not with `delete`: a single object that lost a property makes
 * V8 serialize the whole request on its slow path, which takes five times as long. So does a
 * single string that is still a slice of another one (see `ownText`).
 */
function clearCacheBreakpoint(block: unknown): void {
  if (isRecord(block) && block.cache_control) block.cache_control = undefined;
}

/** The same text as a string of its own. A long slice only points into the string it came from. */
function ownText(slice: string): string {
  return JSON.parse(JSON.stringify(slice)) as string;
}

/** Anthropic rejects a request with more than this many `cache_control` blocks. */
const MAX_CACHE_BREAKPOINTS = 4;

/** Markers on top-level entries: tools and system blocks are the only places they apply. */
function countCacheBreakpoints(entries: unknown): number {
  return Array.isArray(entries) ? entries.filter((entry) => isRecord(entry) && entry.cache_control).length : 0;
}

/**
 * Remove block markers from a message, including those inside tool results, without
 * touching tool inputs (a tool's own argument may be named `cache_control`).
 */
function stripMessageCacheControl(message: NativeRequestMessage): void {
  messageBlocks(message, true).forEach(clearCacheBreakpoint);
}

/** A message's blocks, and with `nested` also those inside its tool results. */
function messageBlocks(message: NativeRequestMessage, nested = false): ContentBlock[] {
  if (!Array.isArray(message.content)) return [];
  return message.content.filter(isRecord).flatMap((block) =>
    nested && block.type === "tool_result" && Array.isArray(block.content)
      ? [block, ...block.content.filter(isRecord)]
      : [block],
  );
}

function countMessageBreakpoints(messages: NativeRequestMessage[]): number {
  return messages.reduce(
    (sum, message) => sum + messageBlocks(message, true).filter((block) => block.cache_control).length,
    0,
  );
}

/**
 * Own every message-level cache breakpoint, within the `budget` the tools and system
 * prompt leave of Anthropic's four. Claude Code marks its own last message, and
 * restoreCanonicalUserContent keeps that marker, so once Pi appends or drops trailing
 * system messages the stale marker can be one too many: every message marker is
 * cleared, then placed again by priority.
 *
 * 1. The tail: the last message that can carry a marker, so each request writes the
 *    cache the next one reads.
 * 2. The anchor. Once a prior queried user exists, the exact previous query boundary,
 *    which avoids relying on automatic lookback (notably unreliable with images); the
 *    native environment marker moves there. Before that, the last existing marker
 *    ahead of the first assistant turn (the native environment marker).
 * 3. Any budget left keeps other existing markers (the last one per message) where
 *    they were, latest first.
 */
function setReplayCacheBreakpoints(messages: NativeRequestMessage[], budget: number, marker: CacheControl): void {
  const { replayed, tail, existing, anchorIndex } = replayBreakpoints(messages);
  const extras = existing.filter(
    (entry) =>
      entry.index !== tail &&
      entry.index !== anchorIndex &&
      !(replayed && messages[entry.index]!.role === "system"),
  );

  for (const message of messages) {
    if (message.role === "system") message.content = withoutCacheControl(message.content);
    else stripMessageCacheControl(message);
  }
  const restore = (entry: (typeof existing)[number]) => {
    ((messages[entry.index]!.content as unknown[])[entry.position] as ContentBlock).cache_control = entry.marker;
  };

  let remaining = budget;
  if (remaining > 0 && tail >= 0 && setCacheBreakpoint(messages[tail]!, marker)) remaining -= 1;
  if (remaining > 0 && anchorIndex !== undefined && anchorIndex !== tail) {
    if (!replayed) restore(existing.find((entry) => entry.index === anchorIndex)!);
    if (!replayed || setCacheBreakpoint(messages[anchorIndex]!, marker)) remaining -= 1;
  }
  for (const entry of extras.reverse().slice(0, Math.max(0, remaining))) restore(entry);
}

/** Where `setReplayCacheBreakpoints` wants its breakpoints, read before it clears any marker. */
function replayBreakpoints(messages: NativeRequestMessage[]) {
  const userIndexes = messages
    .map((message, index) => (message.role === "user" ? index : -1))
    .filter((index) => index >= 0);
  const replayed = userIndexes.length >= 3;

  let tail = messages.length - 1;
  while (tail >= 0 && !hasMarkableContent(messages[tail]!)) tail -= 1;

  // The last marked block of each message.
  const existing = messages.flatMap((message, index) => {
    const blocks = messageBlocks(message);
    const block = blocks.findLast((candidate) => candidate.cache_control);
    return block ? [{ index, position: (message.content as unknown[]).indexOf(block), marker: block.cache_control }] : [];
  });
  const firstAssistant = messages.findIndex((message) => message.role === "assistant");
  const anchorIndex = replayed
    ? userIndexes.at(-2)!
    : firstAssistant < 0
      ? undefined
      : existing.findLast((entry) => entry.index < firstAssistant && entry.index !== tail)?.index;
  return { replayed, tail, existing, anchorIndex };
}

function hasMarkableContent(message: NativeRequestMessage): boolean {
  if (typeof message.content === "string") return message.content.length > 0;
  return Array.isArray(message.content) && isRecord(message.content.at(-1));
}

type ContentBlock = Record<string, unknown>;

/** The note a text block starts with after a downscaled image, mapping coordinates to the original. */
function imageScaleNote(block: unknown): string | undefined {
  if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return undefined;
  return /^\[Image: original \d+x\d+[^\]]*\]/u.exec(block.text)?.[0];
}

/**
 * Claude Code's note in place of an image it removed to fit its media limits. In a tool
 * result it is a plain text block, in the user's own message it is wrapped in a reminder.
 */
function isMediaRemovedNote(block: unknown): boolean {
  return (
    isRecord(block) &&
    block.type === "text" &&
    typeof block.text === "string" &&
    /^(?:<system-reminder>\n)?\[media removed: request limit\./u.test(block.text)
  );
}

/** Images in a message that Claude Code neither kept nor left a note for. */
function countUnmarkedRemovals(canonical: unknown[], wire: unknown[]): number {
  const isImage = (block: unknown) => isRecord(block) && block.type === "image";
  const accounted = wire.filter((block) => isImage(block) || isMediaRemovedNote(block)).length;
  return Math.max(0, canonical.filter(isImage).length - accounted);
}

/**
 * Rebuild native user content from Pi's canonical blocks. Claude Code adds
 * reminders (auto-memory, account context, attachments) to user messages and
 * appends them to tool-result text; none of that is Pi history. Canonical
 * blocks are matched in order to Claude Code's blocks by type, and anything
 * Claude Code added is dropped. Images are the exception: Claude Code may
 * downscale them and add a coordinate note, after the image or at the end of
 * the message, so its copies and notes are kept. Pi writes the same note after
 * an image it downscaled itself; that one is a canonical block like any other.
 * In a long session Claude Code also removes images to fit its media limits. Those
 * stay removed, since sending them back would only hit the same limit, and the note
 * Claude Code puts in their place is kept.
 */
function alignCanonicalContent(canonical: unknown[], wire: unknown[], where: string): unknown[] {
  const output: unknown[] = [];
  const piNotes = canonical.map(imageScaleNote);
  // Claude Code's own notes, by wire position. Only the note itself is kept: Claude Code
  // ends it with a newline or not depending on what it put next.
  const addedNotes = wire.map((block) => {
    const note = imageScaleNote(block);
    const index = note === undefined ? -1 : piNotes.indexOf(note);
    if (index < 0) return note;
    piNotes.splice(index, 1);
    return undefined;
  });
  let cursor = 0;
  // Older versions (2.1.325) left no note in the user's own message; the oldest images went first.
  let unmarkedRemovals = countUnmarkedRemovals(canonical, wire);
  const keepAddedNotes = (end: number) => {
    for (const note of addedNotes.slice(cursor, end)) if (note) output.push({ type: "text", text: ownText(note) });
  };
  for (const block of canonical) {
    if (!isRecord(block)) throw new Error(`Claude Code request has an invalid canonical block in ${where}`);
    if (block.type === "image" && unmarkedRemovals > 0) {
      unmarkedRemovals -= 1;
      continue;
    }
    // Results are found by their call. A process that made several calls holds its own
    // answers to them in the order they finished, and Pi's results after those.
    const index = wire.findIndex(
      (candidate, position) =>
        (position >= cursor || block.type === "tool_result") &&
        !addedNotes[position] &&
        isRecord(candidate) &&
        (candidate.type === block.type || (block.type === "image" && isMediaRemovedNote(candidate))) &&
        (block.type !== "tool_result" || candidate.tool_use_id === block.tool_use_id),
    );
    if (index < 0) throw new Error(`Claude Code request lost a ${String(block.type)} block in ${where}`);
    const native = wire[index] as ContentBlock;
    keepAddedNotes(index);
    cursor = Math.max(cursor, index + 1);

    if (block.type === "image") {
      output.push(withoutCacheControl(native));
    } else if (block.type === "tool_result" && Array.isArray(block.content) && Array.isArray(native.content)) {
      output.push({ ...block, content: alignCanonicalContent(block.content, native.content, where) });
    } else {
      output.push({ ...block });
    }
  }
  keepAddedNotes(wire.length);
  return output;
}

/**
 * Give replayed tool calls the input Claude wrote, and their turn its order. A process changes
 * its own turns: it fills in Claude Code's defaults (Edit gets `replace_all: false`) and moves
 * text between parallel calls ahead of them. One that replays the history does neither, so the
 * prefix, and with it the cache, would depend on which of them sends it.
 */
function restoreToolCalls(messages: NativeRequestMessage[], frames: NativeFrame[]): void {
  const firstCall = (blocks: unknown[]) => blocks.filter(isRecord).find((block) => block.type === "tool_use")?.id;
  const turns = new Map(frames.map(({ message }) => [firstCall(message.content), message.content]));
  for (const message of messages) {
    const wire = messageBlocks(message);
    const call = firstCall(wire);
    const own = turns.get(call);
    if (call === undefined || own?.length !== wire.length) continue;
    message.content = own.map((block, index) => {
      const { cache_control } = wire[index]!;
      return { ...(block as ContentBlock), ...(cache_control ? { cache_control } : {}) };
    });
  }
}

/** Replace every native user message's content with Pi's canonical content for it. */
function restoreCanonicalUserContent(messages: NativeRequestMessage[], frames: NativeFrame[]): void {
  const canonical = frames.filter((frame) => frame.type === "user");
  const native = messages.filter((message) => message.role === "user");
  if (native.length !== canonical.length) {
    throw new Error(
      `Claude Code request has ${native.length} user messages where Pi's history has ${canonical.length}`,
    );
  }
  native.forEach((message, index) => {
    const wire = Array.isArray(message.content)
      ? message.content
      : typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : [];
    // Keep Claude Code's breakpoint on this message even if it marked a dropped block.
    const marker = (wire.findLast((block) => isRecord(block) && block.cache_control) as ContentBlock | undefined)
      ?.cache_control;
    const content = alignCanonicalContent(canonical[index]!.message.content, wire, `user message ${index}`);
    if (marker && content.length) {
      content[content.length - 1] = { ...(content.at(-1) as ContentBlock), cache_control: structuredClone(marker) };
    }
    message.content = content;
  });
}

function injectNativeSystemMessages(
  messages: NativeRequestMessage[],
  injections: NativeSystemInjection[],
): NativeRequestMessage[] {
  const byAssistant = new Map<number, NativeRequestMessage[]>();
  const trailing: NativeRequestMessage[] = [];
  for (const injection of injections) {
    const message = { role: "system", content: structuredClone(injection.content) };
    if (injection.beforeAssistant === null) trailing.push(message);
    else {
      const pending = byAssistant.get(injection.beforeAssistant) ?? [];
      pending.push(message);
      byAssistant.set(injection.beforeAssistant, pending);
    }
  }

  const output: NativeRequestMessage[] = [];
  let assistantOrdinal = 0;
  for (const message of messages) {
    if (message.role === "assistant") {
      output.push(...(byAssistant.get(assistantOrdinal) ?? []));
      byAssistant.delete(assistantOrdinal);
      assistantOrdinal += 1;
    }
    output.push(message);
  }
  if (byAssistant.size > 0) throw new Error("Claude Code request lost an assistant boundary needed by system history");
  output.push(...trailing);
  return output;
}

/**
 * Give what all sessions share of the system prompt a cache breakpoint of its own, by
 * splitting Claude Code's last system block where `sessionPrompt` begins (see
 * system-prompt.ts). The text stays the same. Of the breakpoints before that block only the
 * first stays: the one after the tools or, when the tools have none, after Claude Code's
 * identity line. A session whose shared part differs after all (another set of skills, a
 * newer Pi) then still reads the tools. Of the session's own blocks only the first gets one;
 * a breakpoint in the messages covers what follows. Returns that block, or nothing when the
 * prompt doesn't end as expected; the request then keeps its layout.
 */
function splitSystemPrompt(
  payload: { system?: unknown; tools?: unknown },
  sessionPrompt: string | readonly string[] | undefined,
  marker: CacheControl,
): Record<string, unknown> | undefined {
  const blocks = typeof sessionPrompt === "string" ? [sessionPrompt] : (sessionPrompt ?? []);
  const text = blocks.join("");
  if (!text || !Array.isArray(payload.system)) return undefined;
  const last: unknown = payload.system.at(-1);
  if (!isRecord(last) || typeof last.text !== "string" || !last.text.endsWith(text)) return undefined;
  const at = last.text.length - text.length;
  if (at === 0) return undefined;
  const before = [...(Array.isArray(payload.tools) ? payload.tools : []), ...payload.system.slice(0, -1)];
  before.filter((block) => isRecord(block) && block.cache_control).slice(1).forEach(clearCacheBreakpoint);
  const [own, ...others] = blocks.map((block) => ({ ...last, text: block, cache_control: undefined as CacheControl | undefined }));
  own!.cache_control = { ...marker };
  payload.system.splice(-1, 1, { ...last, text: ownText(last.text.slice(0, at)), cache_control: { ...marker } }, own, ...others);
  return own;
}

function normalizeLeadingSystemCache(system: unknown, marker: CacheControl): void {
  if (!Array.isArray(system)) return;
  system.forEach(clearCacheBreakpoint);
  const last: unknown = system.at(-1);
  if (isRecord(last)) last.cache_control = { ...marker };
}

/**
 * Give every `cache_control` marker in the request the same lifetime (see
 * `relayCacheControl`). Markers restored from earlier requests or the initial system
 * snapshot carry whatever TTL those had. Only block-level markers are touched: tool
 * entries, system blocks, message blocks and the blocks inside tool results. Tool
 * inputs and input schemas are left alone, since a tool's own argument may be named
 * `cache_control`.
 */
function normalizeCacheMarkers(
  payload: { messages?: NativeRequestMessage[]; system?: unknown; tools?: unknown },
  marker: CacheControl,
): void {
  const apply = (block: ContentBlock) => {
    if (block.cache_control !== undefined) block.cache_control = { ...marker };
  };
  if (Array.isArray(payload.tools)) payload.tools.filter(isRecord).forEach(apply);
  if (Array.isArray(payload.system)) payload.system.filter(isRecord).forEach(apply);
  for (const message of payload.messages ?? []) messageBlocks(message, true).forEach(apply);
}

/**
 * Insert effort-only system messages: each replayed assistant turn is preceded by the
 * level it was produced at, and the request ends with the active level. A request's
 * tail marker becomes the next request's historical marker, so the prefix never moves.
 * They carry no cache_control and are added after breakpoints are placed.
 */
export function insertEffortMessages(messages: NativeRequestMessage[], plan: EffortMessagePlan): NativeRequestMessage[] {
  const assistants = messages.filter((message) => message.role === "assistant").length;
  const history = assistants === plan.history.length ? plan.history : [];
  const marker = (effort: string) => ({ role: "system", content: [], output_config: { effort } });
  const output: NativeRequestMessage[] = [];
  let ordinal = 0;
  for (const message of messages) {
    if (message.role === "assistant") {
      const effort = history[ordinal++];
      if (effort) output.push(marker(effort));
    }
    output.push(message);
  }
  output.push(marker(plan.active));
  return output;
}

export interface ClaudeToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/**
 * Add Claude Code tools that Pi offers but Claude Code left out of its request.
 * Claude Code sends its tools sorted by name, so each missing one goes in at its
 * sorted place; the list then stays the same on every turn and keeps the cache.
 */
export function addMissingClaudeTools(tools: unknown, definitions: readonly ClaudeToolDefinition[]): unknown[] | undefined {
  if (!Array.isArray(tools) || definitions.length === 0) return undefined;
  const present = new Set(tools.map((tool) => (tool && typeof tool === "object" ? (tool as { name?: unknown }).name : undefined)));
  const missing = definitions.filter((definition) => !present.has(definition.name));
  if (missing.length === 0) return undefined;
  const output = [...tools];
  for (const definition of [...missing].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const entry = { name: definition.name, description: definition.description, input_schema: definition.input_schema };
    // Only Claude Code's own (unprefixed, non-server) tools take part in the ordering.
    let index = output.findIndex((tool) => {
      const record = tool as { name?: unknown; type?: unknown };
      return (
        typeof record.name === "string" &&
        record.type === undefined &&
        !record.name.startsWith("mcp__") &&
        record.name > definition.name
      );
    });
    if (index === -1) {
      index = output.findIndex((tool) => {
        const name = (tool as { name?: unknown }).name;
        return typeof name === "string" && name.startsWith("mcp__");
      });
    }
    if (index === -1) output.push(entry);
    else output.splice(index, 0, entry);
  }
  return output;
}

/**
 * Drop thinking from every replayed assistant message. Claude Code drops it when it
 * replays Pi's history into a fresh process, but a warm process keeps it on the turn
 * it produced itself; without this the two send different prefixes and the prompt
 * cache misses from that turn on. A message that holds only thinking keeps it.
 */
export function withoutReplayedThinking(messages: NativeRequestMessage[]): void {
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const content = message.content.filter(
      (block) => !isRecord(block) || (block.type !== "thinking" && block.type !== "redacted_thinking"),
    );
    if (content.length > 0 && content.length !== message.content.length) message.content = content;
  }
}

/** The date reminders of a conversation whose date changed since its first request. */
export interface DateReminders {
  /** For each replayed assistant turn, the reminder first sent right before it. */
  history: Array<string | undefined>;
  /** Set by `rewriteInitialRequest`: the reminder it added at the end of this request. */
  added?: string;
}

/** Claude Code's other reminders ("The task tools haven't been used recently"), by their content. */
export interface Reminders {
  /** For each replayed assistant turn, those sent right before it, if that was recorded. */
  history: Array<unknown[] | undefined>;
  /** Set by `rewriteInitialRequest`: those at the end of this request. */
  added?: unknown[];
}

/**
 * Keep Claude Code's reminders where they were first sent. When one is due depends on how
 * Claude Code counts turns, and it counts those it received itself (parallel calls one by
 * one) differently from replayed ones. Without the record, a fresh process would move them,
 * and the prompt cache would miss from there on.
 */
function placeReminders(messages: NativeRequestMessage[], start: number, reminders: Reminders): NativeRequestMessage[] {
  const turns = messages.filter((message) => message.role === "assistant").length;
  const history = reminders.history.length === turns ? reminders.history : [];
  const added: unknown[] = (reminders.added = []);
  let ordinal = 0;
  return messages.flatMap((message, index): NativeRequestMessage[] => {
    if (message.role === "assistant") {
      const sent = history[ordinal++] ?? [];
      return [...sent.map((content) => ({ role: "system", content: structuredClone(content) })), message];
    }
    if (index < start || message.role !== "system") return [message];
    if (ordinal === turns) added.push(withoutCacheControl(message.content));
    return history[ordinal] ? [] : [message];
  });
}

/** Cached byte-immutable prefix of a warm worker's conversation before `anchorIndex`. */
export interface RewritePrefixCache {
  cacheKey: string;
  rawPrefix: Buffer;
  rewrittenPrefix: Buffer;
  prefixUserCount: number;
  prefixAssistantCount: number;
  prefixFrameCount: number;
  initialText: string;
  tailMessages: number;
}

/** Find the byte offset of `[` for a top-level JSON array property (e.g. `"messages":[`), or -1. */
function locateTopLevelArrayOpen(buf: Buffer, key: string): number {
  const len = buf.length;
  let i = 0;
  while (i < len && buf[i]! <= 32) i++;
  if (i >= len || buf[i] !== 0x7b) return -1; // '{'
  i++;
  const keyBuf = Buffer.from(`"${key}"`);
  while (i < len) {
    while (i < len && (buf[i]! <= 32 || buf[i] === 0x2c)) i++;
    if (i >= len || buf[i] === 0x7d) return -1; // '}'
    if (buf[i] !== 0x22) return -1; // '"'
    const keyStart = i;
    i++;
    while (i < len) {
      const b = buf[i]!;
      if (b === 0x5c) i += 2;
      else if (b === 0x22) {
        i++;
        break;
      } else i++;
    }
    const keyEnd = i;
    while (i < len && buf[i]! <= 32) i++;
    if (i >= len || buf[i] !== 0x3a) return -1; // ':'
    i++;
    while (i < len && buf[i]! <= 32) i++;
    if (keyEnd - keyStart === keyBuf.length && buf.subarray(keyStart, keyEnd).equals(keyBuf)) {
      return i < len && buf[i] === 0x5b ? i : -1; // '['
    }
    // Skip this top-level value.
    i = skipJsonValue(buf, i);
    if (i < 0) return -1;
  }
  return -1;
}

function skipJsonValue(buf: Buffer, start: number): number {
  const len = buf.length;
  let i = start;
  while (i < len && buf[i]! <= 32) i++;
  if (i >= len) return -1;
  const first = buf[i]!;
  if (first === 0x22) {
    i++;
    while (i < len) {
      const b = buf[i]!;
      if (b === 0x5c) i += 2;
      else if (b === 0x22) return i + 1;
      else i++;
    }
    return -1;
  }
  if (first === 0x7b || first === 0x5b) {
    let depth = 0;
    let inString = false;
    while (i < len) {
      const b = buf[i]!;
      if (inString) {
        if (b === 0x5c) i += 2;
        else {
          if (b === 0x22) inString = false;
          i++;
        }
      } else {
        if (b === 0x22) inString = true;
        else if (b === 0x7b || b === 0x5b) depth++;
        else if (b === 0x7d || b === 0x5d) {
          depth--;
          if (depth === 0) return i + 1;
        }
        i++;
      }
    }
    return -1;
  }
  while (i < len && buf[i] !== 0x2c && buf[i] !== 0x7d && buf[i] !== 0x5d && buf[i]! > 32) i++;
  return i;
}

/** Find the byte offset of the `,` after `count` elements inside a JSON array starting at `openBracket` (`[`). */
function findArraySplitComma(buf: Buffer, openBracket: number, count: number): number {
  let i = openBracket + 1;
  const len = buf.length;
  for (let item = 0; item < count; item++) {
    i = skipJsonValue(buf, i);
    if (i < 0) return -1;
    while (i < len && buf[i]! <= 32) i++;
    if (item === count - 1) return i < len && buf[i] === 0x2c ? i : -1;
    if (i >= len || buf[i] !== 0x2c) return -1;
    i++;
  }
  return -1;
}

function applyRelayExtraBody(
  payload: Record<string, unknown>,
  relayExtraBody: Record<string, unknown> | undefined,
): void {
  if (!relayExtraBody) return;
  for (const [key, value] of Object.entries(relayExtraBody)) {
    if (value !== undefined) payload[key] = structuredClone(value);
  }
}

function prefixCacheKey(
  keepThinking: boolean,
  marker: CacheControl,
  initialSystemMessages: unknown[] | undefined,
  datePrefix: Array<string | undefined>,
  reminderPrefix: Array<unknown[] | undefined>,
  effortPrefix: Array<string | undefined> | undefined,
  injectionPrefixCount: number,
  prefixAssistantCount: number,
  prefixUserCount: number,
  prefixFrameCount: number,
  nativeInjections: NativeSystemInjection[] | undefined,
): string {
  const prefixInjections = nativeInjections?.filter(
    (item) => item.beforeAssistant !== null && item.beforeAssistant < prefixAssistantCount,
  );
  return digest([
    keepThinking,
    marker,
    initialSystemMessages ?? null,
    datePrefix,
    reminderPrefix,
    effortPrefix ?? null,
    injectionPrefixCount,
    prefixUserCount,
    prefixFrameCount,
    prefixInjections ?? null,
  ]);
}

function tryRewriteWithPrefixCache(
  body: Buffer,
  frames: NativeFrame[],
  initialSystemMessages: unknown[] | undefined,
  nativeSystemInjections: NativeSystemInjection[] | undefined,
  effortPlan: EffortMessagePlan | undefined,
  claudeToolDefinitions: readonly ClaudeToolDefinition[] | undefined,
  keepThinking: boolean,
  cacheRetention: CacheRetention | undefined,
  sessionPrompt: string | readonly string[] | undefined,
  dates: DateReminders,
  reminders: Reminders,
  relayExtraBody: Record<string, unknown> | undefined,
  cache: RewritePrefixCache,
): Buffer | undefined {
  // Periodically refresh the frozen boundary so the tail never grows unboundedly.
  if (cache.tailMessages > 16 || !initialSystemMessages?.length) return undefined;
  const openBracket = locateTopLevelArrayOpen(body, "messages");
  if (openBracket < 0) return undefined;
  const prefixStart = openBracket + 1;
  const commaAt = prefixStart + cache.rawPrefix.length;
  if (body.length <= commaAt || body[commaAt] !== 0x2c) return undefined;
  if (!body.subarray(prefixStart, commaAt).equals(cache.rawPrefix)) return undefined;

  // Build tiny tail JSON containing only the wrapper + messages from `anchorIndex` onward.
  const tailBody = Buffer.concat([body.subarray(0, prefixStart), body.subarray(commaAt + 1)]);
  const payload = JSON.parse(tailBody.toString("utf8")) as Record<string, unknown> & {
    messages?: NativeRequestMessage[];
    system?: unknown;
    tools?: unknown;
  };
  applyRelayExtraBody(payload, relayExtraBody);
  const marker = relayCacheControl(cacheRetention, payload);
  if (claudeToolDefinitions?.length) {
    const tools = addMissingClaudeTools(payload.tools, claudeToolDefinitions);
    if (tools) payload.tools = tools;
  }

  let messages = payload.messages;
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const tailFrames = frames.slice(cache.prefixFrameCount);
  const tailCanonicalUsers = tailFrames.filter((f) => f.type === "user").length;
  const tailNativeUsers = messages.filter((m) => m.role === "user").length;
  if (tailNativeUsers !== tailCanonicalUsers || cache.prefixUserCount + tailNativeUsers < 3) return undefined;

  const tailAssistants = messages.filter((m) => m.role === "assistant").length;
  const totalAssistants = cache.prefixAssistantCount + tailAssistants;
  const fullDateHistory = totalAssistants === dates.history.length ? dates.history : [];
  const fullReminderHistory = totalAssistants === reminders.history.length ? reminders.history : [];
  const fullEffortHistory = effortPlan && totalAssistants === effortPlan.history.length ? effortPlan.history : undefined;

  const prefixInjectionCount =
    nativeSystemInjections?.filter((i) => i.beforeAssistant !== null && i.beforeAssistant < cache.prefixAssistantCount).length ?? 0;
  const expectedKey = prefixCacheKey(
    keepThinking,
    marker,
    initialSystemMessages,
    fullDateHistory.slice(0, cache.prefixAssistantCount),
    fullReminderHistory.slice(0, cache.prefixAssistantCount),
    fullEffortHistory?.slice(0, cache.prefixAssistantCount),
    prefixInjectionCount,
    cache.prefixAssistantCount,
    cache.prefixUserCount,
    cache.prefixFrameCount,
    nativeSystemInjections,
  );
  if (expectedKey !== cache.cacheKey) return undefined;

  restoreCanonicalUserContent(messages, tailFrames);
  restoreToolCalls(messages, tailFrames);
  if (!keepThinking) withoutReplayedThinking(messages);

  const newest = takeDateReminders(messages, 0);
  const stated = fullDateHistory.findLast((r) => r !== undefined);
  if (newest && (stated ? newest !== stated : !cache.initialText.includes(newest))) dates.added = newest;

  while (messages.at(-1)?.role === "system") {
    const trailingText = contentText(messages.at(-1)?.content, "");
    if (!trailingText || !cache.initialText.includes(trailingText)) break;
    messages.pop();
  }
  messages = messages.filter((message) => {
    if (message.role !== "system") return true;
    if ((message as Record<string, unknown>).output_config) return true;
    const text = contentText(message.content, "");
    return !text || !cache.initialText.includes(text);
  });

  const tailReminders: Reminders = { history: fullReminderHistory.slice(cache.prefixAssistantCount) };
  messages = placeReminders(messages, 0, tailReminders);
  reminders.added = tailReminders.added;

  if (nativeSystemInjections) {
    const shifted = nativeSystemInjections
      .filter((item) => item.beforeAssistant === null || item.beforeAssistant >= cache.prefixAssistantCount)
      .map((item) =>
        item.beforeAssistant === null
          ? item
          : { ...item, beforeAssistant: item.beforeAssistant - cache.prefixAssistantCount },
      );
    messages = injectNativeSystemMessages(messages, shifted);
  }
  messages = insertDateReminders(messages, fullDateHistory.slice(cache.prefixAssistantCount));
  if (dates.added) messages.push(dateMessage(dates.added));
  payload.messages = messages;

  const split = splitSystemPrompt(payload, sessionPrompt, marker);
  if (!split && nativeSystemInjections) normalizeLeadingSystemCache(payload.system, marker);

  // In the full list `replayed === true` (since prefixUserCount + tailNativeUsers >= 3),
  // so tail gets 1 marker on `tail` and 1 marker on `tailUserIndexes.at(-2)` (the anchor).
  const tailUserIndexes = messages.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i >= 0);
  if (tailUserIndexes.length < 2) return undefined;
  let tailIdx = messages.length - 1;
  while (tailIdx >= 0 && !hasMarkableContent(messages[tailIdx]!)) tailIdx -= 1;
  const anchorIdx = tailUserIndexes.at(-2)!;

  const remaining = () => MAX_CACHE_BREAKPOINTS - countCacheBreakpoints(payload.tools) - countCacheBreakpoints(payload.system);
  const wanted = anchorIdx !== tailIdx ? 2 : 1;
  if (split && wanted > remaining()) clearCacheBreakpoint(split);

  for (const message of messages) {
    if (message.role === "system") message.content = withoutCacheControl(message.content);
    else stripMessageCacheControl(message);
  }
  let budget = remaining();
  if (budget > 0 && tailIdx >= 0 && setCacheBreakpoint(messages[tailIdx]!, marker)) budget -= 1;
  if (budget > 0 && anchorIdx !== tailIdx && setCacheBreakpoint(messages[anchorIdx]!, marker)) budget -= 1;

  if (effortPlan) {
    payload.messages = insertEffortMessages(payload.messages!, {
      active: effortPlan.active,
      history: fullEffortHistory ? fullEffortHistory.slice(cache.prefixAssistantCount) : [],
    });
  }
  normalizeCacheMarkers(payload, marker);

  const tailSerialized = Buffer.from(JSON.stringify(payload));
  const outOpen = locateTopLevelArrayOpen(tailSerialized, "messages");
  if (outOpen < 0) return undefined;
  cache.tailMessages = messages.length;
  return Buffer.concat([
    tailSerialized.subarray(0, outOpen + 1),
    cache.rewrittenPrefix,
    Buffer.from(","),
    tailSerialized.subarray(outOpen + 1),
  ]);
}

export function rewriteInitialRequest(
  body: Buffer,
  frames: NativeFrame[],
  initialSystemMessages: unknown[] | undefined,
  nativeSystemInjections?: NativeSystemInjection[],
  effortPlan?: EffortMessagePlan,
  claudeToolDefinitions?: readonly ClaudeToolDefinition[],
  keepThinking = false,
  cacheRetention?: CacheRetention,
  sessionPrompt?: string | readonly string[],
  dates: DateReminders = { history: [] },
  reminders: Reminders = { history: [] },
  options?: {
    relayExtraBody?: Record<string, unknown>;
    prefixCache?: { current?: RewritePrefixCache };
    derivedInitialSystem?: { value?: unknown[] };
  },
): Buffer {
  const relayExtraBody = options?.relayExtraBody;
  if (options?.prefixCache?.current) {
    const fast = tryRewriteWithPrefixCache(
      body,
      frames,
      initialSystemMessages,
      nativeSystemInjections,
      effortPlan,
      claudeToolDefinitions,
      keepThinking,
      cacheRetention,
      sessionPrompt,
      dates,
      reminders,
      relayExtraBody,
      options.prefixCache.current,
    );
    if (fast) return fast;
    options.prefixCache.current = undefined;
  }

  const payload = JSON.parse(body.toString("utf8")) as Record<string, unknown> & {
    messages?: NativeRequestMessage[];
    system?: unknown;
    tools?: unknown;
  };
  applyRelayExtraBody(payload, relayExtraBody);
  // Claude Code's cache markers stay on the wire for every retention, "none" included.
  const marker = relayCacheControl(cacheRetention, payload);
  if (claudeToolDefinitions?.length) {
    const tools = addMissingClaudeTools(payload.tools, claudeToolDefinitions);
    if (tools) payload.tools = tools;
  }
  let messages = payload.messages;
  const first = messages?.[0];
  // Claude Code sends a replayed first prompt that looks like a slash command
  // ("/tmp/x.jpg ...") as a plain string.
  if (first?.role === "user" && typeof first.content === "string") {
    first.content = [{ type: "text", text: first.content }];
  }
  if (first?.role !== "user" || !Array.isArray(first.content)) {
    throw new Error("Claude Code request is missing its initial user message");
  }
  // Capture derived initial system messages before mutation so callers don't re-parse the body.
  if (!initialSystemMessages && options?.derivedInitialSystem) {
    options.derivedInitialSystem.value = deriveInitialSystemMessages(messages);
  }
  // Replayed history without a snapshot: it came from another provider, or compaction kept
  // no turn that holds one. This turn stores the snapshot derived here, so use it already;
  // otherwise the next request would place these messages differently and miss the cache.
  if (messages?.some((message) => message.role === "assistant")) {
    initialSystemMessages ??= options?.derivedInitialSystem?.value ?? deriveInitialSystemMessages(messages);
  }
  // Snapshot raw user positions before mutation for optional frozen-prefix caching.
  const rawUserIndices =
    options?.prefixCache && initialSystemMessages?.length && messages
      ? messages.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i >= 0)
      : undefined;

  if (messages) {
    restoreCanonicalUserContent(messages, frames);
    restoreToolCalls(messages, frames);
  }
  if (messages && !keepThinking) withoutReplayedThinking(messages);
  const turns = messages?.filter((message) => message.role === "assistant").length;
  const dateHistory = turns === dates.history.length ? dates.history : [];
  let initialText = "";

  if (initialSystemMessages?.length && messages) {
    let systemEnd = 1;
    while (messages[systemEnd]?.role === "system") systemEnd += 1;
    messages.splice(1, systemEnd - 1, ...(structuredClone(initialSystemMessages) as NativeRequestMessage[]));

    initialText = initialSystemMessages
      .map((message) => contentText((message as NativeRequestMessage).content, ""))
      .join("\n");
    const initialEnd = 1 + initialSystemMessages.length;
    // After the date changes, Claude Code states the new one at the end of every request a
    // fresh process makes, alone or behind another reminder. State it once instead and
    // keep it there: a reminder that moves would cost the prompt cache of the last exchange
    // and the thinking signed behind it, on every turn.
    const newest = takeDateReminders(messages, initialEnd);
    const stated = dateHistory.findLast((reminder) => reminder !== undefined);
    if (newest && (stated ? newest !== stated : !initialText.includes(newest))) dates.added = newest;

    while (messages.at(-1)?.role === "system") {
      const trailingText = contentText(messages.at(-1)?.content, "");
      if (!trailingText || !initialText.includes(trailingText)) break;
      messages.pop();
    }

    // A warm Claude Code process keeps its own copy of a reminder (such as the date)
    // that it once appended at the tail, so later requests carry it mid-history at a
    // position a fresh process would not. Drop copies already in the initial snapshot
    // so warm and fresh processes send the same prefix.
    messages = messages.filter((message, index) => {
      if (index < initialEnd || message.role !== "system") return true;
      if ((message as Record<string, unknown>).output_config) return true;
      const text = contentText(message.content, "");
      return !text || !initialText.includes(text);
    });
    messages = placeReminders(messages, initialEnd, reminders);
  }

  if (nativeSystemInjections) messages = injectNativeSystemMessages(messages!, nativeSystemInjections);
  messages = insertDateReminders(messages!, dateHistory);
  if (dates.added) messages.push(dateMessage(dates.added));
  payload.messages = messages;
  const split = splitSystemPrompt(payload, sessionPrompt, marker);
  if (!split && nativeSystemInjections) normalizeLeadingSystemCache(payload.system, marker);
  // Without a snapshot or injections Claude Code's own markers stay where they are,
  // unless they would exceed the limit.
  const placed = !!initialSystemMessages?.length || !!nativeSystemInjections;
  const remaining = () => MAX_CACHE_BREAKPOINTS - countCacheBreakpoints(payload.tools) - countCacheBreakpoints(payload.system);
  const bp = placed ? replayBreakpoints(messages!) : undefined;
  const wanted = placed ? (bp!.anchorIndex === undefined ? 1 : 2) : countMessageBreakpoints(messages!);
  if (split && wanted > remaining()) {
    // The session's own part gives way: an anchor in the messages covers it, and the session's
    // first request has usually written it already, for others in the same folder.
    clearCacheBreakpoint(split);
  }
  if (placed || wanted > remaining()) setReplayCacheBreakpoints(messages!, remaining(), marker);
  if (effortPlan) payload.messages = insertEffortMessages(payload.messages!, effortPlan);
  normalizeCacheMarkers(payload, marker);

  // Populate frozen-prefix cache on replayed turns so subsequent warm turns skip parsing/rewriting history.
  if (options?.prefixCache && initialSystemMessages?.length && rawUserIndices && rawUserIndices.length >= 3 && bp?.replayed) {
    const rawSplitIndex = rawUserIndices.at(-2)!;
    const outUserIndices = payload.messages!.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i >= 0);
    const outSplitIndex = outUserIndices.at(-2);
    if (rawSplitIndex >= 2 && outSplitIndex !== undefined && outSplitIndex >= 2) {
      const openBracket = locateTopLevelArrayOpen(body, "messages");
      const commaAt = openBracket >= 0 ? findArraySplitComma(body, openBracket, rawSplitIndex) : -1;
      if (commaAt > openBracket + 1) {
        const prefixUserCount = rawUserIndices.length - 2;
        const prefixAssistantCount = payload.messages!.slice(0, outSplitIndex).filter((m) => m.role === "assistant").length;
        // Find the matching index in `frames` immediately before the `prefixUserCount`-th user frame.
        let seenUsers = 0;
        let prefixFrameCount = 0;
        for (let i = 0; i < frames.length; i++) {
          if (frames[i]!.type === "user") {
            if (seenUsers === prefixUserCount) {
              prefixFrameCount = i;
              break;
            }
            seenUsers++;
          }
        }
        const totalAssistants = payload.messages!.filter((m) => m.role === "assistant").length;
        const fullReminderHistory = totalAssistants === reminders.history.length ? reminders.history : [];
        const fullEffortHistory = effortPlan && totalAssistants === effortPlan.history.length ? effortPlan.history : undefined;
        const prefixInjectionCount =
          nativeSystemInjections?.filter((i) => i.beforeAssistant !== null && i.beforeAssistant < prefixAssistantCount).length ?? 0;
        const rewrittenPrefixJson = JSON.stringify(payload.messages!.slice(0, outSplitIndex));
        options.prefixCache.current = {
          cacheKey: prefixCacheKey(
            keepThinking,
            marker,
            initialSystemMessages,
            dateHistory.slice(0, prefixAssistantCount),
            fullReminderHistory.slice(0, prefixAssistantCount),
            fullEffortHistory?.slice(0, prefixAssistantCount),
            prefixInjectionCount,
            prefixAssistantCount,
            prefixUserCount,
            prefixFrameCount,
            nativeSystemInjections,
          ),
          rawPrefix: Buffer.from(body.subarray(openBracket + 1, commaAt)),
          rewrittenPrefix: Buffer.from(rewrittenPrefixJson.slice(1, -1)),
          prefixUserCount,
          prefixAssistantCount,
          prefixFrameCount,
          initialText,
          tailMessages: payload.messages!.length - outSplitIndex,
        };
      }
    }
  }

  return Buffer.from(JSON.stringify(payload));
}

const CLAUDE_PROCESS_MAX_IDLE_MS = 10 * 60 * 1_000;
const MAX_CACHED_CLAUDE_PROCESSES = 2;
const MAX_CACHED_SUBAGENT_PROCESSES = 16;

interface ClaudeLaunchPlan {
  env: Record<string, string>;
  fingerprint: string;
  timeoutMs: number;
}

/** A key in another order counts as a change: at worst that costs one fresh process. */
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** The model label is left out: it only matters for replay, and a warm process holds its own turns. */
function historyOf(frames: NativeFrame[]): unknown[] {
  return frames.map(({ type, message }) => [type, message.content]);
}

/**
 * Whether new images need a process that has seen all earlier ones. Claude Code sends images in
 * tool results as they are, but refuses one over 5 MB and removes the oldest when a request has
 * too many (about 80 MB with 2.1.357). A process that answered a call itself never saw its images.
 */
function imagesNearLimits(frames: NativeFrame[]): boolean {
  const sizes = (frame: NativeFrame) =>
    messageBlocks(frame.message, true).flatMap(({ source }) => (isRecord(source) ? [String(source.data).length] : []));
  const added = sizes(frames.at(-1)!);
  if (!added.length) return false;
  const all = frames.flatMap(sizes);
  return all.length > 100 || all.reduce((sum, size) => sum + size, 0) > 20e6 || Math.max(...added) > 5e6;
}

/**
 * Which system prompt Claude gets: `pi` replaces Claude Code's with Pi's (the default);
 * `claude` keeps Claude Code's own and adds Pi's after it (the default with
 * `PI_CLAUDE_CODE_TOOLS=full` or `core`).
 */
export const SYSTEM_PROMPT_ENV = "PI_CLAUDE_CODE_SYSTEM_PROMPT";

/** Whether Pi's prompt replaces Claude Code's instead of following it. */
export function replacesSystemPrompt(env: Record<string, string | undefined>): boolean {
  const explicit = envValue(env, SYSTEM_PROMPT_ENV)?.trim().toLowerCase();
  if (explicit) return explicit === "pi";
  const mode = claudeCodeToolsMode(env);
  return mode === "lean" || mode === "off";
}

const PI_RUNS_TOOLS = "Pi runs this tool; Claude Code must not.";

/**
 * Settings for a conversation worker. When Claude Code's own tools are declared,
 * two independent layers stop Claude Code from running them, because Pi must
 * run every tool call (approvals, its own sandboxing and history):
 *
 * - scoped permission deny rules (for tools that support scoped rules without
 *   being dropped from Claude Code's declared tool list), which Claude Code
 *   evaluates without starting a process and which fail closed;
 * - a universal PreToolUse hook that denies every call for all declared tools.
 *
 * `dontAsk` alone is not enough: it still runs read-only tools such as Read and
 * read-only Bash commands.
 */
export function workerSettings(
  extraBody: Record<string, unknown>,
  claudeTools: string[],
  options: { fastMode?: boolean } = {},
): Record<string, unknown> {
  const settings: Record<string, unknown> = {
    env: { CLAUDE_CODE_EXTRA_BODY: JSON.stringify(extraBody) },
    ...(options.fastMode ? { fastMode: true } : {}),
  };
  if (!claudeTools.length) return settings;
  const deny = denyRulesForTools(claudeTools);
  if (deny.length) settings.permissions = { deny };
  const denial = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: PI_RUNS_TOOLS,
    },
  });
  settings.hooks = {
    PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `printf '%s' '${denial}'` }] }],
  };
  return settings;
}

function launchPlan(input: RunClaudeInput): ClaudeLaunchPlan {
  const timeoutMs = input.timeoutMs ?? 180_000;
  const ownTools = !!input.extraBody.tools;
  const env = processEnvironment(input.env, input.extraBody);
  const claudeTools = input.claudeTools ?? [];
  // For `ownTools` sessions, `extraBody` changes (such as `tool_search` activating
  // deferred tools or changing `max_tokens`) are overlaid per-turn in TurnRelay so the
  // warm process stays alive instead of cold-restarting. Keep `CLAUDE_CODE_MAX_OUTPUT_TOKENS`
  // out of the fingerprint on `ownTools` workers since `max_tokens` is overlaid on continuations.
  const fingerprintEnv = ownTools ? { ...env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: undefined } : env;
  return {
    env,
    timeoutMs,
    fingerprint: digest({
      command: configuredCommand(env),
      cwd: resolve(input.cwd ?? process.cwd()),
      // Only a process started today tells Claude the new date.
      date: new Date().toDateString(),
      env: fingerprintEnv,
      ownTools,
      ...(ownTools
        ? { hasClaudeTools: claudeTools.length > 0, hasSkill: claudeTools.includes("Skill") }
        : { extraBody: input.extraBody, manifest: input.manifest, claudeTools }),
      fastMode: input.fastMode === true,
      model: input.model,
      systemPrompt: input.systemPrompt,
      upstreamUrl: input.upstreamUrl ?? "https://api.anthropic.com",
    }),
  };
}

const processFolders = new Set<string>();

/** Pi exits without waiting for processes to close, so what is left then goes here. */
function removeProcessFolders(): void {
  for (const root of processFolders) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Nothing more can be done while exiting.
    }
  }
}

function createProcessFolder(): string {
  // Synchronous, so an exit can't come between creating the folder and noting it.
  const root = mkdtempSync(join(tmpdir(), "pi-claude-code-"));
  if (processFolders.size === 0) process.on("exit", removeProcessFolders);
  processFolders.add(root);
  return root;
}

async function removeProcessFolder(root: string): Promise<void> {
  try {
    await rm(root, { recursive: true, force: true });
  } catch {
    return; // Such as a file still open on Windows. It is tried again when Pi exits.
  }
  processFolders.delete(root);
  if (processFolders.size === 0) process.off("exit", removeProcessFolders);
}

/** Counts as activity for the stream timeout: Claude Code prints nothing while a response streams. */
const RELAYED_STREAM_EVENT: NativeOutputEvent = { type: "relayed_stream_event" };

/** Declares Pi's tools to Claude Code without being able to run them. */
async function inertMcpServer(root: string, manifest: ToolManifestEntry[]) {
  const toolsPath = join(root, "tools.json");
  await writeFile(toolsPath, JSON.stringify(manifest), "utf8");
  const script = fileURLToPath(new URL("./inert-mcp.mjs", import.meta.url));
  // Standalone Pi is a Bun-compiled binary, so process.execPath is `pi` itself rather than
  // a JS runtime. BUN_BE_BUN makes it run the script as Bun; Node ignores it.
  return { pi: { command: process.execPath, args: [script, toolsPath], env: { BUN_BE_BUN: "1" } } };
}

class ClaudeProcess {
  busy = false;
  lastUsed = Date.now();

  /** What the process holds. Pi's memory has these texts anyway, and comparing them is cheaper than hashing them. */
  private history?: unknown[];
  /** Byte-immutable prefix cache for warm-turn O(1) relay rewrites. */
  private readonly prefixCache: { current?: RewritePrefixCache } = {};
  private expiryTimer?: NodeJS.Timeout;
  private closed = false;
  private stderr = "";

  private constructor(
    readonly fingerprint: string,
    private readonly root: string,
    private readonly child: ChildProcess,
    private readonly relay: TurnRelay,
    private readonly queue: AsyncQueue<NativeOutputEvent>,
    private readonly readTask: Promise<void>,
    private readonly exitOutcome: Promise<{ code?: number; error?: Error }>,
    private readonly defaultTimeoutMs: number,
  ) {
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => (this.stderr = (this.stderr + chunk).slice(-65_536)));
  }

  static async create(input: RunClaudeInput, plan: ClaudeLaunchPlan): Promise<ClaudeProcess> {
    input.signal?.throwIfAborted();
    const command = await readyClaudeCommand({ ...process.env, ...input.env }, input.signal);

    const root = createProcessFolder();
    const settingsPath = join(root, "settings.json");
    const systemPath = join(root, "system.md");
    // The request usually brings its own tool list, which replaces Claude Code's. Only
    // without one does Claude Code have to learn Pi's tools, from a server of its own,
    // which is a second process to start for every worker.
    const ownTools = !!input.extraBody.tools;
    // A Claude Code without any tool tells the model that it has none, so with only Pi's
    // tools it gets one, which is denied and leaves the request like all of its own.
    const claudeTools = input.claudeTools?.length ? input.claudeTools : ownTools && input.manifest.length ? ["Read"] : [];
    const denyTools = ownTools && claudeTools.length ? [...CLAUDE_CODE_TOOL_NAMES] : claudeTools;
    let child: ChildProcess | undefined;
    let relay: TurnRelay | undefined;

    try {
      await Promise.all([
        writeFile(
          settingsPath,
          JSON.stringify(
            workerSettings(input.extraBody, denyTools, {
              fastMode: input.fastMode,
            }),
          ),
          "utf8",
        ),
        writeFile(systemPath, input.systemPrompt, "utf8"),
      ]);

      relay = new TurnRelay(input.upstreamUrl ?? "https://api.anthropic.com", plan.timeoutMs);
      const env = { ...plan.env, ANTHROPIC_BASE_URL: await relay.start() };
      // Nothing may go upstream before a turn begins.
      relay.finishTurn();
      const mcp = { mcpServers: ownTools ? {} : await inertMcpServer(root, input.manifest) };
      const args = [
        "-p",
        "--model",
        input.model,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--tools",
        claudeTools.join(","),
        replacesSystemPrompt(env) ? "--system-prompt-file" : "--append-system-prompt-file",
        systemPath,
        "--settings",
        settingsPath,
        "--setting-sources",
        "",
        "--strict-mcp-config",
        ...(claudeTools.includes("Skill") ? [] : ["--disable-slash-commands"]),
        "--max-turns",
        "1",
        "--permission-mode",
        "dontAsk",
        "--no-session-persistence",
        "--mcp-config",
        JSON.stringify(mcp),
      ];

      child = spawnCommand(command, args, {
        // Claude Code tells the model its process cwd. Keep transport files
        // private while exposing Pi's real working directory to the model.
        cwd: input.cwd ?? process.cwd(),
        env,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      // The write that failed reports it; without a listener it would also end Pi.
      child.stdin?.on("error", () => undefined);
      const queue = new AsyncQueue<NativeOutputEvent>();
      const reader = createInterface({ input: child.stdout!, crlfDelay: Infinity });
      const readTask = (async () => {
        try {
          for await (const line of reader) {
            if (!line.trim()) continue;
            try {
              queue.push(JSON.parse(line) as NativeOutputEvent);
            } catch (error) {
              throw new Error(`Invalid Claude Code stream-json output: ${line.slice(0, 300)}`, { cause: error });
            }
          }
          queue.end();
        } catch (error) {
          queue.end(error instanceof Error ? error : new Error(String(error)));
        }
      })();
      const exitOutcome = childExit(child).then(
        (code) => ({ code }),
        (error: unknown) => ({ error: error instanceof Error ? error : new Error(String(error)) }),
      );
      return new ClaudeProcess(plan.fingerprint, root, child, relay, queue, readTask, exitOutcome, plan.timeoutMs);
    } catch (error) {
      relay?.abort();
      if (child && child.exitCode === null) killProcessTree(child);
      await relay?.close();
      await removeProcessFolder(root);
      throw error;
    }
  }

  isAlive(): boolean {
    return !this.closed && this.child.exitCode === null && !!this.child.stdin?.writable;
  }

  /** By the clock: the timer stands still while the computer sleeps. */
  isExpired(): boolean {
    return Date.now() - this.lastUsed >= CLAUDE_PROCESS_MAX_IDLE_MS;
  }

  canContinue(input: RunClaudeInput): boolean {
    const next = input.frames.at(-1);
    if (!this.history || !next || imagesNearLimits(input.frames)) return false;
    return isDeepStrictEqual(historyOf(input.frames.slice(0, -1)), this.history);
  }

  /**
   * Send history frames. Each replayed user frame waits for its zero-turn result before
   * the next is written. Writing them all at once is faster but changes the request: with
   * Claude Code 2.1.352, 40 replayed exchanges arrived upstream as 45 messages instead of
   * 83. The wait costs about 1-2 ms per frame.
   */
  private async replay(frames: NativeFrame[], signal?: AbortSignal, timeoutMs = this.defaultTimeoutMs): Promise<void> {
    for (const frame of frames) {
      await writeFrame(this.child, frame);
      if (frame.shouldQuery !== false) continue;
      for (;;) {
        const event = await this.queue.next(signal, timeoutMs);
        if (!event) throw await this.exitError("Claude Code exited before acknowledging history replay");
        if (event.type !== "result") continue;
        if (event.num_turns !== 0 || event.is_error) throw new Error("Claude Code rejected zero-turn history replay");
        break;
      }
    }
  }

  clearExpiryTimer(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
  }

  /** Mark the worker idle and schedule its close. */
  armExpiryTimer(expire: () => void): void {
    this.clearExpiryTimer();
    this.lastUsed = Date.now();
    this.expiryTimer = setTimeout(expire, CLAUDE_PROCESS_MAX_IDLE_MS);
    this.expiryTimer.unref?.();
  }

  /**
   * Remember the history this process now holds. After a tool call that includes the
   * error Claude Code answered it with. The next turn brings Pi's result under the same id:
   * Claude Code keeps its own answer, and the relay puts Pi's in its place, as it does for
   * every user message (`restoreCanonicalUserContent`).
   *
   * False when it can't take the next turn: a refused request of its own leaves an error in
   * its history, and a call that didn't end the usual way may not be recorded as one.
   */
  commit(input: RunClaudeInput, { message, result, relay }: RunClaudeOutput): boolean {
    const calledTools = message.content.some((block) => block.type === "tool_use");
    const usual = !calledTools || (message.stop_reason === "tool_use" && result.subtype === "error_max_turns");
    if (relay.blockedRequests > 0 || !usual) return false;
    this.history = historyOf([
      ...input.frames,
      { type: "assistant", message: { role: "assistant", content: message.content.filter((block) => !isBlankText(block)) } },
    ]);
    return true;
  }

  /** True once the current turn's request left for the upstream API. */
  get sentRequest(): boolean {
    return this.relay.sent;
  }

  async run(input: RunClaudeInput, continuation: boolean): Promise<RunClaudeOutput> {
    if (!this.isAlive()) throw new Error("Claude Code process is no longer available");
    input.signal?.throwIfAborted();

    const turnTimeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;
    const ownTools = !!input.extraBody.tools;
    const dates: DateReminders = { history: input.dateReminders ?? [] };
    const reminders: Reminders = { history: input.reminders ?? [] };
    const derivedInitialSystem: { value?: unknown[] } = {};
    this.relay.beginTurn(
      (event) => {
        if ((event.type as string) !== "ping") this.queue.push(RELAYED_STREAM_EVENT);
        input.onEvent?.(event);
      },
      (body) =>
        rewriteInitialRequest(
          body,
          input.frames,
          input.initialSystemMessages,
          input.nativeSystemInjections,
          input.effortPlan,
          input.claudeToolDefinitions,
          input.keepThinking,
          requestRetention(input.cacheRetention, input.env),
          input.sessionPrompt,
          dates,
          reminders,
          {
            ...(ownTools && continuation ? { relayExtraBody: input.extraBody } : {}),
            prefixCache: this.prefixCache,
            derivedInitialSystem,
          },
        ),
      input.betas,
      turnTimeoutMs,
      false,
    );

    const abort = () => {
      this.relay.abort();
      this.closeNow();
    };
    input.signal?.addEventListener("abort", abort, { once: true });
    let result: NativeResult;
    let nativeError: string | undefined;
    let turnUuid: string | undefined;
    let rateLimit: RateLimitInfo | undefined;

    try {
      if (!continuation) await this.replay(input.frames.slice(0, -1), input.signal, turnTimeoutMs);
      input.signal?.throwIfAborted();
      turnUuid = await writeFrame(this.child, input.frames.at(-1)!);

      for (;;) {
        const event = await this.queue.next(input.signal, turnTimeoutMs);
        if (!event) throw await this.exitError("Claude Code exited before completing its response");
        if (event.type === "assistant") {
          nativeError = nativeErrorText(event) ?? nativeError;
        } else if (event.type === "result") {
          // A late result from an earlier turn may still sit in the queue.
          if (turnUuid && resultIsForAnotherMessage(event, turnUuid)) continue;
          result = event;
          break;
        } else if (event.type === "rate_limit_event") {
          if (event.rate_limit_info && typeof event.rate_limit_info === "object") {
            rateLimit = event.rate_limit_info;
            rememberBilling({ usageCredits: rateLimit.isUsingOverage === true });
          }
        }
      }
      await this.relay.settled();
      input.signal?.throwIfAborted();

      if (!this.relay.used) {
        // Claude Code answered by itself, for example because the prompt is too long.
        if (nativeError) throw new Error(`Claude Code API error: ${nativeError}`);
        throw new Error(
          `Incomplete Claude Code response: it made no request${this.stderr ? ` (${this.stderr.trim().slice(-500)})` : ""}`,
        );
      }
      if (this.relay.status !== 200 || !this.relay.capture.complete || !this.relay.capture.message) {
        let detail = `status ${this.relay.status ?? "unknown"}, capture ${this.relay.capture.complete ? "complete" : "incomplete"}`;
        if (this.relay.failure) detail += `, relay failure ${this.relay.failure}`;
        if (this.relay.denied) detail += `, native retries denied ${this.relay.denied}`;
        const upstreamError = this.relay.errorText();
        if (upstreamError) detail += `, upstream said: ${upstreamError.slice(0, 500)}`;
        // Claude Code's native retries are off, so Pi's retry classifier is the
        // only retry left. Word transient failures so it recognizes them.
        if (this.relay.status === 200 && !this.relay.capture.complete && !upstreamError) {
          // A dropped stream with no upstream error is a transport failure.
          throw new Error(`Claude Code upstream stream ended before message_stop (${detail})`);
        }
        if (this.relay.status === undefined && this.relay.upstreamFailed) {
          // The connection to Anthropic failed before any response status.
          throw new Error(`Claude Code upstream connection lost before a response (${detail})`);
        }
        if (
          (this.relay.status !== undefined && this.relay.status >= 500) ||
          SERVER_STREAM_ERROR_TYPES.has(this.relay.capture.errorType ?? "")
        ) {
          // 5xx such as 529 (overloaded) are transient regardless of the body, and so
          // is the same failure reported as an error event in a 200 stream.
          throw new Error(`Claude Code upstream server error (${detail})`);
        }
        const { status, requestId, responseHeaders } = this.relay;
        const limit = status === 429 ? rejectingPlanLimit(responseHeaders, upstreamError) : undefined;
        if (status && limit && !resetsWithinRetries(limit)) {
          throw new PlanLimitError(limit, { status, requestId, error: upstreamError.slice(0, 500) });
        }
        const reset = limit ? ` ${resetSentence(limit)}` : "";
        throw new Error(`Incomplete Claude Code upstream response (${detail})${reset}`);
      }
      const message = this.relay.capture.message;

      const nativeFailureHandled = this.relay.denied > 0 || message.stop_reason === "refusal";
      if (nativeError && !nativeFailureHandled) throw new Error(`Claude Code API error: ${nativeError}`);
      const hasTools = message.content.some((block) => block.type === "tool_use");
      const maxTurnsBoundary = hasTools && result.subtype === "error_max_turns";
      if (!maxTurnsBoundary && !nativeFailureHandled && (result.is_error || result.subtype !== "success")) {
        throw new Error(`Claude Code request failed: ${result.subtype ?? "unknown result"}`);
      }

      const usage = message.usage ?? result.usage;
      if (!usage || typeof usage.input_tokens !== "number" || typeof usage.output_tokens !== "number") {
        throw new Error("Claude Code response did not include complete token usage");
      }

      // The response is already charged at this point, but stopping here keeps
      // Pi's agent loop from issuing more requests against usage credits.
      if (rateLimit?.isUsingOverage === true && !usageCreditsAllowed({ ...process.env, ...input.env })) {
        throw usageCreditsChargeError(rateLimit);
      }

      return {
        message,
        result,
        usage,
        exitCode: this.child.exitCode ?? 0,
        relay: {
          upstreamRequests: 1,
          blockedRequests: this.relay.denied,
          requestId: this.relay.requestId,
        },
        initialSystemMessages:
          input.initialSystemMessages ??
          derivedInitialSystem.value ??
          deriveInitialSystemMessages(requestMessages(this.relay.originalRequestBody)),
        dateReminder: dates.added,
        reminders: reminders.added,
        rateLimit,
      };
    } finally {
      input.signal?.removeEventListener("abort", abort);
      this.relay.finishTurn();
    }
  }

  async close(): Promise<void> {
    this.closeNow();
    await Promise.allSettled([this.readTask, this.exitOutcome, this.relay.close()]);
    await removeProcessFolder(this.root);
  }

  private closeNow(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearExpiryTimer();
    this.relay.abort();
    if (this.child.exitCode === null) killProcessTree(this.child);
  }

  private async exitError(fallback: string): Promise<Error> {
    const outcome = await this.exitOutcome;
    if (outcome.error) return outcome.error;
    const detail = this.stderr.trim().slice(-500);
    return new Error(`${fallback} (exit ${outcome.code ?? "unknown"}${detail ? `: ${detail}` : ""})`);
  }
}

interface AcquiredProcess {
  worker: ClaudeProcess;
  retained: boolean;
  continuation: boolean;
  sessionId?: string;
  subagent?: boolean;
}

const processCache = new Map<string, ClaudeProcess>();
const subagentProcessCache = new Map<string, ClaudeProcess>();
let managerTail: Promise<void> = Promise.resolve();

function poolFor(subagent?: boolean): { cache: Map<string, ClaudeProcess>; limit: number } {
  return subagent
    ? { cache: subagentProcessCache, limit: MAX_CACHED_SUBAGENT_PROCESSES }
    : { cache: processCache, limit: MAX_CACHED_CLAUDE_PROCESSES };
}

async function withManagerLock<T>(operation: () => Promise<T> | T): Promise<T> {
  const previous = managerTail;
  let release!: () => void;
  managerTail = new Promise<void>((resolve) => (release = resolve));
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

const closing = new Set<Promise<void>>();

/** Kill a process now and clean up after it in the background, so no turn waits for it. */
function closeInBackground(worker: ClaudeProcess): void {
  const closed = worker.close().catch(() => undefined);
  closing.add(closed);
  void closed.finally(() => closing.delete(closed));
}

function armExpiry(sessionId: string, worker: ClaudeProcess, subagent?: boolean): void {
  worker.armExpiryTimer(() => {
    void expireProcess(sessionId, worker, subagent);
  });
}

async function expireProcess(sessionId: string, worker: ClaudeProcess, subagent?: boolean): Promise<void> {
  const { cache } = poolFor(subagent);
  const expired = await withManagerLock(() => {
    if (cache.get(sessionId) !== worker || worker.busy) return false;
    cache.delete(sessionId);
    return true;
  });
  if (expired) await worker.close();
}

/** Drop a worker from the warm cache (if it is still there) and close it. */
async function discardProcess(acquired: AcquiredProcess): Promise<void> {
  const { sessionId, worker, subagent } = acquired;
  const { cache } = poolFor(subagent);
  if (sessionId && cache.get(sessionId) === worker) {
    await withManagerLock(() => {
      if (cache.get(sessionId) === worker) cache.delete(sessionId);
    });
  }
  await worker.close();
}

async function acquireProcess(input: RunClaudeInput, plan: ClaudeLaunchPlan): Promise<AcquiredProcess> {
  return withManagerLock(async () => {
    const sessionId = input.sessionId;
    const subagent = input.subagent === true;
    const { cache, limit } = poolFor(subagent);
    const cached = sessionId ? cache.get(sessionId) : undefined;
    if (cached && !cached.busy) {
      cached.clearExpiryTimer();
      if (
        cached.isAlive() &&
        !cached.isExpired() &&
        cached.fingerprint === plan.fingerprint &&
        cached.canContinue(input)
      ) {
        cached.busy = true;
        return { worker: cached, retained: true, continuation: true, sessionId, subagent };
      }
      cache.delete(sessionId!);
      closeInBackground(cached);
    }

    // A concurrent request must not mutate the cached conversation. It gets a
    // one-shot process, as does a request without Pi's stable session ID.
    const retain = !!sessionId && !cached?.busy;
    if (retain) {
      while (cache.size >= limit) {
        const victim = [...cache.entries()]
          .filter(([, worker]) => !worker.busy)
          .sort((left, right) => left[1].lastUsed - right[1].lastUsed)[0];
        if (!victim) break;
        cache.delete(victim[0]);
        closeInBackground(victim[1]);
      }
    }

    const worker = await ClaudeProcess.create(input, plan);
    worker.busy = true;
    const retained = retain && cache.size < limit;
    if (retained) cache.set(sessionId!, worker);
    return { worker, retained, continuation: false, sessionId, subagent };
  });
}

/** Close warm Claude processes for one Pi session, or all sessions. */
export async function closeClaudeProcesses(sessionId?: string): Promise<void> {
  const workers = await withManagerLock(() => {
    if (sessionId) {
      const matched: ClaudeProcess[] = [];
      for (const cache of [processCache, subagentProcessCache]) {
        const worker = cache.get(sessionId);
        if (worker) {
          cache.delete(sessionId);
          matched.push(worker);
        }
      }
      return matched;
    }
    const all = [...processCache.values(), ...subagentProcessCache.values()];
    processCache.clear();
    subagentProcessCache.clear();
    return all;
  });
  await Promise.allSettled([...workers.map((worker) => worker.close()), ...closing]);
}

/** Test/debug visibility without exposing child processes themselves. */
export function cachedClaudeProcessCount(): number {
  return [...processCache.values(), ...subagentProcessCache.values()].filter((worker) => worker.isAlive()).length;
}

registerSessionResourceCleanup((sessionId) => {
  void closeClaudeProcesses(sessionId);
});

export async function runClaudeRequest(input: RunClaudeInput): Promise<RunClaudeOutput> {
  input.signal?.throwIfAborted();
  const plan = launchPlan(input);
  const acquired = await acquireProcess(input, plan);
  try {
    const output = await acquired.worker.run(input, acquired.continuation);
    const { sessionId, worker, subagent } = acquired;
    const { cache } = poolFor(subagent);
    if (acquired.retained && cache.get(sessionId!) === worker && worker.commit(input, output)) {
      worker.busy = false;
      armExpiry(sessionId!, worker, subagent);
    } else {
      await discardProcess(acquired);
    }
    return output;
  } catch (error) {
    await discardProcess(acquired);
    // A warm process can hold stale hidden state. If it failed before its request left,
    // nothing was shown or charged, so replay once on a fresh process.
    if (acquired.continuation && !acquired.worker.sentRequest && !input.signal?.aborted) {
      return runClaudeRequest(input);
    }
    throw error;
  }
}
