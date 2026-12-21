import {
  calculateCost,
  collapseSystemMessages,
  createAssistantMessageEventStream,
  getDeclaredTools,
  getCurrentSystemPrompt,
  getCurrentTools,
  getInitialSystemMessage,
  getSystemMessageText,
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
import {
  ADVISOR_TOOL_BETA,
  buildAdvisorServerTool,
  FAST_MODE_BETA,
  getSessionOptions,
} from "./claude-session-options.ts";
import { nativeModel, resolveAdvisorModelId, supportsFastMode, supportsNativeToolChanges } from "./model-catalog.ts";
import type { AnthropicStreamEvent, NativeContentBlock, NativeMessage, NativeUsage } from "./native-types.ts";
import {
  buildExtraBody,
  getInitialSystemMessages,
  makeReplayDiagnostic,
  EFFORT_MESSAGES_BETA,
  normalizeInputSchema,
  NATIVE_TOOL_CHANGES_BETA,
  planEffortMessages,
  prepareFrames,
  THINKING_BINDING_BETA,
  prepareMessages,
  advisorTimeline,
  dropAdvisorReferences,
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
  advisor?: true;
}

/**
 * Anthropic's server-side advisor, shown as Claude Code 2.1.352 shows it (recorded
 * against a local server):
 *
 *   ⏺ Advising using Opus 5.5
 *     ⎿  ✔ Advisor has reviewed the conversation and will apply the feedback
 *
 * or `⎿  Advisor unavailable (overloaded)` on an error. The advice itself comes back
 * encrypted, so this is all Claude Code shows too. Pi has no content type for a tool
 * the server runs, and a tool call would make Pi's agent loop run it, so the advisor
 * is a text block marked `advisor: true`: the first line while it runs, the outcome
 * appended when the result arrives. Replay sends the native server_tool_use and
 * advisor_tool_result instead (see transcript.ts), so the model never sees this text.
 */
export const ADVISOR_REVIEWED = "✔ Advisor has reviewed the conversation and will apply the feedback";

/**
 * The advisor for a request whose tool list Pi sets (`tools`; undefined when Claude
 * Code's own list stands). The advisor is declared deferred, and Anthropic rejects a
 * request whose tools are all deferred ("At least one tool must have
 * defer_loading=false"), so it needs a loaded tool beside it. A request with no tools of
 * its own, such as Pi's compaction summary, goes without it.
 */
export function advisorForRequest<T>(advisor: T | undefined, tools: unknown): T | undefined {
  if (!Array.isArray(tools)) return advisor;
  const loaded = tools.some(
    (tool) => !!tool && typeof tool === "object" && (tool as { defer_loading?: unknown }).defer_loading !== true,
  );
  return loaded ? advisor : undefined;
}

/** "Opus 5.5" for `claude-opus-5-5`, as Claude Code names the advisor model. */
export function advisorModelName(modelId: string | undefined): string | undefined {
  const match = modelId && /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:$|[-@])/u.exec(modelId);
  if (!match) return undefined;
  const family = match[1]!.charAt(0).toUpperCase() + match[1]!.slice(1);
  return `${family} ${match[2]}${match[3] ? `.${match[3]}` : ""}`;
}

export function advisorRunning(modelName?: string): string {
  return modelName ? `Advising using ${modelName}` : "Advising";
}

export function advisorOutcome(result: unknown): string {
  const content = (result as { content?: unknown } | undefined)?.content;
  const record = content && typeof content === "object" ? (content as Record<string, unknown>) : undefined;
  if (record?.type === "advisor_tool_result_error") {
    const code = typeof record.error_code === "string" && record.error_code ? record.error_code : "unknown";
    return `Advisor unavailable (${code})`;
  }
  return ADVISOR_REVIEWED;
}

/** Appended to the running line; a Markdown hard break keeps it on its own line. */
function advisorOutcomeLine(result: unknown): string {
  return `  \n⎿  ${advisorOutcome(result)}`;
}

function isAdvisorCall(block: NativeContentBlock): block is Extract<NativeContentBlock, { type: "server_tool_use" }> {
  return block.type === "server_tool_use" && block.name === "advisor";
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
function piToolName(nativeName: string): string {
  return nativeName.startsWith(TOOL_PREFIX) ? nativeName.slice(TOOL_PREFIX.length) : nativeName;
}

function nativeContent(content: NativeContentBlock[], advisorName?: string): AssistantMessage["content"] {
  const converted: AssistantMessage["content"] = [];
  const advisors = new Map<string, { type: "text"; text: string; advisor: true }>();
  for (const block of content) {
    if (isAdvisorCall(block)) {
      const shown = { type: "text" as const, text: advisorRunning(advisorName), advisor: true as const };
      advisors.set(block.id, shown);
      converted.push(shown);
    } else if (block.type === "advisor_tool_result") {
      const shown = advisors.get(block.tool_use_id);
      if (shown) shown.text += advisorOutcomeLine(block);
      else converted.push({ type: "text", text: advisorRunning(advisorName) + advisorOutcomeLine(block), advisor: true } as never);
    } else if (block.type === "text") {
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
      converted.push({ type: "toolCall", id: block.id, name: piToolName(block.name), arguments: block.input as never });
    }
  }
  return converted;
}

class EventTranslator {
  private readonly nativeToContent = new Map<number, number>();
  /** Advisor calls still running, by server tool id: their text ends when the result arrives. */
  private readonly runningAdvisors = new Map<string, number>();
  private sawContentEvent = false;

  constructor(
    private readonly model: Model<any>,
    private readonly output: AssistantMessage,
    private readonly stream: AssistantMessageEventStream,
    /** Claude Code's name for the session's advisor model ("Opus 5.5"), when one is set. */
    private readonly advisorName?: string,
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
  ): void {
    const authoritative = nativeContent(message.content, this.advisorName);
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
      makeReplayDiagnostic(message, this.output, initialSystemMessages) as never,
    ];
  }

  private startBlock(nativeIndex: number, native: NativeContentBlock): void {
    this.sawContentEvent = true;
    if (native.type === "advisor_tool_result") {
      this.finishAdvisor(native);
      return;
    }
    const contentIndex = this.output.content.length;
    if (isAdvisorCall(native)) {
      this.nativeToContent.set(nativeIndex, contentIndex);
      this.runningAdvisors.set(native.id, contentIndex);
      const running = advisorRunning(this.advisorName);
      this.output.content.push({ type: "text", text: running, advisor: true, nativeIndex } as IndexedText);
      this.stream.push({ type: "text_start", contentIndex, partial: this.output });
      this.stream.push({ type: "text_delta", contentIndex, delta: running, partial: this.output });
      return;
    }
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
        name: piToolName(native.name),
        arguments: (native.input ?? {}) as ToolCall["arguments"],
        nativeIndex,
        partialJson: "",
      } as IndexedToolCall);
      this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
    }
  }

  /** The advisor's result appends Claude Code's outcome line under "Advising using …" and ends the block. */
  private finishAdvisor(native: Extract<NativeContentBlock, { type: "advisor_tool_result" }>): void {
    const line = advisorOutcomeLine(native);
    const running = this.runningAdvisors.get(native.tool_use_id);
    if (running === undefined) {
      const contentIndex = this.output.content.length;
      const text = advisorRunning(this.advisorName) + line;
      this.output.content.push({ type: "text", text, advisor: true } as IndexedText);
      this.stream.push({ type: "text_start", contentIndex, partial: this.output });
      this.stream.push({ type: "text_delta", contentIndex, delta: text, partial: this.output });
      this.stream.push({ type: "text_end", contentIndex, content: text, partial: this.output });
      return;
    }
    this.runningAdvisors.delete(native.tool_use_id);
    const block = this.output.content[running] as IndexedText;
    block.text += line;
    this.stream.push({ type: "text_delta", contentIndex: running, delta: line, partial: this.output });
    this.stream.push({ type: "text_end", contentIndex: running, content: block.text, partial: this.output });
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
      block.arguments = parseArguments(block.partialJson, block.arguments);
      this.stream.push({ type: "toolcall_delta", contentIndex, delta: delta.partial_json, partial: this.output });
    }
  }

  private stopBlock(nativeIndex: number): void {
    const contentIndex = this.nativeToContent.get(nativeIndex);
    if (contentIndex === undefined) return;
    const block = this.output.content[contentIndex] as IndexedBlock | undefined;
    if (!block) return;
    delete (block as Partial<IndexedBlock>).nativeIndex;
    // A running advisor's block stays open until its result arrives.
    if (block.type === "text" && (block as IndexedText).advisor && [...this.runningAdvisors.values()].includes(contentIndex)) return;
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
      // In Pi's own tool list the advisor stays declared once it has been on, so the
      // system message that later turns it off can remove it, and the prefix holds.
      const advisorHistory = advisorTimeline(context.messages);
      const nativeAdvisor = sessionOpts.advisorModel ?? (advisorHistory.ever ? sessionOpts.lastAdvisorModel : undefined);
      const cacheRetention = resolveCacheRetention(options?.cacheRetention, options?.env);
      const nativeTranscript = declaredClaudeTools.every(hasCapturedDefinition)
        ? prepareNativeTranscript(
            context.messages,
            supportsNativeToolChanges(model.id),
            new Set(declaredClaudeTools.map((tool) => tool.name)),
            !!nativeAdvisor,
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
      const initialSystem = getInitialSystemMessage(transcript.messages);
      const systemPrompt = nativeTranscript
        ? initialSystem
          ? getSystemMessageText(initialSystem)
          : ""
        : getCurrentSystemPrompt(transcript.messages);
      const tools = getCurrentTools(transcript.messages);
      const keepThinking = settingOn(KEEP_THINKING_ENV, true);
      const frames = prepareFrames(transcript.messages, replayNames, keepThinking);
      const initialSystemMessages = getInitialSystemMessages(transcript.messages);
      const preparedTools = prepareTools(tools.filter((tool) => !isClaudeCodeTool(tool)));
      const fastMode = sessionOpts.fastMode && supportsFastMode(model.id);
      const effortPlan = planEffortMessages(model, transcript.messages, options);
      const extraBody = buildExtraBody(
        model.id,
        nativeTranscript?.requestTools ?? (claudeTools.length ? undefined : preparedTools.nativeTools),
        options,
        effortPlan,
      );
      const advisorModel = advisorForRequest(
        nativeTranscript ? nativeAdvisor : sessionOpts.advisorModel,
        extraBody.tools,
      );
      // The plan placed the advisor's references for a request that declares it.
      if (nativeTranscript && nativeAdvisor && !advisorModel) dropAdvisorReferences(nativeTranscript);
      if (fastMode) extraBody.speed = "fast";
      const injectAdvisorInExtraBody = !!advisorModel && Array.isArray(extraBody.tools);
      if (injectAdvisorInExtraBody) {
        const hasAdvisor = (extraBody.tools as unknown[]).some(
          (t) => t && typeof t === "object" && (t as { name?: unknown }).name === "advisor",
        );
        if (!hasAdvisor) extraBody.tools = [...(extraBody.tools as unknown[]), buildAdvisorServerTool(advisorModel)];
      }
      // Where the request loads the deferred advisor from its first system message: when
      // it was on from the first turn (later changes are placed by prepareNativeTranscript),
      // or always when the transcript's system messages are collapsed into one.
      const advisorAtStart =
        injectAdvisorInExtraBody &&
        (!nativeTranscript || advisorHistory.fromStart || (!!sessionOpts.advisorModel && !advisorHistory.ever));
      const betas = [
        ...(nativeTranscript ? [NATIVE_TOOL_CHANGES_BETA] : []),
        ...(effortPlan ? [EFFORT_MESSAGES_BETA, THINKING_BINDING_BETA] : []),
        ...(fastMode ? [FAST_MODE_BETA] : []),
        ...(advisorModel ? [ADVISOR_TOOL_BETA] : []),
      ];
      const translator = new EventTranslator(
        model,
        output,
        stream,
        advisorModel ? advisorModelName(resolveAdvisorModelId(advisorModel)) : undefined,
      );

      stream.push({ type: "start", partial: output });
      const response = await runClaudeRequest({
        model: nativeModel(model.id),
        cwd: process.cwd(),
        frames,
        systemPrompt,
        manifest: preparedTools.manifest,
        extraBody,
        claudeTools,
        claudeToolDefinitions,
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
        env: options?.env,
        initialSystemMessages,
        nativeSystemInjections: nativeTranscript?.systemInjections,
        betas: betas.length ? betas : undefined,
        effortPlan,
        fastMode,
        // When extraBody.tools carries advisor_20260301 directly, leave advisorModel out of
        // workerSettings so Claude Code doesn't duplicate the # Advisor Tool section Pi adds.
        ...(advisorModel && !injectAdvisorInExtraBody ? { advisorModel } : {}),
        advisorAtStart,
        keepThinking,
        cacheRetention,
        // A warm process continues the session's conversation. Without caching, or for a
        // request that must not continue it (Pi's cache warming replays the last request
        // with `maxTokens: 1`), use a one-shot process and leave the warm one alone.
        // "none" still keeps Claude Code's cache markers on the wire (relayCacheRetention).
        sessionId: cacheRetention === "none" || disablesContinuation(options) ? undefined : options?.sessionId,
        onEvent: (event) => translator.event(event),
      });
      translator.finish(response.message, response.usage, response.initialSystemMessages);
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
