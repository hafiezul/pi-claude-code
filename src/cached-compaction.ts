import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  convertToLlm,
  serializeConversation,
  type CompactionResult,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { realContextWindow } from "./auto-compact.ts";
import { PROMPT_CACHE } from "./cache-retention.ts";
import { debugLog } from "./debug-log.ts";
import { settingOn } from "./env.ts";
import { forgetRequest, lastRequest, type LastRequest } from "./last-request.ts";
import { PROVIDER_ID } from "./model-catalog.ts";
import { streamClaudeCode } from "./stream.ts";

/**
 * Compaction summaries that read the conversation from the prompt cache, as in Claude Code
 * (https://code.claude.com/docs/en/prompt-caching, "Compacting the conversation"). Pi writes the
 * conversation out as text for its summary, which no cache entry matches. This repeats the
 * session's last request, adds what came after it and asks for the summary at the end.
 *
 * Whenever that can't work or fails, the handler returns nothing and Pi summarizes itself.
 */
export const CACHED_COMPACTION_ENV = "PI_CLAUDE_CODE_CACHED_COMPACTION";

/** A request this close to the end of the entry's life could arrive too late. */
const EXPIRY_MARGIN_MS = 60_000;
/** What the instructions, Claude's thinking and the summary need of the model's window. */
const ROOM_FOR_SUMMARY = 12_000;
const QUOTE_CHARS = 200;
/** Rather high for Claude, so that Pi's prompt counts as smaller than it is. */
const CHARS_PER_TOKEN = 3;

const FORMAT = `Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

/** Pi's own summary format, for a reader who is in the conversation instead of being shown it. */
export function summaryInstructions(keptFrom: string | undefined, focus: string | undefined): string {
  return [
    "Stop here and summarize this conversation. Don't continue the work, and don't call any tool: a reply with a tool call is thrown away. Reply with the summary as plain text and nothing else.",
    "Create a structured context checkpoint summary that another LLM will use to continue the work. It takes the place of the conversation. If the conversation begins with a summary of earlier work, that one is replaced too, so carry over everything in it that still matters. Your system prompt and tools stay, so leave out what they already say.",
    ...(keptFrom
      ? [`The most recent part stays in the conversation word for word, right after your summary. It begins with ${keptFrom}. Say where the work stands at that point, but don't repeat what that part says. If the request being worked on came before it, include that request.`]
      : []),
    FORMAT,
    ...(focus?.trim() ? [`Additional focus: ${focus.trim()}`] : []),
  ].join("\n\n");
}

/** Names the first message that Pi keeps, so that Claude can tell where its summary ends. */
function firstKept(entries: ReturnType<typeof buildSessionProjection>["entries"], id: string): string | undefined {
  const at = entries.findIndex((entry) => entry.sourceEntry.id === id);
  if (at < 0) return undefined;
  const message = convertToLlm(entries.slice(at).flatMap((entry) => entry.messages)).find(({ role }) => role !== "system");
  if (!message) return undefined;
  const blocks = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
  const text = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" ").replace(/\s+/gu, " ").trim();
  const quote = text.length > QUOTE_CHARS ? `${text.slice(0, QUOTE_CHARS)}…` : text;
  if (message.role === "user") return quote ? `the user message "${quote}"` : "a user message";
  const call = blocks.find((block) => block.type === "toolCall");
  if (quote) return `your reply "${quote}"`;
  return call?.type === "toolCall" ? `your ${call.name} call ${JSON.stringify(call.arguments).slice(0, QUOTE_CHARS)}` : "one of your replies";
}

/** Images are of little use to a summary, and the user may have told Pi not to send any. */
function withoutImages(message: Message): Message {
  if (message.role !== "user" && message.role !== "toolResult") return message;
  if (typeof message.content === "string") return message;
  return { ...message, content: message.content.map((block) => (block.type === "image" ? { type: "text", text: "[image]" } : block)) } as Message;
}

/**
 * The session's messages from the last request's answer on, or undefined when the session's
 * branch doesn't continue that request as it was sent.
 */
function messagesSince(branch: SessionEntry[], answer: AssistantMessage): Message[] | undefined {
  const isAnswer = (entry: SessionEntry) =>
    entry.type === "message" &&
    entry.message.role === "assistant" &&
    entry.message.timestamp === answer.timestamp &&
    entry.message.responseId === answer.responseId;
  const at = branch.findIndex(isAnswer);
  // An edit or an earlier compaction since then changed what comes before the answer.
  if (at < 0 || branch.slice(at + 1).some((entry) => entry.type === "context_edit" || entry.type === "compaction")) return undefined;
  const { entries } = buildSessionProjection(branch);
  const from = entries.findIndex((entry) => isAnswer(entry.sourceEntry));
  if (from < 0 || entries[from]!.messages.length === 0) return undefined;
  return convertToLlm(entries.slice(from).flatMap((entry) => entry.messages))
    .filter((message) => message.role !== "system")
    .map(withoutImages);
}

/**
 * Whether Pi's own prompt costs less than reading the whole conversation from the cache. It holds
 * only what will be replaced, with every tool result cut to 2,000 characters. After one very long
 * prompt, which Pi keeps, that can be next to nothing.
 */
function piIsCheaper({ messagesToSummarize, turnPrefixMessages, tokensBefore }: SessionBeforeCompactEvent["preparation"], { cost }: LastRequest["model"]): boolean {
  const prompt = serializeConversation(convertToLlm([...messagesToSummarize, ...turnPrefixMessages]));
  return (prompt.length / CHARS_PER_TOKEN) * cost.cacheWrite < tokensBefore * cost.cacheRead;
}

/** Why Pi should summarize itself, or undefined when the cache can be read. */
export function whyNotCached(event: SessionBeforeCompactEvent, model: ExtensionContext["model"], last: LastRequest | undefined, now = Date.now()): string | undefined {
  // The request that overflowed is the one that would be repeated.
  if (event.reason === "overflow") return "the conversation is too long";
  if (!last) return "no request of this session to repeat";
  if (model?.provider !== last.model.provider || model.id !== last.model.id) return "the model changed";
  const { cacheRead, cacheWrite } = last.answer.usage;
  if (cacheRead + cacheWrite === 0) return "the last request wasn't cached";
  if (event.preparation.tokensBefore + ROOM_FOR_SUMMARY > realContextWindow(last.model)) return "no room for a summary";
  // Without the entry, all of the conversation would be written to the cache again, for up to
  // twice the input price and to be read by nothing. Pi's own prompt is far shorter.
  const lifetime = (last.options.cacheRetention === "long" ? PROMPT_CACHE.long : PROMPT_CACHE.short) * 1_000;
  if (now - last.cachedAt > lifetime - EXPIRY_MARGIN_MS) return "the cache has probably expired";
  if (piIsCheaper(event.preparation, last.model)) return "there is little to summarize";
  return undefined;
}

/** File lists in Pi's order and layout: read-only ones, then changed ones. */
function fileLists({ read, written, edited }: SessionBeforeCompactEvent["preparation"]["fileOps"]) {
  const modified = new Set([...edited, ...written]);
  const readFiles = [...read].filter((path) => !modified.has(path)).sort();
  const modifiedFiles = [...modified].sort();
  const section = (name: string, files: string[]) => (files.length ? `\n\n<${name}>\n${files.join("\n")}\n</${name}>` : "");
  return { details: { readFiles, modifiedFiles }, text: section("read-files", readFiles) + section("modified-files", modifiedFiles) };
}

/**
 * Pi starts its lists from the compaction before, but not from one an extension made. They are
 * added here to what Pi prepared, which its own summary uses as well.
 */
function carryFileLists(event: SessionBeforeCompactEvent): void {
  const previous = event.branchEntries.findLast((entry) => entry.type === "compaction");
  if (previous?.type !== "compaction" || !previous.fromHook) return;
  const { readFiles, modifiedFiles } = (previous.details ?? {}) as { readFiles?: unknown; modifiedFiles?: unknown };
  const { read, edited } = event.preparation.fileOps;
  if (Array.isArray(readFiles)) for (const path of readFiles) read.add(path);
  if (Array.isArray(modifiedFiles)) for (const path of modifiedFiles) edited.add(path);
}

/** Summarize with the cached conversation, or say why that didn't work. */
export async function cachedSummary(
  event: SessionBeforeCompactEvent,
  last: LastRequest,
  stream: typeof streamClaudeCode = streamClaudeCode,
): Promise<CompactionResult | string> {
  const { preparation, branchEntries, customInstructions, signal } = event;
  const since = messagesSince(branchEntries, last.answer);
  if (!since) return "the conversation changed since the last request";
  const instructions = summaryInstructions(firstKept(buildSessionProjection(branchEntries).entries, preparation.firstKeptEntryId), customInstructions);
  const messages = [...last.context.messages, ...since, { role: "user" as const, content: [{ type: "text" as const, text: instructions }], timestamp: Date.now() }];
  // Everything that shapes the cached part stays as it was, the thinking level included. The
  // request gets a process of its own and leaves the session's alone, like cache warming.
  const options = { ...last.options, signal, maxRetries: 0, disableContinuation: true };
  const answer = await stream(last.model, { ...last.context, messages } as LastRequest["context"], options).result();
  if (answer.stopReason !== "stop") return `the request ended with ${answer.stopReason}${answer.errorMessage ? `: ${answer.errorMessage}` : ""}`;
  if (answer.content.some((block) => block.type === "toolCall")) return "Claude called a tool";
  const text = answer.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim();
  if (!text) return "Claude returned no text";
  const files = fileLists(preparation.fileOps);
  return {
    summary: text + files.text,
    firstKeptEntryId: preparation.firstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    usage: answer.usage,
    details: files.details,
  };
}

export function registerCachedCompaction(pi: ExtensionAPI): void {
  pi.on("session_before_compact", async (event, ctx) => {
    carryFileLists(event);
    if (ctx.model?.provider !== PROVIDER_ID || !settingOn(CACHED_COMPACTION_ENV, true)) return undefined;
    let outcome: CompactionResult | string;
    try {
      const last = lastRequest(ctx.sessionManager.getSessionId());
      outcome = whyNotCached(event, ctx.model, last) ?? (await cachedSummary(event, last!));
    } catch (error) {
      outcome = error instanceof Error ? error.message : String(error);
    }
    if (typeof outcome !== "string") {
      const { cacheRead = 0, cacheWrite = 0 } = outcome.usage ?? {};
      debugLog(ctx, "DEBUG", `Summary from the cached conversation: cache read ${cacheRead}, cache write ${cacheWrite}`);
      return { compaction: outcome };
    }
    // Pi checks the signal itself, but would first look up how to send its own request.
    if (event.signal.aborted) return { cancel: true };
    debugLog(ctx, "DEBUG", `Pi summarizes itself: ${outcome}`);
    return undefined;
  });
  pi.on("session_shutdown", (_event, ctx) => forgetRequest(ctx.sessionManager.getSessionId()));
}
