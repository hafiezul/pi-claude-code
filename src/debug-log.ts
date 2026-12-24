import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { settingOn } from "./env.ts";

/**
 * The debug log /debug reads. Claude Code's /debug turns on a log of its own session; the
 * session to debug here is Pi's, and Claude Code's log would only hold the short-lived
 * process that expanded the command. So this extension keeps one for the Pi session, in
 * the same format: off until /debug or `PI_CLAUDE_CODE_DEBUG=1` turns it on.
 */

export const DEBUG_ENV = "PI_CLAUDE_CODE_DEBUG";
const MAX_DETAIL = 500;
const TAIL_LINES = 20;
const TAIL_BYTES = 64 * 1024;

type Level = "DEBUG" | "WARN" | "ERROR";

const enabled = new Set<string>();

function sessionId(ctx: Partial<ExtensionContext>): string | undefined {
  try {
    return ctx.sessionManager?.getSessionId?.() || undefined;
  } catch {
    return undefined;
  }
}

export function debugLogPath(id: string): string {
  return join(getAgentDir(), "claude-code-debug", `${id.replace(/[^\w-]/gu, "_")}.txt`);
}

/** Start logging a session. Returns its log file, and whether it was being logged already. */
export function enableDebugLog(ctx: Partial<ExtensionContext>): { path: string; wasOn: boolean } {
  const id = sessionId(ctx) ?? "session";
  const wasOn = enabled.has(id);
  enabled.add(id);
  if (!wasOn) debugLog(ctx, "DEBUG", "Debug logging on");
  return { path: debugLogPath(id), wasOn };
}

function clip(value: unknown): string {
  const text = (typeof value === "string" ? value : (JSON.stringify(value) ?? "")).replace(/\s+/gu, " ").trim();
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)}…` : text;
}

function isEnabled(ctx: Partial<ExtensionContext>): boolean {
  if (enabled.size === 0) return false;
  return enabled.has(sessionId(ctx) ?? "session");
}

export function debugLog(ctx: Partial<ExtensionContext>, level: Level, message: string): void {
  const id = sessionId(ctx) ?? "session";
  if (!enabled.has(id)) return;
  try {
    const path = debugLogPath(id);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${new Date().toISOString()} [${level}] ${message}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // A log that can't be written must not break the session.
  }
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.flatMap((block: { type?: string; text?: string }) => (block?.type === "text" && block.text ? [block.text] : [])).join(" ");
}

export function registerDebugLog(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (settingOn(DEBUG_ENV, false)) enableDebugLog(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    if (isEnabled(ctx) && ctx.model) debugLog(ctx, "DEBUG", `Model: ${ctx.model.provider}/${ctx.model.id}`);
  });
  pi.on("tool_call", (event, ctx) => {
    if (!isEnabled(ctx)) return undefined;
    debugLog(ctx, "DEBUG", `Tool call ${event.toolName} (${event.toolCallId}): ${clip(event.input)}`);
    return undefined;
  });
  pi.on("tool_result", (event, ctx) => {
    if (!isEnabled(ctx)) return undefined;
    const text = clip(contentText(event.content));
    if (event.isError) debugLog(ctx, "ERROR", `Tool ${event.toolName} (${event.toolCallId}) failed: ${text}`);
    else debugLog(ctx, "DEBUG", `Tool ${event.toolName} (${event.toolCallId}) returned ${text.length} characters`);
    return undefined;
  });
  pi.on("message_end", (event, ctx) => {
    if (!isEnabled(ctx)) return undefined;
    const { message } = event;
    if (message.role !== "assistant") return undefined;
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      debugLog(ctx, message.stopReason === "error" ? "ERROR" : "WARN", `Model turn ${message.stopReason}: ${clip(message.errorMessage ?? "")}`);
    } else {
      const { input, output, cacheRead, cacheWrite } = message.usage;
      debugLog(ctx, "DEBUG", `Model turn (${message.provider}/${message.model}) ${message.stopReason}: input ${input}, output ${output}, cache read ${cacheRead}, cache write ${cacheWrite}`);
    }
    for (const diagnostic of message.diagnostics ?? []) {
      if (diagnostic.type === "claude-code.rate-limit") debugLog(ctx, "DEBUG", `Rate limit: ${clip(diagnostic.details)}`);
      if (diagnostic.type === "claude-code.plan-limit") debugLog(ctx, "DEBUG", `Upstream response: ${clip(diagnostic.details)}`);
    }
    return undefined;
  });
  pi.on("session_compact", (_event, ctx) => {
    if (isEnabled(ctx)) debugLog(ctx, "DEBUG", "Conversation compacted");
  });
}

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)}MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
}

/** The log's size and last lines, laid out as Claude Code puts them in /debug. */
function logTail(path: string): string | undefined {
  try {
    const { size } = statSync(path);
    const lines = readFileSync(path).subarray(-TAIL_BYTES).toString("utf8").trimEnd().split("\n").slice(-TAIL_LINES);
    const escaped = lines.join("\n").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    return `Log size: ${formatSize(size)}\n\n### Last ${TAIL_LINES} lines\n\nAngle brackets in these lines are escaped as &lt; and &gt;.\n\n\`\`\`\n${escaped}\n\`\`\``;
  } catch {
    return undefined;
  }
}

/**
 * Claude Code's /debug prompt, pointed at this Pi session's log instead of the log of the
 * process that expanded it. Its instructions stay as they are.
 */
export function debugPromptForPi(prompt: string, log: { path: string; wasOn: boolean }, cwd: string): string {
  const named = /The debug log for the current session is at: `([^`]+)`/u.exec(prompt)?.[1];
  let text = named ? prompt.replaceAll(named, log.path) : `${prompt}\n\nThe debug log for this session is at: \`${log.path}\``;
  text = text.replaceAll("`claude --debug`", `\`${DEBUG_ENV}=1 pi\``);
  if (log.wasOn) {
    text = text.replace(/## Debug Logging Just Enabled\n[\s\S]*?(?=\n## )/u, "").replace(/\n{3,}/gu, "\n\n");
    const tail = logTail(log.path);
    if (tail) text = text.replace("No log file exists yet.", () => tail);
  }
  return `${text}

## This session

This session runs in Pi, which has Claude Code's tools and commands from the pi-claude-code extension. The log above holds this Pi session's model turns, tool calls and errors. Pi's own settings are in:
* user - ${join(getAgentDir(), "settings.json")}
* project - ${join(cwd, ".pi", "settings.json")}`;
}
