import type { Message } from "@earendil-works/pi-ai";

/**
 * Replies this extension's provider gives without calling Claude: the output of a typed
 * command such as /code-review, which Claude Code shows as the command's result. Hosts
 * show an assistant reply as a normal response but a custom message as a notice (Pi's
 * terminal as a boxed message, T3 Code as a collapsed system notice), so the command
 * sends its prompt as a hidden message that starts a turn, and the provider answers
 * that turn with the queued text.
 */
const pending = new Map<string, { prompt: string; reply: string }>();

/** Queue `reply` for the turn whose newest message is `prompt` in session `sessionId`. */
export function queueCommandReply(sessionId: string, prompt: string, reply: string): void {
  pending.set(sessionId, { prompt, reply });
}

function messageText(message: Message): string {
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/**
 * The queued reply when the newest non-system message is its prompt. It is handed out
 * once; any other turn, such as one the user started first, goes to Claude as usual.
 */
export function takeCommandReply(sessionId: string | undefined, messages: readonly Message[]): string | undefined {
  if (!sessionId) return undefined;
  const entry = pending.get(sessionId);
  if (!entry) return undefined;
  const newest = messages.findLast((message) => message.role !== "system");
  if (!newest || messageText(newest) !== entry.prompt) return undefined;
  pending.delete(sessionId);
  return entry.reply;
}
