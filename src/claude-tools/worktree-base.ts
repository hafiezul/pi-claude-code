import { execFile } from "node:child_process";
import { copyFile, mkdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { claudeSettingsFiles, readClaudeSettings } from "../claude-settings.ts";

const execFileAsync = promisify(execFile);
const FETCH_AFTER_MS = 24 * 60 * 60 * 1_000;
const FETCH_TIMEOUT_MS = 5_000;

/**
 * New worktrees as Claude Code makes them (https://code.claude.com/docs/en/worktrees):
 * from the remote's default branch, so the work starts from what a pull request would be
 * compared with, not from local commits; from the local HEAD without a remote or with
 * `worktree.baseRef: "head"`.
 */

export async function git(args: string[], cwd: string, signal?: AbortSignal, timeout?: number): Promise<string> {
  return (await execFileAsync("git", args, { cwd, signal, timeout, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
}

const BASE_COALESCE_TTL_MS = 30_000;
const worktreeBaseCache = new Map<string, { expires: number; promise: Promise<string> }>();

async function resolveWorktreeBase(repoRoot: string): Promise<string> {
  const head = () => git(["rev-parse", "HEAD"], repoRoot);
  // The most specific settings file that sets it wins.
  const refs = claudeSettingsFiles(repoRoot).map((file) => (readClaudeSettings(file).worktree as { baseRef?: unknown } | undefined)?.baseRef);
  if (refs.find((ref) => ref !== undefined) === "head") return head();
  try {
    const ref = await git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], repoRoot);
    const fetched = await stat(resolve(repoRoot, await git(["rev-parse", "--git-path", "FETCH_HEAD"], repoRoot))).catch(() => undefined);
    if (!fetched || Date.now() - fetched.mtimeMs > FETCH_AFTER_MS) {
      // Offline or slow: the cached ref does.
      await git(["fetch", "--quiet", "origin", ref.replace(/^refs\/remotes\/origin\//u, "")], repoRoot, undefined, FETCH_TIMEOUT_MS).catch(() => undefined);
    }
    return await git(["rev-parse", "--verify", `${ref}^{commit}`], repoRoot);
  } catch {
    return head();
  }
}

/** The commit a new worktree starts from (coalesced briefly across parallel worktree spawns). */
export async function worktreeBase(repoRoot: string): Promise<string> {
  const key = resolve(repoRoot);
  const now = Date.now();
  const cached = worktreeBaseCache.get(key);
  if (cached && cached.expires > now) return cached.promise;
  const promise = resolveWorktreeBase(repoRoot).catch((error) => {
    if (worktreeBaseCache.get(key)?.promise === promise) worktreeBaseCache.delete(key);
    throw error;
  });
  worktreeBaseCache.set(key, { expires: now + BASE_COALESCE_TTL_MS, promise });
  return promise;
}

/** Create the worktree `name`, on a branch of its own. */
export async function createWorktree(repoRoot: string, name: string, signal?: AbortSignal): Promise<{ path: string; branch: string; base: string }> {
  const root = join(repoRoot, ".claude", "worktrees");
  await mkdir(root, { recursive: true });
  const branch = `worktree-${name}`;
  const path = join(root, name);
  const base = await worktreeBase(repoRoot);
  await git(["worktree", "add", "-b", branch, path, base], repoRoot, signal);
  await copyWorktreeIncludes(repoRoot, path);
  return { path, branch, base };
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
