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
import { cacheControlFor, relayCacheRetention, type CacheRetention } from "./cache-retention.ts";
import { supportsAdaptiveThinking, supportsDisabledThinking, supportsEffortMessages } from "./model-catalog.ts";
import type { NativeContentBlock, NativeFrame, NativeMessage } from "./native-types.ts";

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
  message: NativeMessage;
  projection: AssistantProjection;
  initialSystemMessages?: unknown[];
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

export function prepareMessages(messages: Message[], model: Model<any>): Message[] {
  const toolCallIds = new Map<string, string>();
  return messages.map((message) => {
    if (message.role === "toolResult") {
      const id = toolCallIds.get(message.toolCallId);
      return id && id !== message.toolCallId ? { ...message, toolCallId: id } : message;
    }
    if (
      message.role !== "assistant" ||
      (message.provider === model.provider && message.api === model.api && message.model === model.id)
    ) {
      return message;
    }
    return {
      ...message,
      diagnostics: message.diagnostics?.filter((item) => item.type !== NATIVE_REPLAY_DIAGNOSTIC),
      content: message.content.flatMap((block): AssistantMessage["content"] => {
        // Like pi-ai, drop thinking from other models: signatures only validate
        // for their own model, and replaying it as text reads as visible reply.
        if (block.type === "thinking") return [];
        if (block.type === "text") return [{ type: "text", text: block.text }];
        const id = nativeToolUseId(block.id);
        toolCallIds.set(block.id, id);
        const { thoughtSignature, ...toolCall } = block;
        return [{ ...toolCall, id }];
      }),
    };
  });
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
    .map((block) => ({ id: block.id, name: block.name, input: clone(block.arguments) as Record<string, unknown> }));
  return { text, toolCalls };
}

function isReplayCarrier(value: unknown): value is ReplayCarrier {
  if (!value || typeof value !== "object") return false;
  const carrier = value as Partial<ReplayCarrier>;
  return carrier.version === 1 && !!carrier.message && !!carrier.projection;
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
    if (value) return clone(value);
  }
  return undefined;
}

function projectionsEqual(left: AssistantProjection, right: AssistantProjection): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function imageBlock(block: ImageContent): Record<string, unknown> {
  return {
    type: "image",
    source: { type: "base64", media_type: block.mimeType, data: block.data },
  };
}

function userContent(content: string | (TextContent | ImageContent)[]): unknown[] {
  if (typeof content === "string") return content ? [{ type: "text", text: sanitizeSurrogates(content) }] : [];
  return content.map((block) =>
    block.type === "text" ? { type: "text", text: sanitizeSurrogates(block.text) } : imageBlock(block),
  );
}

function toolResultContent(message: ToolResultMessage): string | unknown[] {
  const hasImages = message.content.some((block) => block.type === "image");
  if (!hasImages) {
    return sanitizeSurrogates(
      message.content
        .filter((block): block is TextContent => block.type === "text")
        .map((block) => block.text)
        .join("\n"),
    );
  }
  return message.content.map((block) =>
    block.type === "text" ? { type: "text", text: sanitizeSurrogates(block.text) } : imageBlock(block),
  );
}

/** Native name of a Pi tool: Claude Code's own tools keep their name, the rest go through the inert MCP server. */
export function nativeToolName(name: string, claudeTools: ReadonlySet<string>): string {
  return claudeTools.has(name) ? name : `${TOOL_PREFIX}${name}`;
}

function canonicalAssistantContent(
  message: AssistantMessage,
  claudeTools: ReadonlySet<string> = new Set(),
): NativeContentBlock[] {
  const blocks: NativeContentBlock[] = [];
  for (const block of message.content) {
    // The advisor's status line is for display only (see ADVISOR_RUNNING in stream.ts).
    if (block.type === "text" && (block as { advisor?: unknown }).advisor === true) continue;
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
  return blocks.every((block) => block.type === "thinking" || block.type === "redacted_thinking") ? [] : blocks;
}

function replayedContent(message: AssistantMessage, claudeTools: ReadonlySet<string>): NativeContentBlock[] {
  const carrier = replayCarrier(message);
  if (carrier && projectionsEqual(assistantProjection(message), carrier.projection)) {
    return clone(carrier.message.content);
  }

  // A changed projection must not restore stale signed thinking. For messages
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
      blocks = [
        {
          type: "tool_result",
          tool_use_id: message.toolCallId,
          content: toolResultContent(message),
          is_error: message.isError,
        },
      ];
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
  names: Set<string>;
} {
  const names = new Set<string>();
  const manifest: ToolManifestEntry[] = [];
  const nativeTools: Array<Record<string, unknown>> = [];

  for (const tool of tools) {
    if (!/^[A-Za-z0-9_-]{1,50}$/u.test(tool.name) || names.has(tool.name)) {
      throw new Error("Claude Code tool names must be unique ASCII identifiers of at most 50 characters");
    }
    names.add(tool.name);
    const schema = normalizeInputSchema(tool.parameters);
    manifest.push({ name: tool.name, description: tool.description, inputSchema: schema });
    nativeTools.push({
      name: `${TOOL_PREFIX}${tool.name}`,
      description: tool.description,
      input_schema: schema,
    });
  }
  return { manifest, nativeTools, names };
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

/** The prompt section that carries the advisor guidance while the advisor is on. */
export const ADVISOR_SECTION = "claude_advisor";

function advisorSectionOn(message: Message | undefined): boolean | undefined {
  if (message?.role !== "system" || !message.sections || !(ADVISOR_SECTION in message.sections)) return undefined;
  return typeof message.sections[ADVISOR_SECTION] === "string";
}

/**
 * When the advisor was on in this transcript. Pi records a section that changes
 * mid-session as a system message patching just that section, at that point, so the
 * advisor's own tool reference can go there and keep the cached prefix before it.
 */
export function advisorTimeline(messages: Message[]): { fromStart: boolean; ever: boolean } {
  const fromStart = advisorSectionOn(getInitialSystemMessage(messages)) === true;
  return { fromStart, ever: fromStart || messages.some((message) => advisorSectionOn(message) === true) };
}

/**
 * Take the advisor's `tool_addition` / `tool_removal` references out of a plan, for a
 * request that goes without the advisor tool (see advisorForRequest): a reference to a
 * tool the request doesn't declare would be rejected.
 */
export function dropAdvisorReferences(plan: NativeTranscriptPlan): void {
  const isAdvisorReference = (block: Record<string, unknown>) =>
    (block.type === "tool_addition" || block.type === "tool_removal") &&
    (block.tool as { name?: unknown } | undefined)?.name === "advisor";
  plan.systemInjections = plan.systemInjections
    .map((injection) => ({ ...injection, content: injection.content.filter((block) => !isAdvisorReference(block)) }))
    .filter((injection) => injection.content.length > 0);
}

/**
 * Build Anthropic's cache-preserving native representation of transcript tool changes.
 * The placeholder keeps deferred-tool prompt scaffolding stable from the first request.
 * `claudeTools` names Claude Code's own tools, which keep their real names. With
 * `advisor` (the request declares the deferred advisor tool), the system message that
 * turns the advisor section on or off also adds or removes the advisor there.
 */
export function prepareNativeTranscript(
  messages: Message[],
  supported: boolean,
  claudeTools: ReadonlySet<string> = new Set(),
  advisor = false,
  cacheRetention: CacheRetention = "short",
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
  // The tool marker stays for every retention, "none" included (see relayCacheRetention).
  initialNative.at(-1)!.cache_control = cacheControlFor(relayCacheRetention(cacheRetention));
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

  let advisorOn = advisorSectionOn(initial) === true;
  for (let index = 1; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "system") {
      const blocks = nativeSystemBlocks(message, claudeTools);
      const on = advisorSectionOn(message);
      if (on !== undefined && on !== advisorOn) {
        if (advisor) blocks.push({ type: on ? "tool_addition" : "tool_removal", tool: { type: "tool_reference", name: "advisor" } });
        advisorOn = on;
      }
      if (blocks.length) pending.push(blocks);
    } else if (message.role === "assistant" && assistantContent(message).length > 0) {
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
    .filter((message) => assistantContent(message).length > 0)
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
 * tools from the inert MCP server.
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

export function makeReplayDiagnostic(
  message: NativeMessage,
  output: AssistantMessage,
  initialSystemMessages?: unknown[],
) {
  return {
    type: NATIVE_REPLAY_DIAGNOSTIC,
    timestamp: Date.now(),
    details: {
      carrier: {
        version: 1,
        message: clone(message),
        projection: assistantProjection(output),
        ...(initialSystemMessages ? { initialSystemMessages: clone(initialSystemMessages) } : {}),
      },
    },
  };
}
