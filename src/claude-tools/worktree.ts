import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveToolPath } from "./core.ts";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import { activePrimaryCwd, emitSteerMessage, ENVIRONMENT_UPDATE_MESSAGE, getSessionState } from "./state.ts";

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
  if (!name || name.length > 64) {
    throw new Error(`<tool_use_error>Invalid worktree name "${name}". Must be 1-64 characters.</tool_use_error>`);
  }
  for (const segment of name.split("/")) {
    if (!segment || segment === "." || segment === ".." || !/^[A-Za-z0-9._-]+$/u.test(segment)) {
      throw new Error(
        `<tool_use_error>Invalid worktree name "${name}". Each segment may contain only letters, digits, dots, underscores, and dashes.</tool_use_error>`,
      );
    }
  }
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
      throw new Error("<tool_use_error>EnterWorktree requires a git repository.</tool_use_error>");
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
      state.worktree = { originalCwd, path: target, createdByTool: false };
      state.primaryCwd = target;
      state.shellCwd = target;
      emitSteerMessage(
        ENVIRONMENT_UPDATE_MESSAGE,
        `# Environment update\n - Primary working directory: ${target} (was ${currentCwd})\n - The primary working directory is now a git worktree.`,
      );
      return {
        content: [{ type: "text", text: `Switched into existing worktree at “${target}”. The session is now working in the worktree.` }],
        details: { path: target },
      };
    }

    if (state.worktree?.createdByTool) {
      throw new Error(
        `<tool_use_error>Already in a worktree session (${state.worktree.path}). Use ExitWorktree first or pass path to switch to an existing worktree.</tool_use_error>`,
      );
    }

    const name = params.name ?? `wt-${randomBytes(3).toString("hex")}`;
    validateWorktreeName(name);
    const branch = `worktree-${name}`;
    const worktreesRoot = join(repoRoot, ".claude", "worktrees");
    await mkdir(worktreesRoot, { recursive: true });
    const wtPath = join(worktreesRoot, name);

    await git(["worktree", "add", "-b", branch, wtPath, "HEAD"], repoRoot, signal);
    const resolvedWt = await realpath(wtPath).catch(() => resolve(wtPath));
    const originalCwd = await realpath(currentCwd).catch(() => resolve(currentCwd));

    state.worktree = { originalCwd, path: resolvedWt, branch, createdByTool: true };
    state.primaryCwd = resolvedWt;
    state.shellCwd = resolvedWt;

    emitSteerMessage(
      ENVIRONMENT_UPDATE_MESSAGE,
      `# Environment update\n - Primary working directory: ${resolvedWt} (was ${originalCwd})\n - The primary working directory is now a git worktree on branch ${branch}.`,
    );

    const text =
      `Created worktree at “${resolvedWt}” on branch “${branch}”. The session is now working in the worktree. ` +
      "Use ExitWorktree to leave mid-session, or exit the session to be prompted.";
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
      return {
        content: [{ type: "text", text: "No worktree session is active; no action taken." }],
        details: undefined,
      };
    }

    let branchNote = "";
    if (params.action === "remove") {
      if (!wt.createdByTool) {
        throw new Error(
          '<tool_use_error>This worktree was not created by EnterWorktree in this session; use action: "keep" to leave it intact.</tool_use_error>',
        );
      }
      if (!params.discard_changes) {
        const dirty = await git(["status", "--porcelain"], wt.path, signal).catch(() => "");
        if (dirty) {
          throw new Error(
            '<tool_use_error>Worktree has uncommitted changes. Commit/stash them, pass action: "keep", or pass discard_changes: true to remove anyway.</tool_use_error>',
          );
        }
      }
      await git(
        ["worktree", "remove", ...(params.discard_changes ? ["--force"] : []), wt.path],
        wt.originalCwd,
        signal,
      );
      if (wt.branch) {
        try {
          await git(["branch", params.discard_changes ? "-D" : "-d", wt.branch], wt.originalCwd, signal);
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
        ? `Exited and removed worktree at “${oldPath}”. Session is now back in “${originalCwd}”.${branchNote}`
        : `Exited worktree at “${oldPath}” (kept on disk). Session is now back in “${originalCwd}”.`;
    return { content: [{ type: "text", text }], details: { path: originalCwd, action: params.action } };
  },
});
