import {
  calculateCost,
  collapseSystemMessages,
  createAssistantMessageEventStream,
  getDeclaredTools,
  getCurrentTools,
  getInitialSystemMessage,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
  type ThinkingContent,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { describeUsageCreditsRejection } from "./billing.ts";
import { hasCapturedDefinition, isClaudeCodeTool } from "./claude-tools/names.ts";
import { resolveCacheRetention } from "./cache-retention.ts";
import { runClaudeRequest } from "./claude-cli.ts";
import { takeCommandTurn } from "./command-reply.ts";
import { settingOn } from "./env.ts";
import { FAST_MODE_BETA, fastModePaid, getSessionOptions } from "./claude-session-options.ts";
import { refreshRequest, rememberRequest } from "./last-request.ts";
import { modelRoute, supportsFastMode, supportsNativeToolChanges } from "./model-catalog.ts";
import type { AnthropicStreamEvent, NativeContentBlock, NativeMessage, NativeUsage } from "./native-types.ts";
import { layoutSystemPrompt } from "./system-prompt.ts";
import {
  buildExtraBody,
  getDateReminders,
  getInitialSystemMessages,
  getReminders,
  hasRecentInitialSystemMessages,
  makeReplayDiagnostic,
  EFFORT_MESSAGES_BETA,
  normalizeInputSchema,
  NATIVE_TOOL_CHANGES_BETA,
  planEffortMessages,
  prepareFrames,
  THINKING_BINDING_BETA,
  prepareMessages,
  prepareNativeTranscript,
  prepareTools,
  TOOL_PREFIX,
} from "./transcript.ts";

/**
 * Earlier turns are replayed with their thinking, as Claude Code does with the turns it
 * holds and as Anthropic recommends: dropping it loses that reasoning. Warm and fresh
 * workers then send the same prefix. `PI_CLAUDE_CODE_KEEP_THINKING=0` drops replayed
 * thinking everywhere instead, which also keeps the prefixes equal and reads less input.
 */
export const KEEP_THINKING_ENV = "PI_CLAUDE_CODE_KEEP_THINKING";

interface IndexedText {
  type: "text";
  text: string;
  nativeIndex: number;
}

interface IndexedThinking extends ThinkingContent {
  nativeIndex: number;
}

interface IndexedToolCall extends ToolCall {
  nativeIndex: number;
  partialJson: string;
}

type IndexedBlock = IndexedText | IndexedThinking | IndexedToolCall;

function emptyUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function mapStopReason(reason: string | null | undefined): {
  stopReason: StopReason;
  errorMessage?: string;
} {
  switch (reason) {
    case "end_turn":
    case "pause_turn":
    case "stop_sequence":
      return { stopReason: "stop" };
    case "max_tokens":
    case "model_context_window_exceeded":
      return { stopReason: "length" };
    case "tool_use":
      return { stopReason: "toolUse" };
    case "refusal":
      return { stopReason: "error", errorMessage: "The model refused to complete the request" };
    case "sensitive":
      return { stopReason: "error", errorMessage: "Provider stopped with: sensitive" };
    default:
      return { stopReason: "error", errorMessage: `Unhandled Claude Code stop reason: ${reason ?? "missing"}` };
  }
}

function parseArguments(raw: string, fallback: ToolCall["arguments"]): ToolCall["arguments"] {
  if (!raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ToolCall["arguments"]) : fallback;
  } catch {
    return fallback;
  }
}

/** Follows streamed JSON piece by piece to tell when its outermost object or array is closed. */
export class JsonProgress {
  private depth = 0;
  private inString = false;
  private escaped = false;
  private opened = false;

  /** Whether the JSON is closed after this piece. Each character is read once. */
  closes(piece: string): boolean {
    for (let index = 0; index < piece.length; index++) {
      const code = piece.charCodeAt(index);
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (code === 0x5c) this.escaped = true;
        else if (code === 0x22) this.inString = false;
      } else if (code === 0x22) this.inString = true;
      else if (code === 0x7b || code === 0x5b) {
        this.depth += 1;
        this.opened = true;
      } else if (code === 0x7d || code === 0x5d) this.depth -= 1;
    }
    return this.opened && this.depth <= 0 && !this.inString;
  }
}

function updateUsage(output: AssistantMessage, model: Model<any>, usage: Partial<NativeUsage> | undefined): void {
  if (!usage) return;
  if (typeof usage.input_tokens === "number") output.usage.input = usage.input_tokens;
  if (typeof usage.output_tokens === "number") output.usage.output = usage.output_tokens;
  if (typeof usage.cache_read_input_tokens === "number") output.usage.cacheRead = usage.cache_read_input_tokens;
  if (typeof usage.cache_creation_input_tokens === "number") output.usage.cacheWrite = usage.cache_creation_input_tokens;
  const oneHour = usage.cache_creation?.ephemeral_1h_input_tokens;
  if (typeof oneHour === "number") output.usage.cacheWrite1h = oneHour;
  const thinking = usage.output_tokens_details?.thinking_tokens;
  if (typeof thinking === "number") output.usage.reasoning = thinking;
  output.usage.totalTokens =
    output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
  calculateCost(model, output.usage);
}

function comparableContent(content: AssistantMessage["content"]): unknown[] {
  return content.map((block) => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "thinking") {
      return {
        type: "thinking",
        thinking: block.thinking,
        thinkingSignature: block.thinkingSignature,
        redacted: block.redacted,
      };
    }
    return { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments };
  });
}

// Claude can name a tool that Pi never declared. Pi's agent loop answers that
// with a "not found" tool result the model can recover from, so the name passes
// through rather than failing the turn.
function piToolName(nativeName: string, piNames: ReadonlyMap<string, string>): string {
  if (!nativeName.startsWith(TOOL_PREFIX)) return nativeName;
  const wireName = nativeName.slice(TOOL_PREFIX.length);
  return piNames.get(wireName) ?? wireName;
}

function nativeContent(
  content: NativeContentBlock[],
  piNames: ReadonlyMap<string, string>,
): AssistantMessage["content"] {
  const converted: AssistantMessage["content"] = [];
  for (const block of content) {
    if (block.type === "text") {
      converted.push({ type: "text", text: block.text });
    } else if (block.type === "thinking") {
      converted.push({
        type: "thinking",
        thinking: block.thinking,
        thinkingSignature: block.signature,
      });
    } else if (block.type === "redacted_thinking") {
      converted.push({
        type: "thinking",
        thinking: "[Reasoning redacted]",
        thinkingSignature: block.data,
        redacted: true,
      });
    } else if (block.type === "tool_use") {
      const name = piToolName(block.name, piNames);
      converted.push({ type: "toolCall", id: block.id, name, arguments: block.input as never });
    }
  }
  return converted;
}

class EventTranslator {
  private readonly nativeToContent = new Map<number, number>();
  private readonly argumentProgress = new Map<number, JsonProgress>();
  private sawContentEvent = false;

  constructor(
    private readonly model: Model<any>,
    private readonly output: AssistantMessage,
    private readonly stream: AssistantMessageEventStream,
    private readonly piNames: ReadonlyMap<string, string>,
  ) {}

  event(event: AnthropicStreamEvent): void {
    switch (event.type) {
      case "message_start":
        if (event.message.id) this.output.responseId = event.message.id;
        updateUsage(this.output, this.model, event.message.usage);
        break;
      case "content_block_start":
        this.startBlock(event.index, event.content_block);
        break;
      case "content_block_delta":
        this.delta(event.index, event.delta);
        break;
      case "content_block_stop":
        this.stopBlock(event.index);
        break;
      case "message_delta": {
        if (event.delta.stop_reason) {
          this.output.rawStopReason = event.delta.stop_reason;
          const mapped = mapStopReason(event.delta.stop_reason);
          this.output.stopReason = mapped.stopReason;
          this.output.errorMessage = mapped.errorMessage;
        }
        updateUsage(this.output, this.model, event.usage);
        break;
      }
    }
  }

  finish(
    message: NativeMessage,
    usage: NativeUsage,
    initialSystemMessages?: unknown[],
    dateReminder?: string,
    reminders?: unknown[],
  ): void {
    const authoritative = nativeContent(message.content, this.piNames);
    if (!this.sawContentEvent) {
      this.emitComplete(authoritative);
    } else if (JSON.stringify(comparableContent(this.output.content)) !== JSON.stringify(comparableContent(authoritative))) {
      throw new Error("Claude Code final response differs from its incremental stream");
    }

    if (message.id) this.output.responseId = message.id;
    updateUsage(this.output, this.model, usage);
    this.output.rawStopReason = message.stop_reason ?? undefined;
    const mapped = mapStopReason(message.stop_reason);
    this.output.stopReason = mapped.stopReason;
    this.output.errorMessage = mapped.errorMessage;
    this.output.diagnostics = [
      ...(this.output.diagnostics ?? []),
      makeReplayDiagnostic(message, this.output, initialSystemMessages, dateReminder, reminders) as never,
    ];
  }

  private startBlock(nativeIndex: number, native: NativeContentBlock): void {
    this.sawContentEvent = true;
    const contentIndex = this.output.content.length;
    this.nativeToContent.set(nativeIndex, contentIndex);
    if (native.type === "text") {
      this.output.content.push({ type: "text", text: native.text ?? "", nativeIndex } as IndexedText);
      this.stream.push({ type: "text_start", contentIndex, partial: this.output });
    } else if (native.type === "thinking") {
      this.output.content.push({
        type: "thinking",
        thinking: native.thinking ?? "",
        thinkingSignature: native.signature ?? "",
        nativeIndex,
      } as IndexedThinking);
      this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
    } else if (native.type === "redacted_thinking") {
      this.output.content.push({
        type: "thinking",
        thinking: "[Reasoning redacted]",
        thinkingSignature: native.data,
        redacted: true,
        nativeIndex,
      } as IndexedThinking);
      this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
    } else if (native.type === "tool_use") {
      this.output.content.push({
        type: "toolCall",
        id: native.id,
        name: piToolName(native.name, this.piNames),
        arguments: (native.input ?? {}) as ToolCall["arguments"],
        nativeIndex,
        partialJson: "",
      } as IndexedToolCall);
      this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
    }
  }

  private delta(nativeIndex: number, delta: Extract<AnthropicStreamEvent, { type: "content_block_delta" }>["delta"]): void {
    const contentIndex = this.nativeToContent.get(nativeIndex);
    if (contentIndex === undefined) return;
    const block = this.output.content[contentIndex] as IndexedBlock | undefined;
    if (!block) return;

    if (delta.type === "text_delta" && block.type === "text") {
      block.text += delta.text;
      this.stream.push({ type: "text_delta", contentIndex, delta: delta.text, partial: this.output });
    } else if (delta.type === "thinking_delta" && block.type === "thinking") {
      block.thinking += delta.thinking;
      this.stream.push({ type: "thinking_delta", contentIndex, delta: delta.thinking, partial: this.output });
    } else if (delta.type === "signature_delta" && block.type === "thinking") {
      block.thinkingSignature = (block.thinkingSignature ?? "") + delta.signature;
    } else if (delta.type === "input_json_delta" && block.type === "toolCall") {
      block.partialJson += delta.partial_json;
      // Parsing on every delta rescans everything so far: over a second of CPU for a
      // 200 KB Write. Until the object closes there is nothing to parse.
      if (this.argumentsProgress(contentIndex).closes(delta.partial_json)) {
        block.arguments = parseArguments(block.partialJson, block.arguments);
      }
      this.stream.push({ type: "toolcall_delta", contentIndex, delta: delta.partial_json, partial: this.output });
    }
  }

  private argumentsProgress(contentIndex: number): JsonProgress {
    let progress = this.argumentProgress.get(contentIndex);
    if (!progress) this.argumentProgress.set(contentIndex, (progress = new JsonProgress()));
    return progress;
  }

  private stopBlock(nativeIndex: number): void {
    const contentIndex = this.nativeToContent.get(nativeIndex);
    if (contentIndex === undefined) return;
    const block = this.output.content[contentIndex] as IndexedBlock | undefined;
    if (!block) return;
    delete (block as Partial<IndexedBlock>).nativeIndex;
    if (block.type === "text") {
      this.stream.push({ type: "text_end", contentIndex, content: block.text, partial: this.output });
    } else if (block.type === "thinking") {
      this.stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: this.output });
    } else {
      block.arguments = parseArguments(block.partialJson, block.arguments);
      delete (block as Partial<IndexedToolCall>).partialJson;
      this.stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: this.output });
    }
  }

  private emitComplete(content: AssistantMessage["content"]): void {
    for (const source of content) {
      const contentIndex = this.output.content.length;
      if (source.type === "text") {
        this.output.content.push({ ...source });
        this.stream.push({ type: "text_start", contentIndex, partial: this.output });
        if (source.text) this.stream.push({ type: "text_delta", contentIndex, delta: source.text, partial: this.output });
        this.stream.push({ type: "text_end", contentIndex, content: source.text, partial: this.output });
      } else if (source.type === "thinking") {
        this.output.content.push({ ...source });
        this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
        if (source.thinking && !source.redacted) {
          this.stream.push({ type: "thinking_delta", contentIndex, delta: source.thinking, partial: this.output });
        }
        this.stream.push({ type: "thinking_end", contentIndex, content: source.thinking, partial: this.output });
      } else {
        this.output.content.push({ ...source });
        this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
        const json = JSON.stringify(source.arguments);
        if (json) this.stream.push({ type: "toolcall_delta", contentIndex, delta: json, partial: this.output });
        this.stream.push({ type: "toolcall_end", contentIndex, toolCall: source, partial: this.output });
      }
    }
  }
}

export function normalizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const usageCredits = describeUsageCreditsRejection(message);
  if (usageCredits) return usageCredits;
  if (/prompt is too long|context(?:_| )length|context window exceeded|too many input tokens/iu.test(message)) {
    return `context_length_exceeded: ${message}`;
  }
  return message;
}

/**
 * Pi's `disableContinuation` (newer pi-ai `StreamOptions`): the request must not continue
 * or replace the conversation's provider-side state.
 */
function disablesContinuation(options: SimpleStreamOptions | undefined): boolean {
  return (options as { disableContinuation?: boolean } | undefined)?.disableContinuation === true;
}

export function streamClaudeCode(
  model: Model<any>,
  sourceContext: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "pending",
    timestamp: Date.now(),
  };

  void (async () => {
    try {
      // A typed command answers its own turn without a request (see command-reply.ts):
      // first with the tool call that runs it, then with its result. Cache warming
      // replays a request and must not answer or consume the session's pending commands.
      const commandTurn = disablesContinuation(options)
        ? undefined
        : takeCommandTurn(options?.sessionId, sourceContext.messages);
      if (commandTurn) {
        stream.push({ type: "start", partial: output });
        if ("reply" in commandTurn) {
          output.content.push({ type: "text", text: commandTurn.reply });
          stream.push({ type: "text_start", contentIndex: 0, partial: output });
          stream.push({ type: "text_delta", contentIndex: 0, delta: commandTurn.reply, partial: output });
          stream.push({ type: "text_end", contentIndex: 0, content: commandTurn.reply, partial: output });
          output.stopReason = "stop";
        } else {
          for (const call of commandTurn.toolCalls) {
            const toolCall: ToolCall = { type: "toolCall", id: call.id, name: call.name, arguments: call.arguments };
            const contentIndex = output.content.push(toolCall) - 1;
            stream.push({ type: "toolcall_start", contentIndex, partial: output });
            stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(call.arguments), partial: output });
            stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
          }
          output.stopReason = "toolUse";
        }
        stream.push({ type: "done", reason: output.stopReason, message: output });
        stream.end();
        return;
      }
      const context = { ...sourceContext, messages: prepareMessages(sourceContext.messages, model) };
      // Claude Code mode: Claude Code's own tools (Read, Bash, ...) keep their real names.
      // When Pi's tools carry the definitions captured from Claude Code, Pi's full tool
      // list replaces Claude Code's, so tools added later (tool_search, MCP servers) and
      // prompt changes go in as native mid-conversation changes and keep the cache.
      // Otherwise the request keeps Claude Code's own tool list and definitions.
      const claudeToolEntries = getCurrentTools(context.messages).filter(isClaudeCodeTool);
      const claudeTools = claudeToolEntries.map((tool) => tool.name);
      const declaredClaudeTools = getDeclaredTools(context.messages).filter(isClaudeCodeTool);
      const sessionOpts = getSessionOptions(options?.sessionId);
      const cacheRetention = resolveCacheRetention(options?.cacheRetention, options?.env);
      const nativeTranscript = declaredClaudeTools.every(hasCapturedDefinition)
        ? prepareNativeTranscript(
            context.messages,
            supportsNativeToolChanges(model.id),
            new Set(declaredClaudeTools.map((tool) => tool.name)),
            cacheRetention,
          )
        : undefined;
      const claudeToolDefinitions = nativeTranscript
        ? []
        : claudeToolEntries.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: normalizeInputSchema(tool.parameters),
          }));
      const replayNames = new Set(
        nativeTranscript ? declaredClaudeTools.map((tool) => tool.name) : claudeTools,
      );
      const transcript = nativeTranscript ? context : collapseSystemMessages(context);
      const systemPrompt = layoutSystemPrompt(getInitialSystemMessage(transcript.messages));
      const tools = getCurrentTools(transcript.messages);
      const keepThinking = settingOn(KEEP_THINKING_ENV, true);
      const frames = prepareFrames(transcript.messages, replayNames, keepThinking);
      const initialSystemMessages = getInitialSystemMessages(transcript.messages);
      const preparedTools = prepareTools(tools.filter((tool) => !isClaudeCodeTool(tool)));
      const fastMode = sessionOpts.fastMode && supportsFastMode(model.id) && fastModePaid({ ...process.env, ...options?.env });
      const effortPlan = planEffortMessages(model, transcript.messages, options);
      const extraBody = buildExtraBody(
        model.id,
        nativeTranscript?.requestTools ?? (claudeTools.length ? undefined : preparedTools.nativeTools),
        options,
        effortPlan,
      );
      if (fastMode) extraBody.speed = "fast";
      const betas = [
        ...(nativeTranscript ? [NATIVE_TOOL_CHANGES_BETA] : []),
        ...(effortPlan ? [EFFORT_MESSAGES_BETA, THINKING_BINDING_BETA] : []),
        ...(fastMode ? [FAST_MODE_BETA] : []),
      ];
      const translator = new EventTranslator(model, output, stream, preparedTools.piNames);

      stream.push({ type: "start", partial: output });
      const response = await runClaudeRequest({
        model: modelRoute(model),
        cwd: process.cwd(),
        frames,
        systemPrompt: systemPrompt.text,
        sessionPrompt: systemPrompt.sessionPart,
        manifest: preparedTools.manifest,
        extraBody,
        claudeTools,
        claudeToolDefinitions,
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
        env: options?.env,
        initialSystemMessages,
        dateReminders: getDateReminders(transcript.messages),
        reminders: getReminders(transcript.messages),
        nativeSystemInjections: nativeTranscript?.systemInjections,
        betas: betas.length ? betas : undefined,
        effortPlan,
        fastMode,
        keepThinking,
        cacheRetention,
        // A warm process continues the session's conversation. Without caching, or for a
        // request that must not continue it (Pi's cache warming replays the last request
        // with `maxTokens: 1`), use a one-shot process and leave the warm one alone.
        // "none" still keeps Claude Code's cache markers on the wire (relayCacheControl).
        sessionId: cacheRetention === "none" || disablesContinuation(options) ? undefined : options?.sessionId,
        onEvent: (event) => translator.event(event),
      });
      translator.finish(
        response.message,
        response.usage,
        hasRecentInitialSystemMessages(context.messages) ? undefined : response.initialSystemMessages,
        response.dateReminder,
        response.reminders,
      );
      output.providerThinkingLevel = options?.reasoning;
      output.diagnostics = [
        ...(output.diagnostics ?? []),
        {
          type: "claude-code.turn-relay",
          timestamp: Date.now(),
          details: response.relay as never,
        },
        ...(response.rateLimit
          ? [
              {
                type: "claude-code.rate-limit",
                timestamp: Date.now(),
                details: response.rateLimit as never,
              },
            ]
          : []),
      ];

      if (output.stopReason === "error" || output.stopReason === "aborted" || output.stopReason === "pending") {
        throw new Error(output.errorMessage || `Claude Code ended with ${output.stopReason}`);
      }
      // What the next compaction can read from the cache (cached-compaction.ts).
      if (disablesContinuation(options)) refreshRequest(options?.sessionId, output.timestamp);
      else if (options && cacheRetention !== "none") rememberRequest({ model, context: sourceContext, options, answer: output, cachedAt: output.timestamp });
      stream.push({ type: "done", reason: output.stopReason, message: output });
      stream.end();
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = normalizeError(error);
      for (const block of output.content) {
        delete (block as Partial<IndexedBlock>).nativeIndex;
        delete (block as Partial<IndexedToolCall>).partialJson;
      }
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
}
