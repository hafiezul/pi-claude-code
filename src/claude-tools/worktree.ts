import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveToolPath } from "./core.ts";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import { activePrimaryCwd, emitSteerMessage, ENVIRONMENT_UPDATE_MESSAGE, getSessionState, type WorktreeSession } from "./state.ts";
import { copyWorktreeIncludes, worktreeBase } from "./worktree-base.ts";

const execFileAsync = promisify(execFile);

const enterWorktreeParameters = Type.Object(
  {
    name: Type.Optional(Type.String({ description: "Optional name for a new worktree." })),
    path: Type.Optional(Type.String({ description: "Path to an existing worktree to switch into instead of creating a new one." })),
  },
  { additionalProperties: false },
);

const exitWorktreeParameters = Type.Object(
  {
    action: Type.Union([Type.Literal("keep"), Type.Literal("remove")], {
      description: '"keep" leaves the worktree and branch on disk; "remove" deletes the worktree and its branch.',
    }),
    discard_changes: Type.Optional(
      Type.Boolean({ description: 'Required true when action is "remove" and the worktree has uncommitted files or unmerged commits.' }),
    ),
  },
  { additionalProperties: false },
);

async function git(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, signal });
  return stdout.trim();
}

function validateWorktreeName(name: string): void {
  const valid = name.length <= 64 && name.split("/").every((segment) => segment !== "." && segment !== ".." && /^[A-Za-z0-9._-]+$/u.test(segment));
  if (valid) return;
  const message =
    name.length > 64
      ? `Invalid worktree name "${name}": must be 64 characters or fewer`
      : `Invalid worktree name "${name}": each "/"-separated segment must be non-empty and contain only letters, digits, dots, underscores, and dashes`;
  throw new Error(`<tool_use_error>InputValidationError: ${JSON.stringify([{ code: "custom", message, path: ["name"] }], null, 2)}</tool_use_error>`);
}

const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;

/** What removing a worktree would lose: `2 uncommitted files`, `1 commit`. */
async function unsavedWork(wt: WorktreeSession, signal?: AbortSignal): Promise<{ files?: string; commits?: string }> {
  const status = await git(["status", "--porcelain"], wt.path, signal).catch(() => "");
  const files = status.split("\n").filter(Boolean).length;
  const own = wt.base ? await git(["rev-list", "--count", `${wt.base}..HEAD`], wt.path, signal).catch(() => "0") : "0";
  return { ...(files ? { files: counted(files, "uncommitted file") } : {}), ...(own === "0" ? {} : { commits: counted(Number(own), "commit") }) };
}

async function listWorktreePaths(cwd: string, signal?: AbortSignal): Promise<string[]> {
  const raw = await git(["worktree", "list", "--porcelain"], cwd, signal);
  const paths: string[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    if (line.startsWith("worktree ")) {
      const p = line.slice("worktree ".length).trim();
      paths.push(await realpath(p).catch(() => resolve(p)));
    }
  }
  return paths;
}

const IN_WORKTREE = "The session is now working in the worktree. Use ExitWorktree to leave mid-session, or exit the session to be prompted.";

export const claudeEnterWorktreeTool = defineTool({
  name: "EnterWorktree",
  label: "EnterWorktree",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.EnterWorktree,
  parameters: enterWorktreeParameters,
  defaultActive: false,
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const state = getSessionState(ctx);
    const currentCwd = activePrimaryCwd(ctx);
    const repoRoot = await git(["rev-parse", "--show-toplevel"], currentCwd, signal).catch(() => {
      throw new Error("Cannot create a worktree: not in a git repository.");
    });

    if (params.path) {
      const target = await realpath(resolveToolPath(currentCwd, params.path)).catch(() =>
        resolveToolPath(currentCwd, params.path!),
      );
      const known = await listWorktreePaths(repoRoot, signal);
      if (!known.includes(target)) {
        throw new Error(`<tool_use_error>Path "${params.path}" is not a registered git worktree.</tool_use_error>`);
      }
      const originalCwd = state.worktree?.originalCwd ?? currentCwd;
      const branch = await git(["branch", "--show-current"], target, signal).catch(() => "");
      state.worktree = { originalCwd, path: target, ...(branch ? { branch } : {}), createdByTool: false };
      state.primaryCwd = target;
      state.shellCwd = target;
      emitSteerMessage(
        ENVIRONMENT_UPDATE_MESSAGE,
        `# Environment update\n - Primary working directory: ${target} (was ${currentCwd})\n - The primary working directory is now a git worktree.`,
      );
      return {
        content: [{ type: "text", text: `Entered worktree at “${target}”${branch ? ` on branch “${branch}”` : ""}. ${IN_WORKTREE}` }],
        details: { path: target },
      };
    }

    if (state.worktree?.createdByTool) {
      throw new Error(
        "<tool_use_error>Already in a worktree session. Pass `path` to switch into another existing worktree, or use ExitWorktree to leave this one before creating a new worktree.</tool_use_error>",
      );
    }

    const name = params.name ?? `wt-${randomBytes(3).toString("hex")}`;
    validateWorktreeName(name);
    const branch = `worktree-${name}`;
    const worktreesRoot = join(repoRoot, ".claude", "worktrees");
    await mkdir(worktreesRoot, { recursive: true });
    const wtPath = join(worktreesRoot, name);

    const base = await worktreeBase(repoRoot);
    await git(["worktree", "add", "-b", branch, wtPath, base], repoRoot, signal);
    await copyWorktreeIncludes(repoRoot, wtPath);
    const resolvedWt = await realpath(wtPath).catch(() => resolve(wtPath));
    const originalCwd = await realpath(currentCwd).catch(() => resolve(currentCwd));

    state.worktree = { originalCwd, path: resolvedWt, branch, base, createdByTool: true };
    state.primaryCwd = resolvedWt;
    state.shellCwd = resolvedWt;

    emitSteerMessage(
      ENVIRONMENT_UPDATE_MESSAGE,
      `# Environment update\n - Primary working directory: ${resolvedWt} (was ${originalCwd})\n - The primary working directory is now a git worktree on branch ${branch}.`,
    );

    const text =
      `Created worktree at “${resolvedWt}” on branch “${branch}”. ${IN_WORKTREE}`;
    return { content: [{ type: "text", text }], details: { path: resolvedWt, branch } };
  },
});

export const claudeExitWorktreeTool = defineTool({
  name: "ExitWorktree",
  label: "ExitWorktree",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.ExitWorktree,
  parameters: exitWorktreeParameters,
  defaultActive: false,
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const state = getSessionState(ctx);
    const wt = state.worktree;
    if (!wt) {
      throw new Error(
        "<tool_use_error>No-op: there is no active EnterWorktree session to exit. This tool only operates on worktrees created by EnterWorktree in the current session — it will not touch worktrees created manually or in a previous session. No filesystem changes were made.</tool_use_error>",
      );
    }

    let branchNote = "";
    let discarded = "";
    if (params.action === "remove") {
      if (!wt.createdByTool) {
        throw new Error(
          `<tool_use_error>This session is not the owner of the worktree at “${wt.path}”, so this tool will not remove it. The session entered it with EnterWorktree({path}), found it locked by another running Claude Code session, or was resumed in it and couldn't confirm that Claude Code made it for this project. Use action: "keep" to return to “${wt.originalCwd}”. If no other session is using it, remove it yourself with \`git worktree remove\`; while a live session's lock is present, git will refuse and name the owner.</tool_use_error>`,
        );
      }
      const { files, commits } = await unsavedWork(wt, signal);
      if (!params.discard_changes && (files || commits)) {
        const work = [files, commits && `${commits} on “${wt.branch}”`].filter(Boolean).join(" and ");
        throw new Error(
          `<tool_use_error>Worktree has ${work}. Removing will discard this work permanently. Confirm with the user, then re-invoke with discard_changes: true — or use action: "keep" to preserve the worktree.</tool_use_error>`,
        );
      }
      if (files || commits) discarded = ` Discarded ${[files, commits].filter(Boolean).join(" and ")}.`;
      await git(
        ["worktree", "remove", ...(params.discard_changes ? ["--force"] : []), wt.path],
        wt.originalCwd,
        signal,
      );
      if (wt.branch) {
        try {
          // Anything of its own was confirmed above. Git's own check only knows the current branch.
          await git(["branch", "-D", wt.branch], wt.originalCwd, signal);
        } catch {
          branchNote = ` (Note: branch “${wt.branch}” could not be deleted.)`;
        }
      }
    }

    const oldPath = wt.path;
    const originalCwd = wt.originalCwd;
    state.worktree = undefined;
    state.primaryCwd = originalCwd;
    state.shellCwd = originalCwd;

    emitSteerMessage(
      ENVIRONMENT_UPDATE_MESSAGE,
      `# Environment update\n - Primary working directory: ${originalCwd} (was ${oldPath})\n - The primary working directory is no longer a git worktree.`,
    );

    const text =
      params.action === "remove"
        ? `Exited and removed worktree at “${oldPath}”.${discarded} Session is now back in “${originalCwd}”.${branchNote}`
        : `Exited worktree. Your work is preserved at “${oldPath}”${wt.branch ? ` on branch “${wt.branch}”` : ""}. Session is now back in “${originalCwd}”.`;
    return { content: [{ type: "text", text }], details: { path: originalCwd, action: params.action } };
  },
});
