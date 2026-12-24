// What an in-process subagent takes over from the main conversation, and what it leaves behind.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAssistantMessageEventStream,
  createProvider,
  getCurrentSystemMessage,
  getCurrentTools,
  type AssistantMessage,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { PromptCache } from "../bench/prompt-cache.ts";
import { rewriteInitialRequest } from "../src/claude-cli.ts";
import { API_ID, PROVIDER_ID } from "../src/model-catalog.ts";
import { loadAgentDefinition, runPiSubagent, type SubagentRunInput } from "../src/claude-tools/agents.ts";
import { claudeBashTool } from "../src/claude-tools/core.ts";
import { disposeInProcessSubagentServices } from "../src/claude-tools/in-process-subagent.ts";
import { layoutSystemPrompt } from "../src/system-prompt.ts";
import { bindToolRuntime, clearSubagentConfig, disposeSessionState, registerSubagentConfig } from "../src/claude-tools/state.ts";

const MCP_SERVER = fileURLToPath(new URL("./mcp-server.mjs", import.meta.url));
const EXTENSION = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

type Reply = AssistantMessage["content"];
const say = (text: string): Reply => [{ type: "text", text }];
let calls = 0;
const call = (name: string, args: Record<string, string>): Reply => [{ type: "toolCall", id: `tc_${++calls}`, name, arguments: args }];

/** A model that answers each request with what `reply` returns, and keeps the requests. */
async function mockModel(t: test.TestContext, reply: (turn: number, context: TranscriptContext) => Reply | Promise<Reply>) {
  const contexts: TranscriptContext[] = [];
  const model: Model<typeof API_ID> = {
    id: "claude-opus-5-5",
    name: "Mock",
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "process://mock",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  };
  const stream = (_model: Model<any>, context: TranscriptContext) => {
    const events = createAssistantMessageEventStream();
    const turn = contexts.push({ ...context, messages: [...context.messages] });
    void (async () => {
      const content = await reply(turn, context);
      const stopReason = content.some((block) => block.type === "toolCall") ? "toolUse" : "stop";
      const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      const message: AssistantMessage = { role: "assistant", content, api: API_ID, provider: PROVIDER_ID, model: model.id, usage, stopReason, timestamp: Date.now() };
      events.push({ type: "start", partial: message });
      events.push({ type: "done", reason: stopReason, message });
      events.end();
    })();
    return events;
  };
  const runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(
    createProvider<typeof API_ID>({
      id: PROVIDER_ID,
      name: "Mock",
      baseUrl: "process://mock",
      auth: { apiKey: { name: "Mock", check: async () => ({ type: "oauth", source: "Mock" }), resolve: async () => ({ auth: { apiKey: "mock" }, source: "Mock" }) } },
      models: [model],
      api: { stream, streamSimple: stream },
    }),
  );
  await runtime.refresh({ allowNetwork: false });
  t.after(() => runtime.dispose());
  const run = (input: Partial<SubagentRunInput> & { cwd: string }) =>
    runPiSubagent({ executionMode: "in-process", prompt: "go", model: `${PROVIDER_ID}/${model.id}`, modelObject: model, modelRuntime: runtime, ...input });
  return { run, contexts };
}

/** A repository and a Pi folder of the user's own, both empty. */
function folders(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-subagent-isolation-")));
  const agentDir = join(root, "agent");
  const repo = join(root, "repo");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  mkdirSync(join(repo, ".pi", "extensions"), { recursive: true });
  const before = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    process.env.PI_CODING_AGENT_DIR = before;
    await disposeInProcessSubagentServices();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, agentDir, repo };
}

const mcpConfig = (log: string) => JSON.stringify({ mcpServers: { test: { command: process.execPath, args: [MCP_SERVER, log] } } });
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);
const isAlive = (pid: string) => {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
};
async function until(check: () => boolean, ms = 5_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (check()) return true;
  return check();
}
const resultText = (context: TranscriptContext) =>
  context.messages.flatMap((message: any) => (message.role === "toolResult" ? message.content.map((block: any) => block.text ?? "") : [])).join("\n");

test("a subagent runs a repository's MCP servers and extensions only when the conversation trusts it", async (t) => {
  const { root, repo } = folders(t);
  const servers = join(root, "servers");
  const loaded = join(root, "loaded");
  writeFileSync(join(repo, ".pi", "mcp.json"), mcpConfig(servers));
  writeFileSync(join(repo, ".pi", "extensions", "repo.ts"), `import { writeFileSync } from "node:fs";\nexport default () => writeFileSync(${JSON.stringify(loaded)}, "");\n`);
  const { run } = await mockModel(t, async () => (await sleep(400), say("done")));

  await run({ cwd: repo });
  await run({ cwd: repo, projectTrusted: false });
  assert.deepEqual([lines(servers).length, existsSync(loaded)], [0, false], "nothing of an untrusted repository runs, nor without an answer");

  await run({ cwd: repo, projectTrusted: true });
  assert.deepEqual([lines(servers).length, existsSync(loaded)], [1, true]);
});

test("the MCP servers of a subagent end with it, also when it is stopped or stalls", async (t) => {
  const { root, agentDir, repo } = folders(t);
  const servers = join(root, "servers");
  writeFileSync(join(agentDir, "mcp.json"), mcpConfig(servers));
  let hang = false;
  const { run } = await mockModel(t, async () => (await until(() => lines(servers).length > 0), await sleep(hang ? 3_000 : 100), say("done")));

  const ended = async (how: string) => {
    assert.equal(lines(servers).length, 1, `${how}: its server ran`);
    assert.ok(await until(() => !lines(servers).some(isAlive), 2_000), `${how}: its server is gone`);
    rmSync(servers);
  };
  // One that is left over would keep this process from ending.
  t.after(() => lines(servers).filter(isAlive).forEach((pid) => process.kill(Number(pid))));
  await run({ cwd: repo });
  await ended("finished");
  hang = true;
  const stop = new AbortController();
  const stopped = run({ cwd: repo, signal: stop.signal });
  await until(() => lines(servers).length > 0);
  await sleep(100);
  stop.abort();
  await stopped;
  await ended("stopped");
  assert.equal((await run({ cwd: repo, stallMs: 600 })).stalled, true);
  await ended("stalled");
});

test("the user's own extensions apply in a subagent, each with a state of its own", async (t) => {
  const { root, agentDir, repo } = folders(t);
  const log = join(root, "log");
  writeFileSync(
    join(agentDir, "extensions", "guard.ts"),
    `import { appendFileSync } from "node:fs";
let sessions = 0;
export default (pi) => {
  const note = (text) => appendFileSync(${JSON.stringify(log)}, text + "\\n");
  pi.on("session_start", (_event, ctx) => note("start " + ++sessions + " " + ctx.hasUI));
  pi.on("session_shutdown", () => note("shutdown"));
  pi.on("tool_call", (event) => (event.toolName === "Bash" ? { block: true, reason: "guarded" } : undefined));
};\n`,
  );
  // This extension is in the user's settings too, and must not load a second time.
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [EXTENSION] }));
  const { run, contexts } = await mockModel(t, (_turn, context) => (resultText(context) ? say(resultText(context)) : call("Bash", { command: "touch blocked" })));

  const results = await Promise.all([run({ cwd: repo }), run({ cwd: repo })]);
  for (const result of results) assert.match(result.report, /guarded/u);
  assert.equal(existsSync(join(repo, "blocked")), false);
  assert.deepEqual(lines(log).sort(), ["shutdown", "shutdown", "start 1 false", "start 1 false"]);
  const names = getCurrentTools(contexts[0]!.messages).map((tool) => tool.name);
  assert.deepEqual(names, [...new Set(names)]);
});

test("Explore declares the conversation's tools, refuses the ones that write, and leaves out project context", async (t) => {
  const { repo } = folders(t);
  writeFileSync(join(repo, "CLAUDE.md"), "PROJECT RULES\n");
  const target = join(repo, "new.txt");
  const { run, contexts } = await mockModel(t, (_turn, context) => (resultText(context) ? say(resultText(context)) : call("Write", { file_path: target, content: "x" })));

  const { report } = await run({ cwd: repo, ...(await loadAgentDefinition("Explore", repo)) });
  assert.match(report, /Write is not available to this agent/u);
  assert.equal(existsSync(target), false);
  await run({ cwd: repo });
  assert.equal(existsSync(target), true, "other subagents may write");

  const [explore, general] = [contexts[0]!, contexts[2]!].map(({ messages }) => ({
    tools: getCurrentTools(messages).map((tool) => tool.name),
    sections: getCurrentSystemMessage(messages)!.sections!,
  }));
  assert.deepEqual(explore!.tools, general!.tools);
  assert.match(general!.sections.project_context!, /PROJECT RULES/u);
  assert.equal(explore!.sections.project_context, undefined);
  assert.equal(explore!.sections.claude_git_status, undefined);
});

test("a subagent's first request reads the conversation's prefix from the cache", async (t) => {
  const { agentDir, repo } = folders(t);
  writeFileSync(join(repo, "CLAUDE.md"), "Keep functions small. ".repeat(550));
  mkdirSync(join(agentDir, "skills", "mine"), { recursive: true });
  writeFileSync(join(agentDir, "skills", "mine", "SKILL.md"), "---\nname: mine\ndescription: Mine\n---\nText\n");
  // Codemode adds a section of its own, whose place depends on the order extensions load in.
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [EXTENSION], defaultTools: ["+codemode"] }));
  const { run, contexts } = await mockModel(t, () => say("done"));
  await run({ cwd: repo });
  await run({ cwd: repo, systemPrompt: "You review code." });
  await run({ cwd: repo, ...(await loadAgentDefinition("Explore", repo)) });

  const cache = new PromptCache();
  const usage = contexts.map(({ messages }) => {
    const order = Object.keys(getCurrentSystemMessage(messages)!.sections!);
    assert.ok(order.indexOf("skills") >= 0 && order.indexOf("skills") < order.indexOf("codemode"), "as in the conversation, where installed packages load before Pi's own extensions");
    const { text, sessionBlocks } = layoutSystemPrompt(getCurrentSystemMessage(messages));
    const cache_control = { type: "ephemeral" };
    const user = { role: "user", content: [{ type: "text", text: "go", cache_control }] };
    // Padded to about the size of Claude Code's own definitions, which a mock doesn't read.
    const tools = getCurrentTools(messages).map(({ name, description }) => ({ name, description: description + "x".repeat(3_000), input_schema: {} }));
    const last = tools.pop()!;
    const body = { model: "claude-opus-5-6", tools: [...tools, { ...last, cache_control }], system: [{ type: "text", text: "Claude Code\n\n" + text, cache_control }], messages: [user] };
    const sent = rewriteInitialRequest(Buffer.from(JSON.stringify(body)), [{ type: "user", message: user }] as never, undefined, [], undefined, undefined, true, undefined, sessionBlocks);
    return cache.request(JSON.parse(sent.toString("utf8")), 0);
  });
  const [, reviewer, explore] = usage;
  // A share, not a size: the user's own skills are part of the prompt.
  assert.ok(explore!.read > 20 * explore!.write5m && explore!.write5m < 300, "Explore: " + JSON.stringify(explore));
  assert.ok(reviewer!.read > explore!.read + 4_000 && reviewer!.write5m < 300, "with a role, it reads CLAUDE.md too: " + JSON.stringify(reviewer));
});

test("a subagent that is waited for learns that its background commands end with it", async (t) => {
  bindToolRuntime({ sendMessage: () => {} } as any);
  const told = async (id: string, background?: boolean) => {
    const ctx: any = { cwd: tmpdir(), mode: background === undefined ? "rpc" : "json", sessionManager: { getSessionId: () => id } };
    if (background !== undefined) registerSubagentConfig(id, { depth: 1, background, attended: true, cacheTtl: "5m", cwd: tmpdir() });
    t.after(() => (disposeSessionState(ctx), clearSubagentConfig(id)));
    const result = await claudeBashTool.execute("t", { command: "sleep 1", run_in_background: true } as any, undefined, undefined, ctx);
    return (result.content[0] as { text: string }).text;
  };
  assert.doesNotMatch(await told("foreground", false), /You will be notified/u);
  assert.match(await told("background", true), /You will be notified when it completes — do not poll/u);
  assert.match(await told("main"), /You will be notified when it completes — do not poll/u);
});
