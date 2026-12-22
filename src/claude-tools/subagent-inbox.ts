import { appendFileSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { emitBackgroundMessage } from "./state.ts";
import { SUBAGENT_INBOX_ENV } from "./subagent-env.ts";

/**
 * SendMessage to a running subagent. Claude Code hands it over at the subagent's next tool
 * round; a subagent here is another process, so the parent leaves it in a file.
 */

export const COORDINATOR_MESSAGE = "claude-code-coordinator";

/** A message to a subagent, as Claude Code words it for the subagent. */
export function coordinatorText(message: string): string {
  return `The coordinator sent a message while you were working:\n${message}\n\nAddress this before completing your current task.`;
}

export function leaveMessage(file: string, message: string): void {
  appendFileSync(file, `${JSON.stringify(message)}\n`, { encoding: "utf8", mode: 0o600 });
}

/** The messages left so far. Each is handed out once: the file is moved away before it is read. */
export function takeMessages(file: string | undefined): string[] {
  if (!file || !existsSync(file)) return [];
  const taken = `${file}.${process.pid}`;
  try {
    renameSync(file, taken);
    const lines = readFileSync(taken, "utf8").split("\n").filter(Boolean);
    rmSync(taken, { force: true });
    return lines.map((line) => String(JSON.parse(line)));
  } catch {
    // Another process took them first.
    return [];
  }
}

/** Give this subagent the messages waiting for it. Returns whether there were any. */
export function deliverInbox(env: Record<string, string | undefined> = process.env): boolean {
  const messages = takeMessages(env[SUBAGENT_INBOX_ENV]);
  for (const message of messages) emitBackgroundMessage(COORDINATOR_MESSAGE, coordinatorText(message));
  return messages.length > 0;
}

export function registerSubagentInbox(pi: ExtensionAPI): void {
  if (!process.env[SUBAGENT_INBOX_ENV]) return;
  pi.on("tool_result", () => {
    deliverInbox();
    return undefined;
  });
  pi.on("agent_before_settle", () => {
    deliverInbox();
    return undefined;
  });
}
