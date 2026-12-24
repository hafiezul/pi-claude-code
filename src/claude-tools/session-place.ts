import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { activePrimaryCwd, emitWithNextPrompt, getBoundPi, getSessionState, sessionKey, type PlanModeState, type WorktreeSession } from "./state.ts";
import { isSubagent } from "./subagent-env.ts";

/**
 * Where a conversation works (its worktree) and whether it is planning. Both are kept in the
 * session, since the conversation goes on saying so when another Pi process resumes it.
 */

const WORKTREE_ENTRY_TYPE = "claude-code-worktree";
const PLAN_ENTRY_TYPE = "claude-code-plan-mode-state";
const WORKTREE_GONE_MESSAGE = "claude-code-worktree-gone";
const PLAN_STATUS = "claude-code-plan";

interface SavedWorktree {
  worktree: WorktreeSession | null;
  /** The session that entered it. A fork works there too, but doesn't own it. */
  session: string;
}

type Context = Partial<ExtensionContext>;

function save(ctx: Context, type: string, data: SavedWorktree | PlanModeState): void {
  try {
    getBoundPi(ctx)?.appendEntry(type, data);
  } catch {
    // Only resuming the session needs it.
  }
}

/** The data of the last `type` entry on this branch, unless a `voidedBy` message came after it. */
function lastSaved<T>(ctx: Context, type: string, voidedBy?: string): T | undefined {
  const branch = ctx.sessionManager?.getBranch?.() ?? [];
  const entry = branch.findLast(
    (entry) => (entry.type === "custom" && entry.customType === type) || (entry.type === "custom_message" && entry.customType === voidedBy),
  );
  return entry?.type === "custom" ? (entry.data as T | undefined) : undefined;
}

export function saveWorktree(ctx: Context): void {
  save(ctx, WORKTREE_ENTRY_TYPE, { worktree: getSessionState(ctx).worktree ?? null, session: sessionKey(ctx) });
}

/** Turn plan mode on or off, for this process and for one that resumes the session. */
export function setPlanMode(ctx: Context, plan: PlanModeState): void {
  getSessionState(ctx).planMode = plan;
  showPlanMode(ctx, plan.active);
  save(ctx, PLAN_ENTRY_TYPE, plan);
}

function showPlanMode(ctx: Context, on: boolean): void {
  ctx.ui?.setStatus?.(PLAN_STATUS, on ? "⏸ plan mode on" : undefined);
}

function restoreWorktree(ctx: Context): void {
  const state = getSessionState(ctx);
  const current = state.worktree;
  const saved = lastSaved<SavedWorktree>(ctx, WORKTREE_ENTRY_TYPE, WORKTREE_GONE_MESSAGE);
  const worktree = saved?.worktree;
  if (worktree?.path === current?.path) return;

  const start = [worktree?.originalCwd, current?.originalCwd].find((folder) => folder && existsSync(folder)) ?? ctx.cwd ?? process.cwd();
  // A worktree's folder holds a `.git` file; without it, git would act on the repository around it.
  const usable = worktree && existsSync(join(worktree.path, ".git"));
  state.worktree = usable ? { ...worktree, originalCwd: start, createdByTool: worktree.createdByTool && saved?.session === sessionKey(ctx) } : undefined;
  state.primaryCwd = usable ? worktree.path : start;
  state.shellCwd = state.primaryCwd;
  if (!worktree || usable) return;

  if (ctx.hasUI) ctx.ui?.notify(`The worktree ${worktree.path} no longer exists, so this session works in ${start} again.`, "warning");
  emitWithNextPrompt(
    WORKTREE_GONE_MESSAGE,
    `# Environment update\n - Primary working directory: ${activePrimaryCwd(ctx)} (was ${worktree.path}, which no longer exists)\n - The primary working directory is no longer a git worktree.`,
    ctx,
  );
}

function restorePlanMode(ctx: Context): void {
  const state = getSessionState(ctx);
  const wasOn = state.planMode?.active === true;
  const saved = lastSaved<PlanModeState>(ctx, PLAN_ENTRY_TYPE);
  state.planMode = saved && { ...saved };
  if (wasOn !== (saved?.active === true)) showPlanMode(ctx, !wasOn);
}

/**
 * Take both from the conversation as it now stands: at session start, before a command can run,
 * and after /tree. A forked subagent has its parent's entries, but was told its own folder.
 */
export function restoreSessionPlace(ctx: Context): void {
  if (isSubagent(ctx)) return;
  restoreWorktree(ctx);
  restorePlanMode(ctx);
}
