import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { contentText, type SystemMessage } from "@earendil-works/pi-ai";

/**
 * Sections of Pi's system prompt that belong to one session: they name its folder, hold that
 * project's instructions and git state, or were chosen for it. `addendum` is text appended to
 * the prompt: a project's `.pi/APPEND_SYSTEM.md`, or what a subagent is told about its job.
 * The skills list belongs here only when it names the project's folder (`listsProjectSkills`).
 */
const SESSION_SECTIONS = new Set([
  "addendum",
  "project_context",
  "project_skills",
  "cwd",
  "claude_workflows",
  "claude_output_style",
  "claude_git_status",
  "claude_memory",
]);

/**
 * Session sections that also differ between a conversation and its subagents, or between two
 * sessions in one folder: the git status of the moment, and what one of them was told.
 */
const CHANGING_SECTIONS = new Set(["addendum", "claude_workflows", "claude_output_style", "claude_git_status", "claude_memory"]);

const slashes = (path: string) => path.replace(/\\/gu, "/");
const isInside = (folder: string, path: string) => path === folder || slashes(path).startsWith(`${slashes(folder)}/`);

/** Kept for the life of the process: `git init` in mid-session must not move the skills list. */
const projectFolders = new Map<string, string | undefined>();

/**
 * The folder that this session's project skills are in: its repository, where Pi looks for
 * them too, or else the working directory. Undefined for the home folder and those above it,
 * where the user's own skills are, which every session lists.
 */
function projectFolder(cwd: string): string | undefined {
  if (!projectFolders.has(cwd)) {
    let folder = resolve(cwd);
    while (!existsSync(join(folder, ".git")) && dirname(folder) !== folder) folder = dirname(folder);
    const candidates = existsSync(join(folder, ".git")) ? [folder, resolve(cwd)] : [resolve(cwd)];
    projectFolders.set(cwd, candidates.find((candidate) => !isInside(candidate, homedir())));
  }
  return projectFolders.get(cwd);
}

const XML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

/**
 * Whether Pi's skills list names a skill in this session's project. It gives every skill's
 * full path, so the list then differs between a project's worktrees. The user's own skills
 * are the same everywhere, and the list can be long, so without one it stays shared.
 */
function listsProjectSkills(skills: string, cwdSection: string | null | undefined): boolean {
  const cwd = /^<cwd>\n(.*)\n<\/cwd>$/su.exec(cwdSection ?? "")?.[1];
  const folder = cwd && projectFolder(cwd);
  if (!folder) return false;
  const escaped = slashes(folder).replace(/[&<>"']/gu, (character) => XML_ESCAPES[character]!);
  return slashes(skills).includes(`<location>${escaped}/`);
}

export interface SystemPromptLayout {
  /** The whole prompt: what every session shares first, then what belongs to this one. */
  text: string;
  /** The end of `text` that belongs to this session; empty when nothing does. */
  sessionPart: string;
  /**
   * `sessionPart` as the system blocks it is sent in. The cache matches whole blocks, so the
   * project's instructions get one that sessions and subagents in the same folder share, and
   * what changes (`CHANGING_SECTIONS`) follows in another.
   */
  sessionBlocks: string[];
}

/**
 * Render Pi's system prompt with the parts that change from session to session last.
 *
 * Anthropic's prompt cache matches from the start, so everything after the first difference
 * is processed again. Pi puts the working directory in the middle, ahead of the long and
 * mostly constant tool documentation, so each new folder, worktree or commit paid for all of
 * it. Claude Code keeps such details out of its own system prompt for that reason, and
 * documents the same split for custom prompts
 * (https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts). Every section keeps
 * its exact text, and the order within each half stays Pi's. The relay puts a cache
 * breakpoint between the two (see `splitSystemPrompt` in claude-cli.ts).
 */
export function layoutSystemPrompt(message: SystemMessage | undefined): SystemPromptLayout {
  if (!message) return { text: "", sessionPart: "", sessionBlocks: [] };
  const shared = [contentText(message.content)];
  const session: string[] = [];
  const changing: string[] = [];
  const role: string[] = [];
  const sections = message.sections ?? {};
  for (const [name, text] of Object.entries(sections)) {
    if (!text) continue;
    const own = SESSION_SECTIONS.has(name) || (name === "skills" && listsProjectSkills(text, sections.cwd));
    // `addendum` (such as a subagent's role) comes last: it differs the most.
    if (name === "addendum") role.push(text);
    else (CHANGING_SECTIONS.has(name) ? changing : own ? session : shared).push(text);
  }
  const join = (parts: string[]) => parts.filter((part) => part.length > 0).join("\n\n");
  const sharedPart = join(shared);
  const same = join(session);
  const rest = join([...changing, ...role]);
  const sessionPart = join([same, rest]);
  // The blank line goes with the second block, so the first is the same with and without one.
  const sessionBlocks = same && rest ? [same, `\n\n${rest}`] : [sessionPart];
  // With nothing in front of it, there is no shared part to cache separately.
  return { text: join([sharedPart, sessionPart]), ...(sharedPart && sessionPart ? { sessionPart, sessionBlocks } : { sessionPart: "", sessionBlocks: [] }) };
}
