import { spawn } from "node:child_process";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { killProcessTree } from "./claude-cli.ts";
import { claudeConfigDir } from "./claude-md.ts";
import { claudeSettingsFiles, readClaudeSettings } from "./claude-settings.ts";
import { isRecord } from "./shared.ts";

/** Opt-in env var enabling Claude Code `.claude/settings*.json` PreToolUse / PostToolUse hooks in Pi. */
export const HOOKS_ENV = "PI_CLAUDE_CODE_HOOKS";

const DEFAULT_HOOK_TIMEOUT_MS = 60_000;
const MAX_HOOK_OUTPUT_BYTES = 128 * 1024;

export type HookEventName = "PreToolUse" | "PostToolUse";

export interface CommandHookSpec {
  type: "command";
  command: string;
  /** Optional timeout in seconds (Claude Code settings schema). */
  timeout?: number;
}

export interface HookMatcherGroup {
  matcher?: string;
  hooks: CommandHookSpec[];
}

export interface LoadedClaudeHooks {
  PreToolUse: HookMatcherGroup[];
  PostToolUse: HookMatcherGroup[];
}

export interface HookRunResult {
  blocked: boolean;
  reason?: string;
  updatedInput?: Record<string, unknown>;
  additionalContext: string[];
}

function parseMatcherGroups(raw: unknown): HookMatcherGroup[] {
  if (!Array.isArray(raw)) return [];
  const groups: HookMatcherGroup[] = [];
  for (const item of raw) {
    if (!isRecord(item) || !Array.isArray(item.hooks)) continue;
    const hooks: CommandHookSpec[] = [];
    for (const h of item.hooks) {
      if (!isRecord(h) || h.type !== "command" || typeof h.command !== "string" || !h.command.trim()) continue;
      hooks.push({
        type: "command",
        command: h.command,
        ...(typeof h.timeout === "number" && Number.isFinite(h.timeout) && h.timeout > 0 ? { timeout: h.timeout } : {}),
      });
    }
    if (hooks.length) {
      groups.push({
        ...(typeof item.matcher === "string" ? { matcher: item.matcher } : {}),
        hooks,
      });
    }
  }
  return groups;
}

/**
 * Load `PreToolUse` and `PostToolUse` command hooks from Claude Code's settings
 * files in precedence order: user `~/.claude/settings.json`, project
 * `.claude/settings.json`, and `.claude/settings.local.json`.
 */
export async function loadClaudeSettingsHooks(
  cwd: string,
  configDir: string = claudeConfigDir(),
): Promise<LoadedClaudeHooks> {
  const result: LoadedClaudeHooks = { PreToolUse: [], PostToolUse: [] };
  for (const { hooks } of claudeSettingsFiles(cwd, configDir).reverse().map(readClaudeSettings)) {
    if (!isRecord(hooks)) continue;
    result.PreToolUse.push(...parseMatcherGroups(hooks.PreToolUse));
    result.PostToolUse.push(...parseMatcherGroups(hooks.PostToolUse));
  }
  return result;
}

/** Match a Claude Code hook `matcher` against `toolName` (empty / `*` matches all; else exact or regex). */
export function matchesHookMatcher(matcher: string | undefined, toolName: string): boolean {
  const trimmed = matcher?.trim() ?? "";
  if (!trimmed || trimmed === "*") return true;
  if (trimmed === toolName) return true;
  try {
    return new RegExp(`^(?:${trimmed})$`, "u").test(toolName);
  } catch {
    return false;
  }
}

async function execCommandHook(
  hook: CommandHookSpec,
  stdinJson: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  signal?.throwIfAborted();
  const shellConfig = getShellConfig();
  const timeoutMs = hook.timeout ? Math.min(hook.timeout * 1000, 300_000) : DEFAULT_HOOK_TIMEOUT_MS;

  return new Promise((resolvePromise) => {
    const child = spawn(shellConfig.shell, [...shellConfig.args, hook.command], {
      cwd,
      env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise({ code, stdout, stderr });
    };

    const onAbort = () => {
      killProcessTree(child);
      finish(1);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(1);
    }, timeoutMs);
    timer.unref();

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < MAX_HOOK_OUTPUT_BYTES) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < MAX_HOOK_OUTPUT_BYTES) stderr += chunk;
    });
    child.once("error", () => finish(1));
    child.once("close", (code) => finish(code ?? 1));

    child.stdin?.on("error", () => undefined);
    child.stdin?.end(stdinJson, "utf8");
  });
}

/**
 * Run all matching `PreToolUse` or `PostToolUse` command hooks from Claude Code's
 * settings files, using Claude Code 2.1.352's JSON stdin/stdout protocol.
 */
export async function runClaudeToolHooks(input: {
  event: HookEventName;
  toolName: string;
  toolInput: Record<string, unknown>;
  toolUseId: string;
  toolResponse?: unknown;
  sessionId: string;
  cwd: string;
  model?: string;
  configDir?: string;
  signal?: AbortSignal;
}): Promise<HookRunResult> {
  const loaded = await loadClaudeSettingsHooks(input.cwd, input.configDir);
  const groups = loaded[input.event].filter((g) => matchesHookMatcher(g.matcher, input.toolName));
  if (!groups.length) return { blocked: false, additionalContext: [] };

  let currentInput = { ...input.toolInput };
  let updatedInput: Record<string, unknown> | undefined;
  const additionalContext: string[] = [];

  for (const group of groups) {
    for (const hook of group.hooks) {
      const payload: Record<string, unknown> = {
        session_id: input.sessionId,
        cwd: input.cwd,
        permission_mode: "default",
        ...(input.model ? { model: input.model } : {}),
        hook_event_name: input.event,
        tool_name: input.toolName,
        tool_input: currentInput,
        tool_use_id: input.toolUseId,
        ...(input.event === "PostToolUse" ? { tool_response: input.toolResponse } : {}),
      };
      const res = await execCommandHook(hook, JSON.stringify(payload), input.cwd, input.signal);

      // Exit code 2 blocks the call with stderr (or stdout) as the reason, as in Claude Code.
      if (res.code === 2) {
        return {
          blocked: true,
          reason: res.stderr.trim() || res.stdout.trim() || `Blocked by ${input.event} hook`,
          updatedInput,
          additionalContext,
        };
      }
      if (res.code !== 0) continue; // Non-zero != 2 is non-blocking in Claude Code.

      const trimmed = res.stdout.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;

      const specific = isRecord(parsed.hookSpecificOutput) ? parsed.hookSpecificOutput : undefined;
      if (typeof specific?.additionalContext === "string" && specific.additionalContext.trim()) {
        additionalContext.push(specific.additionalContext.trim());
      } else if (typeof parsed.additionalContext === "string" && parsed.additionalContext.trim()) {
        additionalContext.push(parsed.additionalContext.trim());
      }

      if (input.event === "PreToolUse" && isRecord(specific?.updatedInput)) {
        currentInput = { ...currentInput, ...specific.updatedInput };
        updatedInput = currentInput;
      }

      if (specific?.permissionDecision === "deny") {
        return {
          blocked: true,
          reason:
            (typeof specific.permissionDecisionReason === "string" && specific.permissionDecisionReason.trim()) ||
            (typeof parsed.reason === "string" && parsed.reason.trim()) ||
            "Blocked by PreToolUse hook",
          updatedInput,
          additionalContext,
        };
      }

      if (parsed.decision === "block") {
        return {
          blocked: true,
          reason: (typeof parsed.reason === "string" && parsed.reason.trim()) || `Blocked by ${input.event} hook`,
          updatedInput,
          additionalContext,
        };
      }
    }
  }

  return { blocked: false, updatedInput, additionalContext };
}
