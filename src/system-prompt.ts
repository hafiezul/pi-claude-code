import { contentText, type SystemMessage } from "@earendil-works/pi-ai";

/**
 * Sections of Pi's system prompt that belong to one session: they name its folder, or hold
 * that project's instructions and git state.
 */
const SESSION_SECTIONS = new Set(["project_context", "cwd", "claude_git_status", "claude_memory"]);

export interface SystemPromptLayout {
  /** The whole prompt: what every session shares first, then what belongs to this one. */
  text: string;
  /** The end of `text` that belongs to this session; empty when nothing does. */
  sessionPart: string;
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
  if (!message) return { text: "", sessionPart: "" };
  const shared = [contentText(message.content)];
  const session: string[] = [];
  for (const [name, text] of Object.entries(message.sections ?? {})) {
    if (text) (SESSION_SECTIONS.has(name) ? session : shared).push(text);
  }
  const join = (parts: string[]) => parts.filter((part) => part.length > 0).join("\n\n");
  const sharedPart = join(shared);
  const sessionPart = join(session);
  // With nothing in front of it, there is no shared part to cache separately.
  return { text: join([sharedPart, sessionPart]), sessionPart: sharedPart ? sessionPart : "" };
}
