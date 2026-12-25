import { dirname, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionServices,
  type FileEntry,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { subagentCacheTtl } from "../cache-retention.ts";
import { clearSessionOptions } from "../claude-session-options.ts";
import { createClaudeCodeExtension } from "../index.ts";
import { forgetRequest } from "../last-request.ts";
import { getSharedClaudeCodeProvider } from "../provider.ts";
import { SUBAGENT_INTERIM_ENTRY } from "./background.ts";
import {
  announceBackgroundEvent,
  clearSubagentConfig,
  disposeSessionState,
  openLog,
  registerSubagentConfig,
  type FrozenPromptSnapshot,
  type SubagentStructuredOutputState,
} from "./state.ts";
import {
  createStructuredOutputTool,
  STRUCTURED_OUTPUT_TOOL,
  structuredOutputRetries,
} from "./structured-output.ts";
import { isAttended, subagentDepth } from "./subagent-env.ts";
import { loadIsolated, subagentExtensionOptions, subagentExtensionOrder } from "./subagent-extensions.ts";
import { coordinatorText } from "./subagent-inbox.ts";
import type { SubagentResult, SubagentRunInput } from "./agents.ts";
import {
  expandDisallowedTools,
  NO_SUBAGENT_OUTPUT,
  stallTimeoutMs,
  StructuredOutputError,
  withheldTools,
} from "./agents.ts";

const BASE_SERVICES_TTL_MS = 60_000;
const MAX_CACHED_CWD_SERVICES = 16;
/** Time the extensions of a finished subagent get to close what they opened, such as MCP servers. */
const SHUTDOWN_GRACE_MS = 5_000;

type BaseServices = AgentSessionServices & { extensionOrder: string[] };

let sharedModelRuntime: Promise<ModelRuntime> | undefined;
const baseServicesByRuntime = new WeakMap<ModelRuntime, Map<string, { services: BaseServices; createdAt: number }>>();
const baseServicesPendingByRuntime = new WeakMap<ModelRuntime, Map<string, Promise<BaseServices>>>();
let defaultRuntimeServicesMap: Map<string, { services: BaseServices; createdAt: number }> | undefined;

async function getSharedModelRuntime(): Promise<ModelRuntime> {
  if (!sharedModelRuntime) {
    sharedModelRuntime = (async () => {
      const runtime = await ModelRuntime.create({ allowModelNetwork: false });
      runtime.registerNativeProvider(getSharedClaudeCodeProvider());
      await runtime.refresh({ allowNetwork: false });
      return runtime;
    })().catch((error) => {
      sharedModelRuntime = undefined;
      throw error;
    });
  }
  return sharedModelRuntime;
}

async function getBaseServices(cwd: string, projectTrusted: boolean, customModelRuntime?: ModelRuntime): Promise<BaseServices> {
  const resolvedCwd = resolve(cwd);
  const key = `${projectTrusted ? "trusted" : "untrusted"}:${resolvedCwd}`;
  const modelRuntime = customModelRuntime ?? (await getSharedModelRuntime());
  let cache = baseServicesByRuntime.get(modelRuntime);
  if (!cache) {
    cache = new Map();
    baseServicesByRuntime.set(modelRuntime, cache);
    if (!customModelRuntime) defaultRuntimeServicesMap = cache;
  }
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && now - cached.createdAt < BASE_SERVICES_TTL_MS) {
    return cached.services;
  }
  let pendingMap = baseServicesPendingByRuntime.get(modelRuntime);
  if (!pendingMap) {
    pendingMap = new Map();
    baseServicesPendingByRuntime.set(modelRuntime, pendingMap);
  }
  let pending = pendingMap.get(key);
  if (!pending) {
    const agentDir = getAgentDir();
    // Without a value Pi trusts every project, and would run what the repository brings along.
    const settingsManager = SettingsManager.create(resolvedCwd, agentDir, { projectTrusted });
    pending = createAgentSessionServices({
      cwd: resolvedCwd,
      agentDir,
      settingsManager,
      modelRuntime,
      resourceLoaderOptions: {
        noExtensions: true,
        noThemes: true,
        noPromptTemplates: true,
        disabledBuiltinExtensions: ["mcp"],
      },
    })
      .then(async (base) => {
        const services = { ...base, extensionOrder: await subagentExtensionOrder({ cwd: resolvedCwd, agentDir, settingsManager }) };
        if (cache.size >= MAX_CACHED_CWD_SERVICES) {
          const oldest = [...cache.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
          if (oldest) cache.delete(oldest[0]);
        }
        cache.set(key, { services, createdAt: Date.now() });
        return services;
      })
      .finally(() => {
        pendingMap.delete(key);
      });
    pendingMap.set(key, pending);
  }
  return pending;
}

/** Dispose cached in-process subagent services (used by tests and clean shutdown). */
export async function disposeInProcessSubagentServices(): Promise<void> {
  defaultRuntimeServicesMap?.clear();
  defaultRuntimeServicesMap = undefined;
  const pendingRuntime = sharedModelRuntime;
  sharedModelRuntime = undefined;
  if (pendingRuntime) {
    await pendingRuntime.then((rt) => rt.dispose()).catch(() => undefined);
  }
}

function resolveModelObject(
  modelSpec: string | undefined,
  modelRuntime: ModelRuntime,
  explicitModel?: Model<any>,
): Model<any> | undefined {
  if (explicitModel) return explicitModel;
  if (!modelSpec) return undefined;
  const slash = modelSpec.indexOf("/");
  if (slash > 0) {
    const provider = modelSpec.slice(0, slash);
    const id = modelSpec.slice(slash + 1);
    const exact = modelRuntime.getModel(provider, id);
    if (exact) return exact;
    return modelRuntime.getModels(provider).find((m) => m.id === id);
  }
  return modelRuntime.getModels().find((m) => m.id === modelSpec);
}

/** Tell a session's extensions that it ends, as Pi does when it exits: `dispose` alone doesn't. */
async function shutDownExtensions(session: AgentSession): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<void>((done) => (timer = setTimeout(done, SHUTDOWN_GRACE_MS)));
  const closing = session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
  await Promise.race([closing, grace]);
  clearTimeout(timer);
}

export interface InProcessSubagentExtraInput {
  /** Parent's depth (for nested in-process subagents); defaults to `subagentDepth()`. */
  parentDepth?: number;
  /** Pre-resolved Model object (avoids string parsing and supports test mock providers). */
  modelObject?: Model<any>;
  /** Optional custom ModelRuntime (for isolated tests with mock providers). */
  modelRuntime?: ModelRuntime;
  /** Pre-built forked session entries for in-memory forks without touching disk. */
  forkEntries?: FileEntry[];
  /** Frozen parent prompt/tool snapshot for cache-preserving fork execution. */
  forkSnapshot?: FrozenPromptSnapshot;
  /** Shared frozen gitStatus snapshot across workflow siblings. */
  gitStatusSnapshot?: Promise<string | undefined> | string;
  /** Direct in-process steering registration callback (returns true if delivered live, false if finished). */
  onSteer?: (steer: (message: string) => Promise<boolean> | boolean) => void;
  /** Disable MCP extension even when tools aren't explicitly restricted. */
  disableMcp?: boolean;
}

/**
 * Run a Pi subagent directly in-process via `@earendil-works/pi-coding-agent`'s SDK
 * (`createAgentSessionServices` + `createAgentSessionFromServices`), eliminating child
 * Node/V8 boot, `jiti` transpilation, file-based inbox/schema IPC, and stdout JSONL parsing.
 */
export async function runInProcessSubagent(
  input: SubagentRunInput & InProcessSubagentExtraInput,
): Promise<SubagentResult> {
  const startedAt = Date.now();
  const depth = (input.parentDepth ?? subagentDepth()) + 1;
  const background = input.background ?? false;
  const withheld = input.fork ? [] : withheldTools({ background, depth });
  const allowed = input.tools?.filter((name) => !withheld.includes(name));
  if (input.schema && allowed) allowed.push(STRUCTURED_OUTPUT_TOOL);
  const directTools = input.directTools?.filter((name) => !withheld.includes(name));
  const excluded = expandDisallowedTools([...(input.disallowedTools ?? []), ...withheld]);

  const allowMcp =
    input.disableMcp === true
      ? false
      : input.fork === true
        ? true
        : allowed === undefined
          ? !excluded.includes("mcp__*")
          : allowed.some((name) => name.startsWith("mcp__") || name === "*");

  const base = await getBaseServices(input.cwd, input.projectTrusted === true, input.modelRuntime);

  const loader = new DefaultResourceLoader({
    cwd: base.cwd,
    agentDir: base.agentDir,
    settingsManager: base.settingsManager,
    noThemes: true,
    noPromptTemplates: true,
    noSkills: true,
    noContextFiles: true,
    ...subagentExtensionOptions(base.extensionOrder, createClaudeCodeExtension({ subagent: true, registerProvider: false }), { mcp: allowMcp }),
    skillsOverride: () => base.resourceLoader.getSkills(),
    agentsFilesOverride: () => base.resourceLoader.getAgentsFiles(),
    systemPromptOverride: () => base.resourceLoader.getSystemPrompt(),
    appendSystemPromptOverride: () => [
      ...base.resourceLoader.getAppendSystemPrompt(),
      ...(input.systemPrompt ? [input.systemPrompt] : []),
    ],
  });
  await loadIsolated(loader, base);

  const sessionManager = input.sessionFile
    ? SessionManager.open(input.sessionFile, dirname(input.sessionFile), base.cwd)
    : SessionManager.inMemory(base.cwd, undefined, input.forkEntries ? [...input.forkEntries] : undefined);
  const sessionId = sessionManager.getSessionId();

  let structuredAnswer: unknown;
  let structuredState: SubagentStructuredOutputState | undefined;
  const customTools: ToolDefinition<any, any>[] = [];
  if (input.schema) {
    structuredState = {
      schema: input.schema,
      onAnswer: (value: unknown) => {
        structuredAnswer = value;
        structuredState!.answered = true;
      },
      answered: false,
      reminded: false,
    };
    customTools.push(createStructuredOutputTool(input.schema, structuredState.onAnswer));
  }

  let lastText = "";
  let tokens = 0;
  let outputTokens = 0;
  let cost = 0;
  let responding = false;
  let rejectedOutputs = 0;
  let toolUses = 0;
  let answers = 0;
  let error: string | undefined;
  let outputFailure: string | undefined;
  let stalled = false;
  let stopped = false;
  let finished = false;
  let stallTimer: NodeJS.Timeout | undefined;
  const stallMs = input.stallMs ?? stallTimeoutMs();
  const toolsUsed = new Set<string>();

  const buildResult = (exitCode: number): SubagentResult => {
    const failed = exitCode !== 0 || error !== undefined;
    const said = lastText.trim() ? lastText : undefined;
    const report =
      error !== undefined
        ? `Agent terminated early due to an API error: ${error}`
        : (said ?? (failed ? `Subagent failed (exit ${exitCode})` : NO_SUBAGENT_OUTPUT));
    return {
      report,
      tokens,
      outputTokens,
      cost,
      toolUses,
      durationMs: Date.now() - startedAt,
      toolsUsed: [...toolsUsed],
      answers,
      exitCode: failed && exitCode === 0 ? 1 : exitCode,
      ...(error !== undefined ? { error, ...(said ? { partial: said } : {}) } : {}),
    };
  };

  registerSubagentConfig(sessionId, {
    depth,
    background,
    attended: isAttended(input.mode),
    cacheTtl: subagentCacheTtl(),
    cwd: base.cwd,
    ...(input.fork ? { fork: true } : {}),
    ...(allowed?.length ? { explicitTools: allowed } : {}),
    ...(directTools?.length ? { directTools } : {}),
    ...(excluded.length ? { disallowedTools: excluded } : {}),
    ...(input.refusedTools?.length ? { refusedTools: expandDisallowedTools(input.refusedTools) } : {}),
    ...(input.omitProjectContext ? { omitProjectContext: true } : {}),
    ...(input.gitStatusSnapshot !== undefined ? { gitStatusSnapshot: input.gitStatusSnapshot } : {}),
    ...(input.forkSnapshot ? { forkSnapshot: input.forkSnapshot } : {}),
    ...(!input.fork ? { outputStyle: "default" } : {}),
    ...(structuredState ? { structuredOutput: structuredState } : {}),
    onInterim: () => {
      input.onInterim?.(buildResult(0));
      toolsUsed.clear();
    },
  });

  const model = resolveModelObject(input.model, base.modelRuntime, input.modelObject);
  const thinkingLevel = input.effort as ThinkingLevel | undefined;

  const { session } = await createAgentSessionFromServices({
    services: { ...base, resourceLoader: loader },
    sessionManager,
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(allowed?.length ? { tools: allowed } : {}),
    ...(excluded.length ? { excludeTools: excluded } : {}),
    ...(customTools.length ? { customTools } : {}),
  });

  const outStream = input.outputFile ? openLog(input.outputFile, "a") : undefined;

  const stop = () => {
    if (stopped || finished) return;
    stopped = true;
    disposeSessionState(sessionId);
    void session.abort().catch(() => undefined);
  };
  input.onSpawn?.(stop);

  input.onSteer?.(async (message: string) => {
    if (finished || stopped) return false;
    try {
      await session.steer(coordinatorText(message), undefined, { source: "extension" });
      announceBackgroundEvent(sessionId);
      return true;
    } catch {
      return false;
    }
  });

  const watchModel = (waiting: boolean) => {
    clearTimeout(stallTimer);
    stallTimer = undefined;
    if (!waiting) return;
    stallTimer = setTimeout(() => {
      stalled = true;
      stop();
    }, stallMs);
  };

  const onAbort = () => stop();
  if (input.signal?.aborted) stop();
  else input.signal?.addEventListener("abort", onAbort, { once: true });

  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    // If abort arrived during before_agent_start before Agent created its run AbortController,
    // abort again as soon as the agent loop starts.
    if (stopped && (event.type === "agent_start" || event.type === "turn_start")) {
      void session.abort().catch(() => undefined);
    }
    if (outStream) {
      try {
        outStream.write(`${JSON.stringify(event)}\n`);
      } catch {
        // Ignore transcript write failures.
      }
    }

    if (event.type === "entry_appended" && event.entry.type === "custom" && event.entry.customType === SUBAGENT_INTERIM_ENTRY) {
      input.onInterim?.(buildResult(0));
      toolsUsed.clear();
      return;
    }

    if (event.type === "turn_start") {
      watchModel(true);
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      watchModel(false);
    } else if (stallTimer) {
      watchModel(true);
    }

    if (
      !responding &&
      (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") &&
      event.message.role === "assistant"
    ) {
      responding = true;
      input.onFirstResponse?.();
    }

    if (
      event.type === "message_end" &&
      event.message.role === "toolResult" &&
      event.message.toolName === STRUCTURED_OUTPUT_TOOL &&
      event.message.isError
    ) {
      rejectedOutputs += 1;
      if (rejectedOutputs >= structuredOutputRetries() && error === undefined) {
        const last = event.message.content
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("");
        outputFailure = `agent({schema}): StructuredOutput retry cap (${rejectedOutputs}) exceeded — ${rejectedOutputs} failed calls with no valid output — last StructuredOutput error: ${last}`;
        stop();
      }
      return;
    }

    if (event.type !== "message_end" || event.message.role !== "assistant") return;

    const { stopReason, errorMessage, usage, content } = event.message;
    const text = content
      .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
      .join("");
    if (text) lastText = text;
    const calls = content.filter((block) => block.type === "toolCall");
    toolUses += calls.length;
    for (const call of calls) {
      if (call.type === "toolCall" && call.name) toolsUsed.add(call.name);
    }
    if (!calls.length) answers += 1;
    error = stopReason === "error" ? errorMessage?.trim() || "unknown error" : undefined;
    if (usage) {
      tokens = usage.totalTokens ?? (usage.input ?? 0) + (usage.output ?? 0);
      outputTokens += usage.output ?? 0;
      cost += usage.cost?.total ?? 0;
    }
  });

  let exitCode = 0;
  try {
    await session.bindExtensions({
      mode: "json",
      abortHandler: () => stop(),
      onError: () => undefined,
    });
    if (!stopped) {
      await session.prompt(input.prompt, { expandPromptTemplates: false, source: "extension" });
    }
  } catch (failure) {
    exitCode = 1;
    if (!stopped && !stalled && outputFailure === undefined && error === undefined) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
  } finally {
    finished = true;
    watchModel(false);
    input.signal?.removeEventListener("abort", onAbort);
    unsubscribe();
    disposeSessionState(sessionId);
    await shutDownExtensions(session);
    clearSessionOptions(sessionId);
    forgetRequest(sessionId);
    clearSubagentConfig(sessionId);
    session.dispose();
    outStream?.end();
  }

  if (stalled) {
    error = `Agent stalled: no progress for ${Math.round(stallMs / 1_000)}s (stream watchdog did not recover)`;
  }
  if (stopped && exitCode === 0) exitCode = 1;
  const answer = buildResult(exitCode);
  if (stalled) Object.assign(answer, { stalled, report: error, exitCode: 1 });
  if (structuredState?.answered && outputFailure === undefined) {
    answer.object = structuredAnswer;
  }
  if (outputFailure !== undefined) {
    throw new StructuredOutputError(outputFailure, answer);
  }
  return answer;
}
