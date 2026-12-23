import { writeSync } from "node:fs";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The text of a message's content, its blocks joined with `joiner`. */
export function contentText(content: unknown, joiner = "\n"): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : "")).join(joiner);
}

/** Blank text in a turn of Claude's: Anthropic rejects it, and Claude Code drops it from the turns it holds. */
export function isBlankText(block: unknown): boolean {
  return isRecord(block) && block.type === "text" && !String(block.text).trim();
}

/** Tell the user a command's result: `pi -p` prints it, as `claude -p` does. */
export function answer(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" = "info"): void {
  if (ctx.mode === "print") writeSync(1, `${text}\n`);
  else ctx.ui.notify(text, level);
}

/** Whether a process that another Pi session noted still runs. */
export function processAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What Claude Code puts before the record of a command it ran itself. */
export const LOCAL_COMMAND_CAVEAT =
  "<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user. It's recorded here as context for later messages.</local-command-caveat>";
