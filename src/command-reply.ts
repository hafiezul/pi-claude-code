import { randomBytes } from "node:crypto";

/**
 * Turns this extension's provider answers without calling Claude: a typed /code-review,
 * which Claude Code runs as a forked skill and shows as the command's result.
 *
 * The command sends its prompt as a hidden message that starts a turn. The provider
 * answers that turn's first request with a `Skill` call for the review (`toolCall`),
 * so the review runs as a tool inside the turn: hosts show it as work, with its
 * duration (Pi's terminal as a tool, T3 Code under "Worked for"), and stopping the
 * turn stops it. The `Skill` tool runs it with the user's own arguments and keeps the
 * findings, as Claude Code formats them, in `reply`. The next request, the tool's
 * result, the provider answers with that reply, so hosts show the findings as a
 * normal response.
 */

export interface QueuedToolCall {
  id: string;
  name: string;
  arguments: Record<string, string>;
}

interface PendingCommand {
  /** The hidden message's text. */
  prompt: string;
  /** What the user typed after the command, which the tool runs with as given. */
  args: string;
  /** The call the provider answers the prompt with. */
  toolCall: QueuedToolCall;
  /** The command's result, once the tool has it. */
  reply?: string;
}

const pending = new Map<string, PendingCommand[]>();

/** A tool call id no model produces, in the form Anthropic accepts. */
export function commandToolCallId(): string {
  return `toolu_pi${randomBytes(12).toString("hex")}`;
}

/** Queue the call that answers the turn `prompt` starts in session `sessionId`. */
export function queueCommand(sessionId: string, prompt: string, args: string, toolCall: QueuedToolCall): void {
  const list = pending.get(sessionId) ?? [];
  list.push({ prompt, args, toolCall });
  pending.set(sessionId, list);
}

/**
 * The queued command a tool call runs, or undefined for any other call (such as one
 * Claude made). `finish` keeps the result for the reply that follows the tool's.
 */
export function queuedCommandCall(toolCallId: string): { args: string; finish(reply: string): void } | undefined {
  for (const list of pending.values()) {
    const entry = list.find((candidate) => candidate.toolCall.id === toolCallId);
    if (entry) return { args: entry.args, finish: (reply) => (entry.reply = reply) };
  }
  return undefined;
}

type AnyMessage = { role: string; content?: unknown; toolCallId?: string; isError?: boolean };

function messageText(message: AnyMessage): string {
  const { content } = message;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && block.type === "text" ? String(block.text ?? "") : ""))
    .join("");
}

function promptText(message: AnyMessage): string {
  return message.role === "user" || message.role === "custom" ? messageText(message) : "";
}

function toolCallIds(message: AnyMessage | undefined): string[] {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content.flatMap((block) => (block?.type === "toolCall" && typeof block.id === "string" ? [block.id] : []));
}

function drop(sessionId: string, entries: readonly PendingCommand[]): void {
  const rest = (pending.get(sessionId) ?? []).filter((entry) => !entries.includes(entry));
  if (rest.length) pending.set(sessionId, rest);
  else pending.delete(sessionId);
}

/** What the provider answers a request with instead of calling Claude. */
export type CommandTurn = { toolCalls: QueuedToolCall[] } | { reply: string };

/**
 * How the provider answers this request, or undefined when Claude answers it:
 * - Queued prompts since the last assistant message: their tool calls. A message the
 *   user sent along with them is answered by Claude after the tools have run.
 * - The results of those calls, for a turn of queued prompts only: the commands'
 *   results, each handed out once. With a message from the user in that turn, Claude
 *   answers instead, and sees the results in the tools' output.
 */
export function takeCommandTurn(sessionId: string | undefined, messages: readonly AnyMessage[]): CommandTurn | undefined {
  const list = sessionId ? pending.get(sessionId) : undefined;
  if (!sessionId || !list?.length) return undefined;
  const lastAssistant = messages.findLastIndex((message) => message.role === "assistant");
  const trailing = messages.slice(lastAssistant + 1).filter((message) => message.role !== "system");
  if (!trailing.length) return undefined;

  if (trailing.every((message) => message.role === "toolResult")) {
    const ids = toolCallIds(messages[lastAssistant]);
    const ran = ids.map((id) => list.find((entry) => entry.toolCall.id === id));
    if (!ids.length || ran.some((entry) => !entry)) return undefined;
    const entries = ran as PendingCommand[];
    drop(sessionId, entries);
    const asked = messages
      .slice(messages.slice(0, lastAssistant).findLastIndex((message) => message.role === "assistant") + 1, lastAssistant)
      .filter((message) => message.role !== "system");
    if (asked.length !== entries.length) return undefined;
    return {
      reply: entries
        .map((entry) => {
          if (entry.reply !== undefined) return entry.reply;
          const result = trailing.find((message) => message.toolCallId === entry.toolCall.id);
          const detail = result ? messageText(result).replace(/<\/?tool_use_error>/gu, "").trim() : "";
          return `/code-review didn't finish${detail ? `: ${detail}` : "."}`;
        })
        .join("\n\n"),
    };
  }

  const toolCalls: QueuedToolCall[] = [];
  for (const message of trailing) {
    const text = promptText(message);
    const entry = text ? list.find((candidate) => candidate.prompt === text && !toolCalls.includes(candidate.toolCall)) : undefined;
    if (entry) toolCalls.push(entry.toolCall);
  }
  return toolCalls.length ? { toolCalls } : undefined;
}

/**
 * For Pi's `context` hook. On a provider that can't answer with the queued calls,
 * each queued prompt says the command didn't run, so that model doesn't act on a bare
 * command, and the command is dropped. Returns the changed messages and the commands
 * that didn't run, or undefined when nothing changes.
 */
export function withUnrunCommands<T extends AnyMessage>(
  sessionId: string,
  messages: readonly T[],
  note: (args: string) => string,
): { messages: T[]; args: string[] } | undefined {
  const list = pending.get(sessionId);
  if (!list?.length) return undefined;
  const unrun: PendingCommand[] = [];
  const result = messages.map((message) => {
    const text = promptText(message);
    const entry = text ? list.find((candidate) => candidate.prompt === text) : undefined;
    if (!entry) return message;
    if (!unrun.includes(entry)) unrun.push(entry);
    const content = note(entry.args);
    return { ...message, content: typeof message.content === "string" ? content : [{ type: "text", text: content }] };
  });
  if (!unrun.length) return undefined;
  drop(sessionId, unrun);
  return { messages: result, args: unrun.map((entry) => entry.args) };
}
