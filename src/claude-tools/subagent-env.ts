import { totalmem } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { envFlagEnabled } from "../env.ts";

/**
 * How a Pi subagent process knows its place. In Claude Code a subagent is part of the
 * session's own process; here it is a `pi --mode json -p` of its own, so what Claude Code
 * keeps in memory (nesting depth, foreground or background, its messages) goes through
 * the environment.
 */

/** Subagent layers above this process: unset or 0 in the main conversation. */
export const SUBAGENT_DEPTH_ENV = "PI_CLAUDE_CODE_SUBAGENT_DEPTH";
/** `1` in a background subagent, `0` in one its parent waits for. */
export const SUBAGENT_BACKGROUND_ENV = "PI_CLAUDE_CODE_SUBAGENT_BACKGROUND";
/** File the parent leaves SendMessage texts in, read at each tool round. */
export const SUBAGENT_INBOX_ENV = "PI_CLAUDE_CODE_SUBAGENT_INBOX";

/** `1` in a subagent of a session someone works in. */
export const ATTENDED_ENV = "PI_CLAUDE_CODE_ATTENDED";

const DEFAULT_MAX_SPAWN_DEPTH = 3;
const LOW_MEMORY_BYTES = 4 * 1024 ** 3;

type Env = Record<string, string | undefined>;

/** Claude Code accepts a positive whole number in plain digits and ignores anything else. */
function positiveInteger(value: string | undefined): number | undefined {
  const text = value?.trim() ?? "";
  if (!/^\d+$/u.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

export function subagentDepth(env: Env = process.env): number {
  return positiveInteger(env[SUBAGENT_DEPTH_ENV]) ?? 0;
}

export function isSubagent(env: Env = process.env): boolean {
  return subagentDepth(env) > 0;
}

/**
 * Run `start` once per session, when Claude Code mode is on: at its start, or when a Claude model
 * is picked later. T3 Code starts Pi with the default model and picks the thread's own right after.
 */
export function onceModeIsOn(
  pi: ExtensionAPI,
  modeOn: (ctx: ExtensionContext) => boolean,
  start: (ctx: ExtensionContext) => void,
  initialCtx?: ExtensionContext,
): void {
  let started = false;
  const check = (ctx: ExtensionContext) => {
    if (started || isSubagent() || !modeOn(ctx)) return;
    started = true;
    start(ctx);
  };
  pi.on("session_start", (_event, ctx) => {
    started = false;
    check(ctx);
  });
  pi.on("model_select", (_event, ctx) => check(ctx));
  if (initialCtx) check(initialCtx);
}

/** Whether this process is a subagent its parent waits for: its shells end with its answer. */
export function isForegroundSubagent(env: Env = process.env): boolean {
  return isSubagent(env) && env[SUBAGENT_BACKGROUND_ENV] !== "1";
}

/** Whether someone works in this session, or in the one that started this subagent. */
export function isAttended(mode: string | undefined, env: Env = process.env): boolean {
  return isSubagent(env) ? env[ATTENDED_ENV] === "1" : mode === "tui" || mode === "rpc";
}

/** Subagent layers allowed below the main conversation (Claude Code's own variable and default). */
export function maxSpawnDepth(env: Env = process.env): number {
  return positiveInteger(env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH) ?? DEFAULT_MAX_SPAWN_DEPTH;
}

/** Subagents one session may have running at once (Claude Code's own variable and defaults). */
export function maxConcurrentSubagents(env: Env = process.env): number {
  return positiveInteger(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS) ?? (totalmem() <= LOW_MEMORY_BYTES ? 32 : 64);
}

/** `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`: subagents and forked skills are waited for. */
export function backgroundTasksDisabled(env: Env = process.env): boolean {
  return envFlagEnabled(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS);
}
