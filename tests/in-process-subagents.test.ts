import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  createAssistantMessageEventStream,
  createProvider,
  getCurrentSystemMessage,
  getCurrentTools,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  createCodemodeExtension,
  createToolSearchExtension,
  ModelRuntime,
  SessionManager,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { createClaudeCodeExtension } from "../src/index.ts";
import { cachedClaudeProcessCount, closeClaudeProcesses, runClaudeRequest } from "../src/claude-cli.ts";
import { rememberRequest, forgetRequest } from "../src/last-request.ts";
import { API_ID, PROVIDER_ID } from "../src/model-catalog.ts";
import {
  buildForkedSessionEntries,
  captureForkSnapshot,
  claudeSendMessageTool,
  runPiSubagent,
  startBackgroundAgent,
  StructuredOutputError,
  type SubagentRunInput,
} from "../src/claude-tools/agents.ts";
import { disposeInProcessSubagentServices } from "../src/claude-tools/in-process-subagent.ts";
import {
  bindSessionRuntime,
  bindToolRuntime,
  disposeSessionState,
  getBoundPi,
  getSessionCwd,
  getSessionState,
  getSubagentConfig,
  type SubagentRecord,
} from "../src/claude-tools/state.ts";
import { claudeWorkflowTool, setWorkflowAgentRunner } from "../src/claude-tools/workflow.ts";

const execFileAsync = promisify(execFile);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function tempDir(t: test.TestContext, prefix = "pi-inproc-subagent-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeAssistantMessage(
  model: Model<any>,
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
  usage?: Partial<AssistantMessage["usage"]>,
): AssistantMessage {
  const input = usage?.input ?? 10;
  const output = usage?.output ?? 5;
  const cacheRead = usage?.cacheRead ?? 0;
  const cacheWrite = usage?.cacheWrite ?? 0;
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens: usage?.totalTokens ?? input + output + cacheRead + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

interface RecordedTurn {
  context: TranscriptContext;
  options: SimpleStreamOptions | undefined;
  sessionCwd: string | undefined;
}

type MockResponder = (
  turnIndex: number,
  model: Model<any>,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
) => Promise<AssistantMessage> | AssistantMessage;

/**
 * Create an isolated in-memory ModelRuntime with a mock `claude-code` provider that runs
 * completely in-process without spawning `claude` or touching the network.
 */
async function createMockRuntime(
  t: test.TestContext,
  responder: MockResponder,
): Promise<{ runtime: ModelRuntime; model: Model<any>; turns: RecordedTurn[] }> {
  const turns: RecordedTurn[] = [];
  let callIndex = 0;

  const mockModel: Model<typeof API_ID> = {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5 (Mock)",
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "process://claude-code-mock",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  };

  const streamImpl = (model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) => {
    const stream = createAssistantMessageEventStream();
    const turnIdx = callIndex++;
    turns.push({
      context: { ...context, messages: [...context.messages] },
      options,
      sessionCwd: getSessionCwd(options?.sessionId),
    });

    void (async () => {
      try {
        const partial = makeAssistantMessage(model, [], "pending");
        stream.push({ type: "start", partial });
        const msg = await responder(turnIdx, model, context, options);
        if (options?.signal?.aborted) {
          const aborted = makeAssistantMessage(model, [], "aborted");
          aborted.errorMessage = "Aborted";
          stream.push({ type: "error", reason: "aborted", error: aborted });
          stream.end();
          return;
        }
        stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
        stream.end();
      } catch (err) {
        const failed = makeAssistantMessage(model, [], options?.signal?.aborted ? "aborted" : "error");
        failed.errorMessage = err instanceof Error ? err.message : String(err);
        stream.push({ type: "error", reason: failed.stopReason as "error" | "aborted", error: failed });
        stream.end();
      }
    })();

    return stream;
  };

  const provider = createProvider<typeof API_ID>({
    id: PROVIDER_ID,
    name: "Claude Code Mock",
    baseUrl: "process://claude-code-mock",
    auth: {
      apiKey: {
        name: "Mock auth",
        async check() {
          return { type: "oauth", source: "Mock" };
        },
        async resolve() {
          return { auth: { apiKey: "mock-key" }, source: "Mock" };
        },
      },
    },
    models: [mockModel],
    api: { stream: streamImpl, streamSimple: streamImpl },
  });

  const runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(provider);
  await runtime.refresh({ allowNetwork: false });
  t.after(async () => {
    await runtime.dispose();
  });
  const resolved = runtime.getModel(PROVIDER_ID, mockModel.id) ?? mockModel;
  return { runtime, model: resolved, turns };
}

test.after(async () => {
  await disposeInProcessSubagentServices();
});

test("runs an in-process subagent end-to-end with real tool execution, inMemory session, and disallowedTools", async (t) => {
  const cwd = await tempDir(t);
  await writeFile(join(cwd, "note.txt"), "hello in-process world\n", "utf8");
  const prevPromptCache = process.env.PI_CLAUDE_CODE_PROMPT_CACHE;
  process.env.PI_CLAUDE_CODE_PROMPT_CACHE = "0";
  t.after(() => {
    if (prevPromptCache === undefined) delete process.env.PI_CLAUDE_CODE_PROMPT_CACHE;
    else process.env.PI_CLAUDE_CODE_PROMPT_CACHE = prevPromptCache;
  });

  const { runtime, model, turns } = await createMockRuntime(t, (turn, m, ctx) => {
    if (turn === 0) {
      return makeAssistantMessage(
        m,
        [{ type: "toolCall", id: "tc_read_1", name: "Read", arguments: { file_path: join(cwd, "note.txt") } }],
        "toolUse",
        { input: 100, output: 20, totalTokens: 120 },
      );
    }
    const toolResult = ctx.messages.findLast((msg) => msg.role === "toolResult") as any;
    const readText = toolResult?.content?.map((b: any) => b.text ?? "").join("") ?? "";
    return makeAssistantMessage(
      m,
      [{ type: "text", text: `READ:${readText.includes("hello in-process world")}` }],
      "stop",
      { input: 150, output: 15, totalTokens: 165 },
    );
  });

  let sawFirstResponse = false;
  const result = await runPiSubagent({
    executionMode: "in-process",
    prompt: "Read note.txt",
    cwd,
    model: `${PROVIDER_ID}/${model.id}`,
    modelObject: model,
    modelRuntime: runtime,
    disallowedTools: ["Edit", "Write"],
    disableMcp: true,
    onFirstResponse: () => {
      sawFirstResponse = true;
    },
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.report, "READ:true");
  assert.equal(result.toolUses, 1);
  assert.deepEqual(result.toolsUsed, ["Read"]);
  assert.equal(result.answers, 1);
  assert.equal(result.tokens, 165);
  assert.equal(result.outputTokens, 35);
  assert.equal(sawFirstResponse, true);
  assert.equal(turns.length, 2);
  assert.equal(turns[0]!.sessionCwd, cwd, "session cwd propagates through state for stream.ts");

  const declared = getCurrentTools(turns[0]!.context.messages).map((tool) => tool.name);
  assert.ok(declared.includes("Read"), "Read tool is declared");
  assert.ok(!declared.includes("Edit") && !declared.includes("Write"), "disallowedTools are excluded");
  assert.ok(!declared.includes("AskUserQuestion"), "interactive tools withheld from non-fork subagents");
});

test("delivers SendMessage directly via in-process session.steer() without inbox files, and resumes from sessionFile", async (t) => {
  const cwd = await tempDir(t);
  await writeFile(join(cwd, "a.txt"), "alpha\n", "utf8");
  const sessionFile = join(cwd, "agent.session.jsonl");

  let sawSteerInContext = false;
  let releaseToolCall!: () => void;
  const toolStarted = new Promise<void>((r) => (releaseToolCall = r));
  let allowTurn1ToProceed!: () => void;
  const proceedTurn1 = new Promise<void>((r) => (allowTurn1ToProceed = r));
  let inResumedRun = false;

  const { runtime, model } = await createMockRuntime(t, async (turn, m, ctx) => {
    const allText = ctx.messages
      .map((msg: any) =>
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map((b: any) => b.text ?? "").join("")
            : "",
      )
      .join("\n");
    if (allText.includes("Also check beta")) sawSteerInContext = true;

    if (inResumedRun) {
      return makeAssistantMessage(m, [{ type: "text", text: `RESUMED:${allText.includes("Follow up now")}:${allText.includes("GOT_STEER")}` }], "stop");
    }
    if (turn === 0) {
      releaseToolCall();
      return makeAssistantMessage(
        m,
        [{ type: "toolCall", id: "tc_1", name: "Read", arguments: { file_path: join(cwd, "a.txt") } }],
        "toolUse",
      );
    }
    if (turn === 1) {
      await proceedTurn1;
      return makeAssistantMessage(m, [{ type: "text", text: sawSteerInContext ? "GOT_STEER" : "WAIT_STEER" }], "stop");
    }
    return makeAssistantMessage(m, [{ type: "text", text: sawSteerInContext ? "GOT_STEER" : "NO_STEER" }], "stop");
  });

  const sent: string[] = [];
  const parentCtx = {
    cwd,
    model,
    sessionManager: { getSessionId: () => "parent-steer-test", getBranch: () => [] },
    isIdle: () => true,
  } as unknown as ExtensionToolContext;
  bindSessionRuntime(parentCtx, {
    sendMessage: (msg: any) => sent.push(String(msg.content)),
    appendEntry() {},
  } as any);
  t.after(() => disposeSessionState(parentCtx));

  const record: SubagentRecord = {
    id: "asteer01",
    name: "worker",
    description: "Steer worker",
    subagentType: "general-purpose",
    cwd,
    sessionFile,
    status: "running",
    history: [],
    launch: { model: `${PROVIDER_ID}/${model.id}` },
  };

  let liveSteerRegistered = false;
  const runWithMock = (input: SubagentRunInput) =>
    runPiSubagent({
      ...input,
      executionMode: "in-process",
      modelObject: model,
      modelRuntime: runtime,
      disableMcp: true,
      onSteer: (fn) => {
        liveSteerRegistered = true;
        input.onSteer?.(fn);
      },
    });

  await startBackgroundAgent(parentCtx, {
    record,
    prompt: "Start work",
    toolUseId: "toolu_bg_1",
    run: runWithMock,
  });

  await toolStarted;
  // Wait briefly for onSteer registration and deliver live steer via SendMessage tool.
  for (let i = 0; i < 50 && !liveSteerRegistered; i++) await sleep(5);
  assert.equal(liveSteerRegistered, true);

  const steerBlock = (
    await claudeSendMessageTool.execute(
      "s1",
      { to: record.id, message: "Also check beta" },
      undefined,
      undefined,
      parentCtx,
    )
  ).content[0];
  assert.equal(steerBlock?.type, "text");
  const steerRes = JSON.parse(steerBlock.text);
  assert.equal(steerRes.success, true);
  assert.equal(record.inboxFile && existsSync(record.inboxFile), false, "no file-based inbox written on in-process steer");

  allowTurn1ToProceed();
  for (let i = 0; i < 200 && sent.length === 0; i++) await sleep(10);
  assert.equal(sent.length, 1);
  assert.ok(sawSteerInContext, "steering message reached live in-process subagent");
  assert.match(sent[0]!, /GOT_STEER/u);
  assert.equal(existsSync(sessionFile), true, "resumable agent persisted its session file via SessionManager.open");

  // Verify resuming the completed agent reads its persisted session file.
  inResumedRun = true;
  const resumed = await runPiSubagent({
    executionMode: "in-process",
    prompt: "Follow up now",
    cwd,
    sessionFile,
    model: `${PROVIDER_ID}/${model.id}`,
    modelObject: model,
    modelRuntime: runtime,
    disableMcp: true,
  });
  assert.equal(resumed.exitCode, 0);
  assert.equal(resumed.report, "RESUMED:true:true");
});

test("in-process StructuredOutput: returns valid object via customTools, nudges when omitted, and enforces retry cap", async (t) => {
  const cwd = await tempDir(t);
  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" }, count: { type: "number" } },
    required: ["ok", "count"],
    additionalProperties: false,
  };

  // Case 1: Model answers with text first, gets nudged in-conversation, then calls StructuredOutput.
  let sawNudge = false;
  const mock1 = await createMockRuntime(t, (turn, m, ctx) => {
    if (turn === 0) {
      return makeAssistantMessage(m, [{ type: "text", text: "forgot to call tool" }], "stop");
    }
    const text = ctx.messages
      .map((msg: any) =>
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map((b: any) => b.text ?? "").join("")
            : "",
      )
      .join("\n");
    if (text.includes("[structured-output-enforce]")) sawNudge = true;
    return makeAssistantMessage(
      m,
      [{ type: "toolCall", id: "tc_so_1", name: "StructuredOutput", arguments: { ok: true, count: 42 } }],
      "toolUse",
    );
  });

  const res1 = await runPiSubagent({
    executionMode: "in-process",
    prompt: "Produce structured output",
    cwd,
    schema,
    model: `${PROVIDER_ID}/${mock1.model.id}`,
    modelObject: mock1.model,
    modelRuntime: mock1.runtime,
    disableMcp: true,
  });
  assert.equal(res1.exitCode, 0);
  assert.equal(sawNudge, true, "agent_before_settle nudged in-process subagent to call StructuredOutput");
  assert.deepEqual(res1.object, { ok: true, count: 42 });

  // Case 2: Repeated invalid payloads hit MAX_STRUCTURED_OUTPUT_RETRIES and throw StructuredOutputError.
  const prevRetries = process.env.MAX_STRUCTURED_OUTPUT_RETRIES;
  process.env.MAX_STRUCTURED_OUTPUT_RETRIES = "2";
  t.after(() => {
    if (prevRetries === undefined) delete process.env.MAX_STRUCTURED_OUTPUT_RETRIES;
    else process.env.MAX_STRUCTURED_OUTPUT_RETRIES = prevRetries;
  });

  const mock2 = await createMockRuntime(t, (turn, m) =>
    makeAssistantMessage(
      m,
      [{ type: "toolCall", id: `tc_bad_${turn}`, name: "StructuredOutput", arguments: { ok: "not-bool" } }],
      "toolUse",
    ),
  );

  await assert.rejects(
    runPiSubagent({
      executionMode: "in-process",
      prompt: "Keep failing schema",
      cwd,
      schema,
      model: `${PROVIDER_ID}/${mock2.model.id}`,
      modelObject: mock2.model,
      modelRuntime: mock2.runtime,
      disableMcp: true,
    }),
    (err: unknown) => err instanceof StructuredOutputError && /retry cap \(2\) exceeded/u.test(err.message),
  );
});

test("in-process subagent aborts promptly, enforces stall watchdog, and cleans up session state", async (t) => {
  const cwd = await tempDir(t);
  let capturedSessionId: string | undefined;
  let onStreamStarted: (() => void) | undefined;

  const mock = await createMockRuntime(t, (_turn, m, _ctx, opts) => {
    capturedSessionId = opts?.sessionId;
    onStreamStarted?.();
    return new Promise((resolve) => {
      const onAbort = () => resolve(makeAssistantMessage(m, [], "aborted"));
      if (opts?.signal?.aborted) onAbort();
      else opts?.signal?.addEventListener("abort", onAbort, { once: true });
    });
  });

  // Abort test (trigger abort mid-stream once streamFn starts)
  const ac = new AbortController();
  onStreamStarted = () => setTimeout(() => ac.abort(new Error("user cancel")), 20);
  const t0 = Date.now();
  const aborted = await runPiSubagent({
    executionMode: "in-process",
    prompt: "hang forever",
    cwd,
    model: `${PROVIDER_ID}/${mock.model.id}`,
    modelObject: mock.model,
    modelRuntime: mock.runtime,
    signal: ac.signal,
    disableMcp: true,
  });
  onStreamStarted = undefined;
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2_000, `in-process abort should be prompt (took ${elapsed}ms, no 5s SIGKILL grace wait)`);
  assert.equal(aborted.exitCode, 1);
  assert.ok(capturedSessionId);
  assert.equal(getSubagentConfig(capturedSessionId), undefined, "subagent config cleaned up on disposal");
  assert.equal(getSessionCwd(capturedSessionId), undefined, "session cwd cleaned up on disposal");

  // Stall watchdog test
  const stalled = await runPiSubagent({
    executionMode: "in-process",
    prompt: "stall now",
    cwd,
    model: `${PROVIDER_ID}/${mock.model.id}`,
    modelObject: mock.model,
    modelRuntime: mock.runtime,
    stallMs: 60,
    disableMcp: true,
  });
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.exitCode, 1);
  assert.match(stalled.report, /Agent stalled/u);
});

test("cache-preserving fork keeps parent's frozen gitStatus, zero system-patch drift, and declared interactive tools while blocking execution", async (t) => {
  const prevDefer = process.env.PI_CLAUDE_CODE_DEFER_TOOLS;
  process.env.PI_CLAUDE_CODE_DEFER_TOOLS = "0";
  t.after(() => {
    if (prevDefer === undefined) delete process.env.PI_CLAUDE_CODE_DEFER_TOOLS;
    else process.env.PI_CLAUDE_CODE_DEFER_TOOLS = prevDefer;
  });
  const repo = await tempDir(t, "pi-fork-cache-");
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repo });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repo });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  await writeFile(join(repo, "base.txt"), "initial\n", "utf8");
  await execFileAsync("git", ["add", "base.txt"], { cwd: repo });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });

  const parentTurns: RecordedTurn[] = [];
  const mock = await createMockRuntime(t, (turn, m, ctx, opts) => {
    parentTurns.push({ context: { ...ctx, messages: [...ctx.messages] }, options: opts, sessionCwd: getSessionCwd(opts?.sessionId) });
    if (turn === 0) {
      // Parent Turn 1 reply (record lastRequest just like stream.ts does)
      const answer = makeAssistantMessage(m, [{ type: "text", text: "Parent baseline ready." }], "stop");
      if (opts) rememberRequest({ model: m, context: ctx, options: opts, answer, cachedAt: Date.now() });
      return answer;
    }
    if (turn === 1) {
      // Fork Turn 1: try calling AskUserQuestion (must be blocked by tool_call even though declared!)
      return makeAssistantMessage(
        m,
        [{ type: "toolCall", id: "tc_ask_1", name: "AskUserQuestion", arguments: { questions: [] } }],
        "toolUse",
      );
    }
    // Fork Turn 2: confirm AskUserQuestion was blocked
    const toolResult = ctx.messages.findLast((msg) => msg.role === "toolResult") as any;
    const text = toolResult?.content?.map((b: any) => b.text ?? "").join("") ?? "";
    return makeAssistantMessage(m, [{ type: "text", text: `BLOCKED:${toolResult?.isError === true}:${text}` }], "stop");
  });

  // Create real parent AgentSession with hasUI: true (interactive mode)
  const services = await createAgentSessionServices({
    cwd: repo,
    modelRuntime: mock.runtime,
    resourceLoaderOptions: {
      noExtensions: true,
      noThemes: true,
      noPromptTemplates: true,
      disabledBuiltinExtensions: ["mcp"],
      extensionFactories: [
        createToolSearchExtension(),
        createCodemodeExtension(),
        createClaudeCodeExtension({ subagent: false, registerProvider: false }),
      ],
    },
  });
  const parentSm = SessionManager.inMemory(repo);
  const { session: parentSession } = await createAgentSessionFromServices({
    services,
    sessionManager: parentSm,
    model: mock.model,
  });
  await parentSession.bindExtensions({
    mode: "tui",
    uiContext: {
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
      notify() {},
      onTerminalInput: () => () => {},
      setStatus() {},
      setWorkingMessage() {},
      setHiddenThinkingLabel() {},
      setWidget() {},
      setFooter() {},
      setHeader() {},
      setTitle() {},
      custom: async () => undefined as any,
      pasteToEditor() {},
      setEditorText() {},
      getEditorText: () => "",
      editor: async () => undefined,
      setEditorComponent() {},
      theme: {} as any,
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false }),
      getToolsExpanded: () => false,
      setToolsExpanded() {},
    } as any,
  });
  t.after(() => {
    forgetRequest(parentSm.getSessionId());
    disposeSessionState(parentSm.getSessionId());
    parentSession.dispose();
  });

  await parentSession.prompt("Establish parent context");
  assert.equal(parentTurns.length, 1);

  const parentSystem = getCurrentSystemMessage(parentTurns[0]!.context.messages);
  const parentGitStatus = parentSystem?.sections?.claude_git_status;
  assert.ok(parentGitStatus && !parentGitStatus.includes("mid-session-edit.txt"), "parent captured clean gitStatus");

  // Mutate the git working tree AFTER parent Turn 1 (would bust prompt cache if fork re-ran git status!)
  await writeFile(join(repo, "mid-session-edit.txt"), "dirty after parent start\n", "utf8");

  const parentCtxLike = {
    cwd: repo,
    hasUI: true,
    model: mock.model,
    sessionManager: parentSm,
  } as unknown as ExtensionToolContext;
  const forkEntries = buildForkedSessionEntries(parentCtxLike, repo);
  const forkSnapshot = captureForkSnapshot(parentCtxLike);
  assert.ok(forkEntries && forkEntries.length > 1);
  assert.ok(forkSnapshot);
  assert.equal(forkSnapshot.interactive, true, "fork snapshot preserves parent interactive declaration parity");

  const forkResult = await runPiSubagent({
    executionMode: "in-process",
    prompt: "Fork task",
    cwd: repo,
    fork: true,
    forkEntries,
    forkSnapshot,
    model: `${PROVIDER_ID}/${mock.model.id}`,
    modelObject: mock.model,
    modelRuntime: mock.runtime,
    disableMcp: true,
  });

  assert.equal(forkResult.exitCode, 0);
  assert.match(forkResult.report, /^BLOCKED:true:.*AskUserQuestion is not available in subagents\./u);

  // Inspect Turn 1 of the fork (`parentTurns[1]`):
  const forkTurn1Messages = parentTurns[1]!.context.messages;
  const systemMessagesInFork = forkTurn1Messages.filter((m) => m.role === "system");
  assert.equal(
    systemMessagesInFork.length,
    parentTurns[0]!.context.messages.filter((m) => m.role === "system").length,
    "fork Turn 1 must inject ZERO mid-conversation system prompt patch",
  );
  const forkSystem = getCurrentSystemMessage(forkTurn1Messages);
  assert.equal(
    forkSystem?.sections?.claude_git_status,
    parentGitStatus,
    "fork Turn 1 preserves parent's frozen gitStatus verbatim (no mid-session-edit.txt cache bust)",
  );
  const parentTools = getCurrentTools(parentTurns[0]!.context.messages).map((tool) => tool.name).sort();
  const forkTools = getCurrentTools(forkTurn1Messages).map((tool) => tool.name).sort();
  assert.ok(parentTools.includes("AskUserQuestion"), "parent declared AskUserQuestion");
  assert.ok(forkTools.includes("AskUserQuestion"), "fork kept AskUserQuestion declared for prompt-cache prefix parity");
  assert.deepEqual(forkTools, parentTools, "fork Turn 1 has 100% declared tool parity with parent");
});

test("concurrent in-process subagents isolate cwd and boundPi, and workflow siblings share one frozen gitStatusSnapshot", async (t) => {
  const cwdA = await tempDir(t, "pi-conc-a-");
  const cwdB = await tempDir(t, "pi-conc-b-");
  const parentPi = { sendMessage() {}, appendEntry() {} } as any;
  const parentCtx = {
    cwd: cwdA,
    sessionManager: { getSessionId: () => "parent-isolation" },
  } as any;
  bindToolRuntime(parentPi);
  bindSessionRuntime(parentCtx, parentPi);
  t.after(() => disposeSessionState(parentCtx));

  const seenCwds = new Map<string, string | undefined>();
  const mock = await createMockRuntime(t, async (_turn, m, ctx, opts) => {
    await sleep(25);
    const prompt = (ctx.messages.findLast((msg) => msg.role === "user") as any)?.content?.[0]?.text ?? "";
    seenCwds.set(prompt, getSessionCwd(opts?.sessionId));
    return makeAssistantMessage(m, [{ type: "text", text: `done:${prompt}` }], "stop");
  });

  const [resA, resB] = await Promise.all([
    runPiSubagent({
      executionMode: "in-process",
      prompt: "taskA",
      cwd: cwdA,
      model: `${PROVIDER_ID}/${mock.model.id}`,
      modelObject: mock.model,
      modelRuntime: mock.runtime,
      disableMcp: true,
    }),
    runPiSubagent({
      executionMode: "in-process",
      prompt: "taskB",
      cwd: cwdB,
      model: `${PROVIDER_ID}/${mock.model.id}`,
      modelObject: mock.model,
      modelRuntime: mock.runtime,
      disableMcp: true,
    }),
  ]);

  assert.equal(resA.report, "done:taskA");
  assert.equal(resB.report, "done:taskB");
  assert.equal(seenCwds.get("taskA"), cwdA);
  assert.equal(seenCwds.get("taskB"), cwdB);
  assert.equal(getBoundPi(parentCtx), parentPi, "concurrent subagents must never clobber parent's boundPi");
  assert.equal(getBoundPi(), parentPi, "concurrent subagents must never clobber global defaultBoundPi");

  // Workflow siblings share one frozen gitStatusSnapshot promise
  const repo = await tempDir(t, "pi-wf-git-");
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repo });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repo });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  await writeFile(join(repo, "f.txt"), "v1\n", "utf8");
  await execFileAsync("git", ["add", "f.txt"], { cwd: repo });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });

  const notices: string[] = [];
  const wfCtx = {
    cwd: repo,
    model: mock.model,
    thinkingLevel: "high",
    sessionManager: { getSessionId: () => "wf-shared-git", getSessionFile: () => undefined, getBranch: () => [] },
    isIdle: () => true,
  } as any;
  bindSessionRuntime(wfCtx, { sendMessage: (msg: any) => notices.push(msg.content), appendEntry() {} } as any);
  t.after(() => {
    setWorkflowAgentRunner();
    disposeSessionState(wfCtx);
  });

  const receivedSnapshots: Array<Promise<string | undefined> | string | undefined> = [];
  const resolvedSnapshots: Array<string | undefined> = [];
  setWorkflowAgentRunner(async (input) => {
    receivedSnapshots.push(input.gitStatusSnapshot);
    const snap = await input.gitStatusSnapshot;
    resolvedSnapshots.push(snap);
    // Sibling 1 mutates the repo before sibling 2 runs!
    if (receivedSnapshots.length === 1) {
      await writeFile(join(repo, "sibling1-edit.txt"), "mutated mid-workflow\n", "utf8");
    }
    input.onFirstResponse?.();
    return { report: "ok", exitCode: 0, tokens: 1, outputTokens: 1, toolUses: 0, durationMs: 1, toolsUsed: [] };
  });

  await claudeWorkflowTool.execute(
    "toolu_wf_git",
    {
      script:
        "export const meta = { name: 'git-freeze', description: 'Freeze gitStatus', phases: [{ title: 'Run' }] }\n" +
        "const a = await agent('first');\nconst b = await agent('second');\nreturn [a, b];",
    },
    undefined,
    undefined,
    wfCtx,
  );
  for (let i = 0; i < 200 && notices.length === 0; i++) await sleep(10);
  assert.equal(notices.length, 1);
  assert.equal(receivedSnapshots.length, 2);
  assert.equal(receivedSnapshots[0], receivedSnapshots[1], "workflow siblings share the exact same gitStatusSnapshot promise");
  assert.ok(resolvedSnapshots[0] && resolvedSnapshots[0] === resolvedSnapshots[1]);
  assert.doesNotMatch(resolvedSnapshots[1] ?? "", /sibling1-edit\.txt/u, "sibling 2 keeps the frozen pre-edit snapshot");
});

test("claude-cli partitions warm process cache so subagents never evict the parent's warm worker", async (t) => {
  const fakeClaudeHelper = join(process.cwd(), "tests", "fake-claude.mjs");
  if (!existsSync(fakeClaudeHelper)) return;

  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of payload.events ?? []) {
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const binDir = await tempDir(t, "pi-warm-pool-");
  const fakeScript = join(binDir, "fake-claude.mjs");
  await writeFile(
    fakeScript,
    `import { createInterface } from "node:readline";
import { ask, remember } from ${JSON.stringify(fakeClaudeHelper)};
if (process.argv[2] === "auth" && process.argv[3] === "status") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }));
  process.exit(0);
}
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  remember(JSON.parse(line));
  await ask({
    id: "msg_warm_pool",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
}
`,
    "utf8",
  );
  const fakeShim = join(binDir, "claude");
  await writeFile(fakeShim, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, "utf8");
  await chmod(fakeShim, 0o755);

  const env = {
    PI_CLAUDE_CODE_COMMAND: fakeShim,
  };
  t.after(() => closeClaudeProcesses());

  const makeReq = (sessionId: string, subagent: boolean) =>
    runClaudeRequest({
      model: "claude-sonnet-4-6",
      cwd: process.cwd(),
      frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } }],
      systemPrompt: "sys",
      manifest: [],
      extraBody: { max_tokens: 64 },
      claudeTools: [],
      claudeToolDefinitions: [],
      env,
      upstreamUrl: `http://127.0.0.1:${port}`,
      sessionId,
      subagent,
      onEvent() {},
    });

  // Start 1 parent warm worker + 3 subagent warm workers (> MAX_CACHED_CLAUDE_PROCESSES=2)
  await makeReq("parent-warm-1", false);
  await Promise.all([
    makeReq("sub-warm-1", true),
    makeReq("sub-warm-2", true),
    makeReq("sub-warm-3", true),
  ]);
  // All 4 should remain alive (parent in parent pool, 3 subagents in subagent pool)!
  assert.equal(cachedClaudeProcessCount(), 4, "parent and 3 concurrent subagents all keep their warm workers");

  // Evicting one subagent immediately closes only its worker
  await closeClaudeProcesses("sub-warm-1");
  assert.equal(cachedClaudeProcessCount(), 3);
  await closeClaudeProcesses();
  assert.equal(cachedClaudeProcessCount(), 0);
});
