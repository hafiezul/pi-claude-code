import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  getDeclaredTools,
  getInitialSystemMessage,
  hasToolRedefinitions,
  renderSystemMessageUpdate,
  type AssistantMessage,
  type ImageContent,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type SystemMessage,
  type TextContent,
  type Tool,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { cacheControlFor, type CacheRetention } from "./cache-retention.ts";
import { supportsAdaptiveThinking, supportsDisabledThinking, supportsEffortMessages } from "./model-catalog.ts";
import type { NativeContentBlock, NativeFrame, NativeMessage } from "./native-types.ts";
import { isBlankText } from "./shared.ts";

export const TOOL_PREFIX = "mcp__pi__";
export const NATIVE_REPLAY_DIAGNOSTIC = "claude-code.native-assistant.v1";
export const NATIVE_TOOL_CHANGES_BETA = "mid-conversation-tool-changes-2026-07-01";
export const EFFORT_MESSAGES_BETA = "mid-conversation-output-config-2026-07-01";
export const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";
/**
 * Fixed top-level effort when per-message effort is used. Claude Code inserts its
 * own per-message effort, which overrides the top-level value, and a constant keeps
 * the Claude Code process (whose launch settings include it) reusable across changes.
 */
const EFFORT_MESSAGES_TOP_LEVEL = "medium";

/**
 * Effort levels carried as `role: "system"` messages: `history[i]` is the level the
 * i-th replayed assistant turn was produced at, `active` the level for this request.
 */
export interface EffortMessagePlan {
  active: string;
  history: Array<string | undefined>;
}

const DEFERRED_TOOL_PLACEHOLDER = {
  name: "__pi_deferred_placeholder__",
  description: "Reserved placeholder. Never available. Never call this.",
  input_schema: { type: "object", properties: {}, required: [] },
  defer_loading: true,
};

export interface NativeSystemInjection {
  /** Insert immediately before this zero-based assistant message, or at the request tail. */
  beforeAssistant: number | null;
  content: Array<Record<string, unknown>>;
}

export interface NativeTranscriptPlan {
  requestTools: Array<Record<string, unknown>>;
  systemInjections: NativeSystemInjection[];
}

interface ReplayCarrier {
  version: 1;
  /** With `hash`, its content leaves out what Pi's own content of the turn holds (`swapShared`). */
  message: NativeMessage;
  /** Of the complete native content. Filled in from a turn that was edited since, it differs. */
  hash?: string;
  /** Instead of `hash` when `message` is complete: in older sessions, and for blocks Pi can't hold. */
  projection?: AssistantProjection;
  initialSystemMessages?: unknown[];
  /** The date reminder this turn was the first to answer, when the date changed during the session. */
  dateReminder?: string;
  /** Claude Code's other reminders at the end of the request this turn answered. Unset: not recorded. */
  reminders?: unknown[];
}

interface AssistantProjection {
  text: string;
  toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>;
}

function sanitizeSurrogates(text: string): string {
  return text.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
}

function nativeToolUseId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

/**
 * Anthropic rejects a tool call that no result follows, on this and every later request.
 * An interrupted or failed turn can hold calls Pi never ran, often half-written: those are
 * left out. A finished turn's call without a result (Pi was killed meanwhile) may have run,
 * so it stays and gets the error result that pi-ai also gives other providers. A result
 * without a call before it is left out: Claude Code drops it, and Pi's history has to match.
 */
function settleToolCalls(messages: Message[]): Message[] {
  const answers = new Set<Message>();
  return messages.flatMap((message, index): Message[] => {
    if (message.role === "toolResult") return answers.has(message) ? [message] : [];
    if (message.role !== "assistant") return [message];
    const unanswered = new Map(
      message.content.flatMap((block) => (block.type === "toolCall" ? [[block.id, block.name] as const] : [])),
    );
    for (let next = index + 1; unanswered.size > 0 && next < messages.length; next++) {
      const later = messages[next]!;
      if (later.role === "assistant" || later.role === "user") break;
      if (later.role === "toolResult" && unanswered.delete(later.toolCallId)) answers.add(later);
    }
    if (unanswered.size === 0) return [message];

    if (message.stopReason === "aborted" || message.stopReason === "error") {
      const content = message.content.filter((block) => block.type !== "toolCall" || !unanswered.has(block.id));
      // Thinking that led to the call can't end a turn.
      while (content.at(-1)?.type === "thinking") content.pop();
      return [{ ...message, content }];
    }
    return [
      message,
      ...[...unanswered].map(([toolCallId, toolName]): ToolResultMessage => ({
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text: "No result provided" }],
        isError: true,
        timestamp: message.timestamp,
      })),
    ];
  });
}

export function prepareMessages(messages: Message[], model: Model<any>): Message[] {
  const toolCallIds = new Map<string, string>();
  return settleToolCalls(messages).map((message) => {
    if (message.role === "toolResult") {
      const id = toolCallIds.get(message.toolCallId);
      return id && id !== message.toolCallId ? { ...message, toolCallId: id } : message;
    }
    if (message.role !== "assistant") return message;
    toolCallIds.clear();
    if (message.provider === model.provider && message.api === model.api && message.model === model.id) return message;
    // Reserve original IDs first so a normalized call cannot take a later
    // sibling's valid ID. Result order need not match call order.
    const used = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
    let suffix = 0;
    const distinctToolUseId = (raw: string): string => {
      const mapped = toolCallIds.get(raw);
      if (mapped !== undefined) return mapped;
      const base = nativeToolUseId(raw);
      let id = base;
      while (id !== raw && used.has(id)) {
        const tail = `_${++suffix}`;
        id = base.slice(0, 64 - tail.length) + tail;
      }
      used.add(id);
      toolCallIds.set(raw, id);
      return id;
    };
    return {
      ...message,
      diagnostics: message.diagnostics?.filter((item) => item.type !== NATIVE_REPLAY_DIAGNOSTIC),
      content: message.content.flatMap((block): AssistantMessage["content"] => {
        // Like pi-ai, drop thinking from other models: signatures only validate
        // for their own model, and replaying it as text reads as visible reply.
        if (block.type === "thinking" || isAdvisorStatus(block)) return [];
        if (block.type === "text") return [{ type: "text", text: block.text }];
        const id = distinctToolUseId(block.id);
        const { thoughtSignature, ...toolCall } = block;
        return [{ ...toolCall, id }];
      }),
    };
  });
}

/**
 * Whether a block is the status line ("Advising using ...") that sessions from before the
 * advisor was removed hold. It was for display only, so it is never sent as Claude's words.
 */
function isAdvisorStatus(block: AssistantMessage["content"][number]): boolean {
  return block.type === "text" && (block as { advisor?: unknown }).advisor === true;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function assistantProjection(message: AssistantMessage): AssistantProjection {
  const text = message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  const toolCalls = message.content
    .filter((block) => block.type === "toolCall")
    .map((block) => ({ id: block.id, name: block.name, input: block.arguments as Record<string, unknown> }));
  return { text, toolCalls };
}

function isReplayCarrier(value: unknown): value is ReplayCarrier {
  if (!value || typeof value !== "object") return false;
  const carrier = value as Partial<ReplayCarrier>;
  return carrier.version === 1 && !!carrier.message && !!(carrier.hash || carrier.projection);
}

function replayCarrier(message: AssistantMessage): ReplayCarrier | undefined {
  const diagnostic = message.diagnostics?.find((item) => item.type === NATIVE_REPLAY_DIAGNOSTIC);
  const candidate = diagnostic?.details?.carrier;
  return isReplayCarrier(candidate) ? candidate : undefined;
}

export function getInitialSystemMessages(messages: Message[]): unknown[] | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const value = replayCarrier(message)?.initialSystemMessages;
    if (value) return withoutAdvisorReferences(clone(value));
  }
  return undefined;
}

/**
 * Sessions from before the advisor was removed can hold Claude Code's reference to that
 * tool in their first system message. No request declares the tool now, and Anthropic
 * rejects a reference to an undeclared one.
 */
function withoutAdvisorReferences(systemMessages: unknown[]): unknown[] {
  return (systemMessages as Array<{ content?: unknown }>).flatMap((message) => {
    if (!Array.isArray(message.content)) return [message];
    const content = message.content.filter((block) => block?.tool?.name !== "advisor");
    return content.length ? [{ ...message, content }] : [];
  });
}

function replayedCarriers(messages: Message[]): Array<ReplayCarrier | undefined> {
  return messages
    .filter((message): message is AssistantMessage => message.role === "assistant")
    .filter(hasAssistantContent)
    .map(replayCarrier);
}

/** For each replayed assistant turn, the date reminder that was first sent right before it. */
export function getDateReminders(messages: Message[]): Array<string | undefined> {
  return replayedCarriers(messages).map((carrier) => carrier?.dateReminder);
}

/** For each replayed assistant turn, the contents of Claude Code's other reminders sent right before it. */
export function getReminders(messages: Message[]): Array<unknown[] | undefined> {
  return replayedCarriers(messages).map((carrier) => carrier?.reminders);
}

/** Native blocks with their shared fields taken from Pi's content of the same turn, or blank. */
function swapShared(blocks: NativeContentBlock[], pi?: AssistantMessage["content"]): NativeContentBlock[] {
  const out = new Array<NativeContentBlock>(blocks.length);
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!;
    const from = pi?.[index];
    switch (block.type) {
      case "text":
        out[index] = { ...block, text: from?.type === "text" ? from.text : (null as never) };
        break;
      case "thinking":
        out[index] = {
          ...block,
          thinking: from?.type === "thinking" ? from.thinking : (null as never),
          signature: from?.type === "thinking" ? (from.thinkingSignature ?? (null as never)) : (null as never),
        };
        break;
      case "redacted_thinking":
        out[index] = {
          ...block,
          data: from?.type === "thinking" ? (from.thinkingSignature ?? (null as never)) : (null as never),
        };
        break;
      case "tool_use":
        out[index] = {
          ...block,
          id: from?.type === "toolCall" ? from.id : (null as never),
          input: from?.type === "toolCall" ? (from.arguments as Record<string, unknown>) : (null as never),
        };
        break;
      default:
        out[index] = { ...block };
    }
  }
  return out;
}

/** Hash of a turn's content, to tell whether it is still as Claude wrote it. */
function contentHash(content: unknown[]): string {
  // Plain JSON: Pi and its session files keep the key order Claude sent.
  return createHash("sha256").update(JSON.stringify(content)).digest("base64");
}

const VERIFIED_CONTENT_CACHE_MAX = 2_000;
const verifiedContentCache = new Map<
  string,
  { carrierContent: NativeContentBlock[]; piContent: AssistantMessage["content"]; blocks: NativeContentBlock[] }
>();

/** The turn as Claude wrote it, or undefined when it was edited since. */
function originalContent(message: AssistantMessage, carrier: ReplayCarrier): NativeContentBlock[] | undefined {
  if (carrier.projection) {
    return projectionsEqual(assistantProjection(message), carrier.projection) ? [...carrier.message.content] : undefined;
  }
  if (carrier.message.content.length !== message.content.length) return undefined;
  if (carrier.hash) {
    const cached = verifiedContentCache.get(carrier.hash);
    if (
      cached &&
      isDeepStrictEqual(cached.piContent, message.content) &&
      isDeepStrictEqual(cached.carrierContent, carrier.message.content)
    ) {
      return cached.blocks;
    }
  }
  const blocks = swapShared(carrier.message.content, message.content);
  if (contentHash(blocks) !== carrier.hash) return undefined;
  if (carrier.hash) {
    if (verifiedContentCache.size >= VERIFIED_CONTENT_CACHE_MAX) {
      verifiedContentCache.delete(verifiedContentCache.keys().next().value!);
    }
    verifiedContentCache.set(carrier.hash, {
      carrierContent: structuredClone(carrier.message.content),
      piContent: structuredClone(message.content),
      blocks,
    });
  }
  return blocks;
}

function projectionsEqual(left: AssistantProjection, right: AssistantProjection): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function onlyThinking(blocks: NativeContentBlock[]): boolean {
  return blocks.every((block) => block.type === "thinking" || block.type === "redacted_thinking");
}

/** Whether `assistantContent` has any block, without building it where that is clear. */
function hasAssistantContent(message: AssistantMessage): boolean {
  const visible = message.content.some(
    (block) => block.type === "toolCall" || (block.type === "text" && !isAdvisorStatus(block) && block.text.trim() !== ""),
  );
  const carrier = replayCarrier(message);
  if (visible && (!carrier || !onlyThinking(carrier.message.content))) return true;
  return assistantContent(message).length > 0;
}

function imageBlock(block: ImageContent): Record<string, unknown> {
  return {
    type: "image",
    source: { type: "base64", media_type: block.mimeType, data: block.data },
  };
}

function userContent(content: string | (TextContent | ImageContent)[]): unknown[] {
  // Claude Code drops blank text blocks from user messages, so one kept here
  // would have no counterpart in its request.
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: sanitizeSurrogates(content) }] : [];
  return content
    .filter((block) => block.type !== "text" || block.text.trim())
    .map((block) =>
      block.type === "text" ? { type: "text", text: sanitizeSurrogates(block.text) } : imageBlock(block),
    );
}

/**
 * A tool result as Claude Code sends it. Anthropic rejects images in a result marked as an
 * error, on this and every later request, so a failed call with images says so in words.
 */
function toolResultBlock(message: ToolResultMessage): Record<string, unknown> {
  const result = (content: string | unknown[], isError: boolean) => ({
    type: "tool_result",
    tool_use_id: message.toolCallId,
    content,
    is_error: isError,
  });
  const hasImages = message.content.some((block) => block.type === "image");
  if (!hasImages) {
    const text = message.content
      .filter((block): block is TextContent => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    return result(sanitizeSurrogates(text), message.isError);
  }
  const blocks = message.content.map((block) =>
    block.type === "text" ? { type: "text", text: sanitizeSurrogates(block.text) } : imageBlock(block),
  );
  return result(message.isError ? [{ type: "text", text: "This tool call failed.\n" }, ...blocks] : blocks, false);
}

/**
 * A Pi tool's name behind `TOOL_PREFIX`. One that is too long or has other characters gets a
 * short alias, which depends on nothing but the name, so that the tool list and the replayed
 * calls agree on every turn.
 */
function wireToolName(name: string): string {
  if (/^[A-Za-z0-9_-]{1,50}$/u.test(name)) return name;
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${name.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 41)}_${digest}`;
}

/** Native name of a Pi tool: Claude Code's own tools keep their name, the rest get an MCP name. */
export function nativeToolName(name: string, claudeTools: ReadonlySet<string>): string {
  return claudeTools.has(name) ? name : `${TOOL_PREFIX}${wireToolName(name)}`;
}

function canonicalAssistantContent(
  message: AssistantMessage,
  claudeTools: ReadonlySet<string> = new Set(),
): NativeContentBlock[] {
  const blocks: NativeContentBlock[] = [];
  for (const block of message.content) {
    if (isAdvisorStatus(block)) continue;
    if (block.type === "text" && block.text.trim()) {
      blocks.push({ type: "text", text: sanitizeSurrogates(block.text) });
    } else if (block.type === "thinking" && block.thinking.trim() && block.thinkingSignature) {
      if (block.redacted) {
        blocks.push({ type: "redacted_thinking", data: block.thinkingSignature });
      } else {
        blocks.push({
          type: "thinking",
          thinking: sanitizeSurrogates(block.thinking),
          signature: block.thinkingSignature,
        });
      }
    } else if (block.type === "toolCall") {
      blocks.push({
        type: "tool_use",
        id: block.id,
        name: nativeToolName(block.name, claudeTools),
        input: clone(block.arguments) as Record<string, unknown>,
      });
    }
  }
  return blocks;
}

/**
 * An assistant turn's blocks as replayed to Claude Code, or none when the turn holds only
 * thinking. A turn interrupted while Claude was thinking or waiting for the advisor leaves
 * that (the advisor's status line is display only). Claude Code leaves such a turn out of
 * its request and merges the user messages around it, so Pi's history has to as well.
 */
function assistantContent(
  message: AssistantMessage,
  claudeTools: ReadonlySet<string> = new Set(),
): NativeContentBlock[] {
  const blocks = replayedContent(message, claudeTools);
  return onlyThinking(blocks) ? [] : blocks;
}

function replayedContent(message: AssistantMessage, claudeTools: ReadonlySet<string>): NativeContentBlock[] {
  const carrier = replayCarrier(message);
  const original = carrier && originalContent(message, carrier);
  if (original) return original.filter((block) => !isBlankText(block));

  // A changed turn must not restore stale signed thinking. For messages
  // produced by this provider without a carrier (for example an old session),
  // canonical signed blocks are still the best available replay.
  if (carrier) {
    return canonicalAssistantContent(
      {
        ...message,
        content: message.content.filter((block) => block.type !== "thinking"),
      },
      claudeTools,
    );
  }
  return canonicalAssistantContent(message, claudeTools);
}

/**
 * The model that produced an assistant message, as Anthropic named it. Claude Code
 * keeps a replayed assistant message's thinking only when this matches the request's
 * model, as it does for the turns it holds itself; unlabelled turns lose it. Other
 * models' thinking was already dropped by `prepareMessages`, and Claude Code drops
 * it on a mismatch.
 */
function assistantModel(message: AssistantMessage): string | undefined {
  const native = replayCarrier(message)?.message.model;
  if (typeof native === "string" && native) return native;
  return message.model || undefined;
}

/**
 * Build Claude Code input frames from Pi's history. `claudeTools` names Claude
 * Code's own tools that are declared under their real names in this request.
 * With `keepThinking` each replayed assistant turn names its model, so Claude Code
 * keeps its signed thinking, as it does for its own turns. Without it Claude Code
 * drops replayed thinking.
 */
export function prepareFrames(
  messages: Message[],
  claudeTools: ReadonlySet<string> = new Set(),
  keepThinking = false,
): NativeFrame[] {
  const frames: NativeFrame[] = [];

  for (const message of messages) {
    if (message.role === "system") continue;

    let role: "user" | "assistant";
    let blocks: unknown[];

    if (message.role === "user") {
      role = "user";
      blocks = userContent(message.content);
    } else if (message.role === "assistant") {
      role = "assistant";
      blocks = assistantContent(message, claudeTools);
    } else {
      role = "user";
      blocks = [toolResultBlock(message)];
    }

    if (blocks.length === 0) continue;
    const previous = frames.at(-1);
    if (role === "user" && previous?.type === "user") {
      previous.message.content.push(...blocks);
    } else if (message.role === "assistant") {
      const model = keepThinking ? assistantModel(message) : undefined;
      frames.push({ type: role, message: { role, content: blocks, ...(model ? { model } : {}) } });
    } else {
      frames.push({ type: role, message: { role, content: blocks } });
    }
  }

  const final = frames.at(-1);
  if (!final || final.type !== "user" || final.message.content.length === 0) {
    throw new Error("Claude Code history must end in a non-empty user or tool-result message");
  }

  for (let index = 0; index < frames.length - 1; index++) {
    if (frames[index]?.type === "user") frames[index]!.shouldQuery = false;
  }
  return frames;
}

function withoutNullVariant(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutNullVariant);
  if (!schema || typeof schema !== "object") return schema;

  const input = schema as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) output[key] = withoutNullVariant(value);

  if (Array.isArray(output.type) && output.type.includes("null")) {
    const remaining = output.type.filter((value) => value !== "null");
    output.type = remaining.length === 1 ? remaining[0] : remaining;
  }

  if (Array.isArray(output.anyOf)) {
    const nonNull = output.anyOf.filter(
      (branch) => !(branch && typeof branch === "object" && (branch as Record<string, unknown>).type === "null"),
    );
    if (nonNull.length === 1 && nonNull.length !== output.anyOf.length) {
      const replacement = nonNull[0];
      delete output.anyOf;
      if (replacement && typeof replacement === "object") Object.assign(output, replacement);
    }
  }
  return output;
}

export function normalizeInputSchema(schema: unknown): Record<string, unknown> {
  const normalized = withoutNullVariant(schema) as Record<string, unknown>;
  for (const key of ["oneOf", "allOf", "anyOf"]) delete normalized[key];
  if (!normalized.type) normalized.type = "object";
  if (normalized.type === "object" && (!normalized.properties || typeof normalized.properties !== "object")) {
    normalized.properties = {};
  }
  return normalized;
}

export interface ToolManifestEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function prepareTools(tools: Tool[]): {
  manifest: ToolManifestEntry[];
  nativeTools: Array<Record<string, unknown>>;
  /** Name Claude Code uses (without `TOOL_PREFIX`) to the Pi tool's name. */
  piNames: Map<string, string>;
} {
  const piNames = new Map<string, string>();
  const manifest: ToolManifestEntry[] = [];
  const nativeTools: Array<Record<string, unknown>> = [];

  for (const tool of tools) {
    const wireName = wireToolName(tool.name);
    if (piNames.has(wireName)) throw new Error(`Duplicate Claude Code tool name: ${wireName}`);
    piNames.set(wireName, tool.name);
    const schema = normalizeInputSchema(tool.parameters);
    manifest.push({ name: wireName, description: tool.description, inputSchema: schema });
    nativeTools.push({
      name: `${TOOL_PREFIX}${wireName}`,
      description: tool.description,
      input_schema: schema,
    });
  }
  return { manifest, nativeTools, piNames };
}

function nativeSystemBlocks(message: SystemMessage, claudeTools: ReadonlySet<string>): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  const text = renderSystemMessageUpdate(message);
  if (text) blocks.push({ type: "text", text: sanitizeSurrogates(text) });
  for (const tool of message.toolsRemoved ?? []) {
    blocks.push({
      type: "tool_removal",
      tool: { type: "tool_reference", name: nativeToolName(tool.name, claudeTools) },
    });
  }
  for (const tool of message.toolsAdded ?? []) {
    blocks.push({
      type: "tool_addition",
      tool: { type: "tool_reference", name: nativeToolName(tool.name, claudeTools) },
    });
  }
  return blocks;
}

/**
 * Build Anthropic's cache-preserving native representation of transcript tool changes.
 * The placeholder keeps deferred-tool prompt scaffolding stable from the first request.
 * `claudeTools` names Claude Code's own tools, which keep their real names.
 */
export function prepareNativeTranscript(
  messages: Message[],
  supported: boolean,
  claudeTools: ReadonlySet<string> = new Set(),
  cacheRetention?: CacheRetention,
): NativeTranscriptPlan | undefined {
  const initial = getInitialSystemMessage(messages);
  const initialTools = initial?.toolsAdded ?? [];
  if (!supported || initialTools.length === 0 || hasToolRedefinitions(messages)) return undefined;

  const declared = getDeclaredTools(messages);
  const prepared = prepareTools(declared);
  const nativeByName = new Map<string, Record<string, unknown>>(
    declared.map((tool, index) => [
      tool.name,
      { ...prepared.nativeTools[index]!, name: nativeToolName(tool.name, claudeTools) },
    ]),
  );
  const initialNames = new Set(initialTools.map((tool) => tool.name));
  const initialNative = initialTools.map((tool) => structuredClone(nativeByName.get(tool.name)!));
  // The relay gives this marker its final lifetime, with all others (see relayCacheControl).
  initialNative.at(-1)!.cache_control = cacheControlFor(cacheRetention);
  const laterNative = declared
    .filter((tool) => !initialNames.has(tool.name))
    .map((tool) => ({ ...structuredClone(nativeByName.get(tool.name)!), defer_loading: true }));

  const systemInjections: NativeSystemInjection[] = [];
  let pending: Array<Array<Record<string, unknown>>> = [];
  let assistantOrdinal = 0;
  const flush = (beforeAssistant: number | null) => {
    for (const content of pending) systemInjections.push({ beforeAssistant, content });
    pending = [];
  };

  for (let index = 1; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "system") {
      const blocks = nativeSystemBlocks(message, claudeTools);
      if (blocks.length) pending.push(blocks);
    } else if (message.role === "assistant" && hasAssistantContent(message)) {
      flush(assistantOrdinal);
      assistantOrdinal += 1;
    }
  }
  flush(null);

  return {
    requestTools: [...initialNative, structuredClone(DEFERRED_TOOL_PLACEHOLDER), ...laterNative],
    systemInjections,
  };
}

function nativeEffort(level: string | undefined): string | undefined {
  if (!level) return undefined;
  const effort = level === "minimal" ? "low" : level;
  return ["low", "medium", "high", "xhigh", "max"].includes(effort) ? effort : undefined;
}

/**
 * Plan per-message effort for models that support it. Claude Code always sends its own
 * per-message effort (its default level) after the first user message, which overrides
 * the top-level `output_config.effort`, so Pi's level must be sent the same way to apply.
 * Historical levels are re-sent before each assistant turn so the prefix never changes.
 */
export function planEffortMessages(
  model: Model<any>,
  messages: Message[],
  options?: SimpleStreamOptions,
): EffortMessagePlan | undefined {
  if (!supportsEffortMessages(model.id)) return undefined;
  // Thinking would be disabled; Anthropic rejects per-message effort changes then.
  if (!options?.reasoning && supportsDisabledThinking(model.id)) return undefined;
  const active = nativeEffort(options?.reasoning) ?? "low";
  const history = messages
    .filter((message): message is AssistantMessage => message.role === "assistant")
    .filter(hasAssistantContent)
    .map((message) =>
      message.provider === model.provider && message.model === model.id
        ? nativeEffort(message.providerThinkingLevel)
        : undefined,
    );
  return { active, history };
}

/**
 * Request fields Claude Code merges into its own request. Without `nativeTools`
 * the request keeps Claude Code's tool list: its own declared tools plus Pi's
 * tools by their MCP names.
 */
export function buildExtraBody(
  modelId: string,
  nativeTools: Array<Record<string, unknown>> | undefined,
  options?: SimpleStreamOptions,
  effortPlan?: EffortMessagePlan,
): Record<string, unknown> {
  const body: Record<string, unknown> = nativeTools ? { tools: nativeTools } : {};
  if (options?.maxTokens !== undefined) body.max_tokens = options.maxTokens;

  if (effortPlan) {
    // Keep everything that shapes the cached prompt constant; the level travels in messages.
    body.thinking = {
      type: "adaptive",
      display: "summarized",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    };
    body.output_config = { effort: EFFORT_MESSAGES_TOP_LEVEL };
  } else if (options?.reasoning) {
    if (supportsAdaptiveThinking(modelId)) body.thinking = { type: "adaptive", display: "summarized" };
    body.output_config = {
      effort: options.reasoning === "minimal" ? "low" : options.reasoning,
    };
  } else if (!supportsDisabledThinking(modelId)) {
    // Models such as Opus 5.5 reject `disabled`; use the lowest adaptive effort instead.
    body.thinking = { type: "adaptive" };
    body.output_config = { effort: "low" };
  } else {
    body.thinking = { type: "disabled" };
    // Native clear-thinking edits are invalid when thinking is disabled.
    body.context_management = { edits: [] };
  }
  return body;
}

function sharedBlocksMatch(native: NativeContentBlock[], pi: AssistantMessage["content"]): boolean {
  if (native.length !== pi.length) return false;
  for (let i = 0; i < native.length; i++) {
    const n = native[i]!;
    const p = pi[i]!;
    if (n.type === "text") {
      if (p.type !== "text" || n.text !== p.text) return false;
    } else if (n.type === "thinking") {
      if (p.type !== "thinking" || n.thinking !== p.thinking || (n.signature ?? undefined) !== (p.thinkingSignature ?? undefined)) return false;
    } else if (n.type === "redacted_thinking") {
      if (p.type !== "thinking" || n.data !== p.thinkingSignature) return false;
    } else if (n.type === "tool_use") {
      if (p.type !== "toolCall" || n.id !== p.id || !isDeepStrictEqual(n.input, p.arguments)) return false;
    } else {
      return false;
    }
  }
  return true;
}

export function makeReplayDiagnostic(
  message: NativeMessage,
  output: AssistantMessage,
  initialSystemMessages?: unknown[],
  dateReminder?: string,
  reminders?: unknown[],
) {
  const inPi = sharedBlocksMatch(message.content, output.content);
  const hash = inPi ? contentHash(message.content) : undefined;
  return {
    type: NATIVE_REPLAY_DIAGNOSTIC,
    timestamp: Date.now(),
    details: {
      carrier: {
        version: 1,
        ...(inPi
          ? { message: clone({ ...message, content: swapShared(message.content) }), hash }
          : { message: clone(message), projection: clone(assistantProjection(output)) }),
        ...(initialSystemMessages ? { initialSystemMessages: clone(initialSystemMessages) } : {}),
        ...(dateReminder ? { dateReminder } : {}),
        ...(reminders ? { reminders } : {}),
      },
    },
  };
}
