import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { claudeConfigDir } from "../claude-md.ts";

const execFileAsync = promisify(execFile);
const FETCH_AFTER_MS = 24 * 60 * 60 * 1_000;
const FETCH_TIMEOUT_MS = 5_000;

/**
 * New worktrees as Claude Code makes them (https://code.claude.com/docs/en/worktrees):
 * from the remote's default branch, so the work starts from what a pull request would be
 * compared with, not from local commits; from the local HEAD without a remote or with
 * `worktree.baseRef: "head"`.
 */

async function git(args: string[], cwd: string, timeout?: number): Promise<string> {
  return (await execFileAsync("git", args, { cwd, timeout, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
}

/** `worktree.baseRef` from Claude Code's settings files; the most specific file wins. */
async function baseRefSetting(repoRoot: string): Promise<unknown> {
  const files = [
    join(repoRoot, ".claude", "settings.local.json"),
    join(repoRoot, ".claude", "settings.json"),
    join(claudeConfigDir(), "settings.json"),
  ];
  for (const file of files) {
    try {
      const value = JSON.parse(await readFile(file, "utf8"))?.worktree?.baseRef;
      if (value !== undefined) return value;
    } catch {
      // No such file, or not JSON.
    }
  }
  return undefined;
}

/** The commit a new worktree starts from. */
export async function worktreeBase(repoRoot: string): Promise<string> {
  const head = () => git(["rev-parse", "HEAD"], repoRoot);
  if ((await baseRefSetting(repoRoot)) === "head") return head();
  try {
    const ref = await git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], repoRoot);
    const fetched = await stat(resolve(repoRoot, await git(["rev-parse", "--git-path", "FETCH_HEAD"], repoRoot))).catch(() => undefined);
    if (!fetched || Date.now() - fetched.mtimeMs > FETCH_AFTER_MS) {
      // Offline or slow: the cached ref does.
      await git(["fetch", "--quiet", "origin", ref.replace(/^refs\/remotes\/origin\//u, "")], repoRoot, FETCH_TIMEOUT_MS).catch(() => undefined);
    }
    return await git(["rev-parse", "--verify", `${ref}^{commit}`], repoRoot);
  } catch {
    return head();
  }
}

/** Copy the gitignored files that `.worktreeinclude` names (such as `.env`) into a new worktree. */
export async function copyWorktreeIncludes(repoRoot: string, worktree: string): Promise<void> {
  const list = join(repoRoot, ".worktreeinclude");
  if (!(await stat(list).catch(() => undefined))) return;
  const ignored = async (exclude: string) =>
    (await git(["ls-files", "--others", "--ignored", "-z", exclude], repoRoot)).split("\0").filter(Boolean);
  try {
    const gitignored = new Set(await ignored("--exclude-standard"));
    for (const file of await ignored(`--exclude-from=${list}`)) {
      if (!gitignored.has(file) || file.startsWith(".claude/worktrees/")) continue;
      const target = join(worktree, file);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(repoRoot, file), target);
    }
  } catch {
    // The worktree works without them.
  }
}
