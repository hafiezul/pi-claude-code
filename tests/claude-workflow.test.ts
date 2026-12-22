import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claudeBashTool, claudeEditTool, claudeReadTool, claudeWriteTool, formatDuration } from "../src/claude-tools/core.ts";
import { mustReadFirst, viewedFile } from "../src/claude-tools/file-state.ts";
import { NO_SUBAGENT_OUTPUT, type SubagentResult, type SubagentRunInput } from "../src/claude-tools/agents.ts";
import { bindToolRuntime, disposeSessionState } from "../src/claude-tools/state.ts";
import { schemaMismatch, structuredOutputRetries } from "../src/claude-tools/structured-output.ts";
import { claudeTaskStopTool } from "../src/claude-tools/tasks.ts";
import { parseWorkflowScript } from "../src/claude-tools/workflow-script.ts";
import { claudeWorkflowTool, describeWorkflowRuns, setWorkflowAgentRunner, workflowConcurrency, workflowRuns } from "../src/claude-tools/workflow.ts";
import { workflowSettings } from "../src/workflow-settings.ts";

// Expected texts were recorded from Claude Code 2.1.355; bench/parity.ts compares the two directly.

const META = "export const meta = { name: 'demo', description: 'Demo flow', phases: [{ title: 'Ask' }] }\n";
const textOf = (result: any): string => result.content.map((block: any) => block.text).join("\n");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function tempDir(t: test.TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-workflow-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function session(t: test.TestContext, id: string, extra: Record<string, unknown> = {}) {
  const cwd = await tempDir(t);
  const notices: string[] = [];
  bindToolRuntime({ sendMessage: (message: any) => notices.push(message.content), appendEntry() {} } as any);
  const ctx = {
    cwd,
    model: { provider: "claude-code", id: "claude-opus-5-5" },
    thinkingLevel: "high",
    sessionManager: { getSessionId: () => id, getSessionFile: () => undefined, getBranch: () => [] },
    isIdle: () => true,
    ...extra,
  } as any;
  t.after(() => disposeSessionState(ctx));
  t.after(() => setWorkflowAgentRunner());
  const run = async (params: Record<string, unknown>) => textOf(await claudeWorkflowTool.execute("toolu_1", params as any, undefined, undefined, ctx));
  /** Runs a script and returns the notification Claude gets. */
  const report = async (params: Record<string, unknown>) => {
    const before = notices.length;
    const launched = await run(params);
    for (let tries = 0; tries < 400 && notices.length === before; tries++) await sleep(10);
    assert.ok(notices.length > before, "no notification");
    return { launched, notice: notices.at(-1)! };
  };
  return { cwd, ctx, notices, run, report };
}

const done = (report: string, more: Partial<SubagentResult> = {}): SubagentResult => ({
  report,
  exitCode: 0,
  tokens: 2,
  outputTokens: 1,
  toolUses: 0,
  durationMs: 1,
  toolsUsed: [],
  ...more,
});
/** The task without the frame around it. */
const taskOf = (input: SubagentRunInput) => input.prompt.split("\n  ")[1]!.split("\n")[0]!;

test("checks a workflow script before anything runs", () => {
  const refusal = (source: string) => {
    try {
      parseWorkflowScript(source);
    } catch (error) {
      return (error as Error).message;
    }
    return "accepted";
  };
  assert.match(refusal("return 1"), /must be the FIRST statement/u);
  assert.match(refusal("const n = 1\nexport const meta = { name: 'a', description: 'd' }"), /must be the FIRST statement/u);
  assert.equal(refusal("export const meta = { name: n, description: 'd' }"), "meta must be a pure literal: non-literal node type in meta: Identifier");
  assert.equal(refusal("export const meta = { name: f(), description: 'd' }"), "meta must be a pure literal: non-literal node type in meta: CallExpression");
  assert.equal(refusal("export const meta = { ...x, name: 'a' }"), "meta must be a pure literal: only plain properties allowed in meta");
  assert.equal(refusal("export const meta = { name: `a${1}`, description: 'd' }"), "meta must be a pure literal: template interpolation not allowed in meta");
  assert.equal(refusal("export const meta = { name: 5, description: 'd' }"), "meta.name must be a non-empty string");
  assert.equal(refusal("export const meta = { name: 'a' }"), "meta.description must be a non-empty string");
  assert.match(refusal(`${META}const x = ;`), /^Script parse error: Unexpected token \(2:10\)\n\nconst x = ;\n {10}\^\n\nWorkflow scripts must be plain JavaScript/u);
  for (const clock of ["Date.now()", "Math.random()", "new Date()", "`${Date.now()}`"]) assert.match(refusal(`${META}return ${clock}`), /must be deterministic/u, clock);
  for (const fine of ["'Date.now()'", "new Date(5)", "`Math.random()`", "1 // new Date()"]) assert.equal(refusal(`${META}return ${fine}`), "accepted", fine);

  const { meta, body } = parseWorkflowScript("// a note\n/* and */ export const meta = { 'name': \"it\\'s\", description: 'd', phases: [{ title: 'A', n: -1.5, ok: true, no: null, }], }\nreturn 1");
  assert.deepEqual(meta, { name: "it's", description: "d", phases: [{ title: "A", n: -1.5, ok: true, no: null }] });
  assert.equal(body.split("\n").length, 3);
});

test("runs a workflow's agents and hands Claude one result", async (t) => {
  const { report, ctx } = await session(t, "workflow-run");
  const inputs: SubagentRunInput[] = [];
  let running = 0;
  let most = 0;
  setWorkflowAgentRunner(async (input) => {
    inputs.push(input);
    most = Math.max(most, ++running);
    input.onFirstResponse?.();
    await sleep(20);
    running -= 1;
    const task = taskOf(input);
    if (task.startsWith("fail")) return done("", { exitCode: 1, error: "529 overloaded" });
    if (task === "silent") return done(NO_SUBAGENT_OUTPUT);
    return done(`did ${task} <b>`, { toolUses: 1, toolsUsed: ["Bash"] });
  });
  const { launched, notice } = await report({
    args: ["a", "b"],
    script:
      META +
      "phase('Ask')\nconst found = await pipeline(args, (item, _, i) => agent(item + i, { label: 'L' + i }), (text, item) => { if (item === 'b') throw new Error('no'); return text.length })\n" +
      "const rest = await parallel([() => agent('fail this'), () => agent('silent'), async () => 7])\nlog('almost')\nreturn { found, rest }",
  });
  assert.match(launched, /^Workflow launched in background\. Task ID: w\w{8}\nSummary: Demo flow\nTranscript dir: .*\nScript file: .*\/demo-(wf_[0-9a-f]{8}-[0-9a-f]{3})\.js\n/u);
  assert.match(notice, /<status>completed<\/status>\n<summary>Dynamic workflow "Demo flow" completed<\/summary>\n<result>\{"found":\[10,null\],"rest":\[null,"",7\]\}<\/result>/u);
  assert.match(notice, /<failures>pipeline\[1\] failed: no\n\[fail this\] failed: API Error: 529 overloaded<\/failures>/u);
  assert.match(notice, /<agent_count>4<\/agent_count><agents_done>3<\/agents_done><agents_error>1<\/agents_error><agents_skipped>0<\/agents_skipped><agents_empty_result>1</u);
  assert.match(notice, /resumeFromRunId: 'wf_[^']+', args: \["a","b"\]\}\)/u);
  assert.match(notice, /<tools-used-before-summary>Bash</u);
  assert.ok(most > 1, "they run at the same time");
  assert.match(inputs[0]!.prompt, /^\[Workflow harness — computed task\] .* follows:\n  a0$/u);
  assert.equal(inputs[0]!.model, "claude-code/claude-opus-5-5");
  assert.equal(inputs[0]!.effort, "high", "the session's level");
  assert.deepEqual(inputs[0]!.disallowedTools, ["Agent"]);
  assert.match(describeWorkflowRuns(workflowRuns(ctx).values()), /^demo · Ask · 4\/4 agents · completed[\s\S]*✓ L0[\s\S]*✗ fail this: API Error: 529 overloaded[\s\S]*almost/u);
});

test("a script that goes wrong says where, and can't reach Node", async (t) => {
  const { report, run } = await session(t, "workflow-errors");
  setWorkflowAgentRunner(async () => done("ok"));
  const failure = async (body: string) => /failed: ([\s\S]*?)<\/summary>/u.exec((await report({ script: META + body })).notice)?.[1];
  assert.equal(await failure("log('x')\nthrow new Error('boom <b>')"), "Error: boom &lt;b&gt;\n    at workflow.js:3:7");
  assert.equal(await failure("throw 'plain'"), "Error: plain");
  assert.equal(await failure("return await parallel([agent('one')])"), "TypeError: parallel() expects an array of functions, not promises. Wrap each call: () =&gt; agent(...)");
  assert.equal(await failure("const a = {}; a.a = a; return a"), "TypeError: JSON.stringify cannot serialize cyclic structures.");
  assert.match((await failure("const D = Date; return D.now()"))!, /^Error: Date\.now\(\) \/ new Date\(\) are unavailable/u);
  assert.match((await failure("return await parallel(Array.from({ length: 4097 }, () => () => 1))"))!, /array length 4097 exceeds the maximum of 4096/u);
  assert.match((await failure("return await agent('one', { schema: { type: 'array' } })"))!, /received an unusable JSON Schema/u);
  assert.match((await failure("return await agent('one', { agentType: 'nope' })"))!, /^Error: agent\(\{agentType\}\): agent type 'nope' not found\. Available agents: claude, /u);
  assert.match((await failure("return agent.constructor('return process')()"))!, /EvalError/u);
  const { notice } = await report({ script: `${META}return [typeof process, typeof require, typeof fetch, typeof agent, typeof setTimeout]` });
  assert.match(notice, /<result>\["undefined","undefined","undefined","function","function"\]<\/result>/u);

  await assert.rejects(run({}), /InputValidationError: \[[\s\S]*"Must provide script, name, or scriptPath"/u);
  await assert.rejects(run({ name: "nope" }), /^Error: <tool_use_error>Workflow "nope" not found\. Available: deep-research</u);
  await assert.rejects(run({ script: "return 1" }), /^Error: <tool_use_error>Invalid workflow script: [\s\S]*Load the `workflow-authoring` skill/u);
  await assert.rejects(run({ script: `${META}return 1`, resumeFromRunId: "wf_abcdef12-345" }), /The journal for workflow run wf_abcdef12-345 is not on disk/u);
});

test("agents answer in the shape a schema asks for", async (t) => {
  const { report } = await session(t, "workflow-schema");
  const schema = "{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }";
  setWorkflowAgentRunner(async (input) => {
    assert.deepEqual(input.schema?.required, ["a"]);
    assert.match(input.systemPrompt ?? "", /StructuredOutput/u);
    return taskOf(input) === "one" ? done("", { object: { a: "x" } }) : done("just text");
  });
  assert.match((await report({ script: `${META}return (await agent('one', { schema: ${schema} })).a` })).notice, /<result>"x"<\/result>/u);
  assert.match((await report({ script: `${META}return await agent('two', { schema: ${schema} })` })).notice, /subagent completed without calling StructuredOutput/u);

  const shape = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
  assert.equal(schemaMismatch(shape, { a: "x" }), undefined);
  assert.equal(schemaMismatch(shape, { b: 1 }), "Output does not match required schema: root: must have required property 'a'");
  assert.match(schemaMismatch(shape, { a: 1 }) ?? "", /required schema: a: must be string/u);
  assert.equal(structuredOutputRetries({}), 5);
  assert.equal(structuredOutputRetries({ MAX_STRUCTURED_OUTPUT_RETRIES: "2" }), 2);
});

test("a resumed run repeats only what changed or failed", async (t) => {
  const { report, run, ctx, notices } = await session(t, "workflow-resume");
  let asked: string[] = [];
  let failing = true;
  setWorkflowAgentRunner(async (input) => {
    const task = taskOf(input);
    asked.push(task);
    await sleep(task.startsWith("a") ? 40 : 5);
    return task === "maybe" && failing ? done("", { exitCode: 1, error: "500" }) : done(`did ${task}`);
  });
  const pathOf = (text: string) => /Script file: (.*)/u.exec(text)![1]!;
  const idOf = (text: string) => /Run ID: (.*)/u.exec(text)![1]!;

  // Stages finish in another order every time; an unedited script is still served as a whole.
  const first = await report({ script: `${META}return await pipeline(['a', 'b'], (x) => agent(x + '1'), (_, x) => agent(x + '2'))` });
  assert.equal(asked.length, 4);
  asked = [];
  const again = await report({ scriptPath: pathOf(first.launched), resumeFromRunId: idOf(first.launched) });
  assert.deepEqual(asked, []);
  assert.match(again.notice, /<result>\["did a2","did b2"\]<\/result>\n<diagnostics>Resume: 4 of the journal's 4 saved results served from cache\.\n/u);

  const second = await report({ script: `${META}return [await agent('one'), await agent('maybe'), await agent('three')]` });
  assert.match(second.notice, /<result>\["did one",null,"did three"\]</u);
  asked = [];
  failing = false;
  const path = pathOf(second.launched);
  const resumed = await report({ scriptPath: path, resumeFromRunId: idOf(second.launched) });
  assert.deepEqual(asked, ["maybe", "three"]);
  assert.match(resumed.notice, /Resume: 1 of the journal's 2 saved results served from cache\. Call 2 and every call made after it ended run fresh/u);
  asked = [];
  await writeFile(path, (await readFile(path, "utf8")).replace("three", "THREE"), "utf8");
  const edited = await report({ scriptPath: path, resumeFromRunId: idOf(second.launched) });
  assert.deepEqual(asked, ["THREE"]);
  assert.match(edited.notice, /Resume: 2 of the journal's 3 saved results served from cache\. Call 3 and every call after it run fresh/u);

  // Stopping one ends its agents, and says nothing more.
  let stopped = false;
  setWorkflowAgentRunner((input) => new Promise((resolve) => input.signal!.addEventListener("abort", () => ((stopped = true), resolve(done(""))))));
  const before = notices.length;
  const launched = await run({ script: `${META}return await agent('one')` });
  const task = /Task ID: (w\w+)/u.exec(launched)![1]!;
  await sleep(300);
  await assert.rejects(run({ scriptPath: pathOf(launched), resumeFromRunId: idOf(launched) }), /is still running \(task w\w+\)\. Stop it first/u);
  assert.deepEqual(JSON.parse(textOf(await claudeTaskStopTool.execute("t", { task_id: task }, undefined, undefined, ctx))), {
    message: `Successfully stopped task: ${task} (Demo flow)`,
    task_id: task,
    task_type: "local_workflow",
    command: "Demo flow",
  });
  await sleep(50);
  assert.equal(stopped, true);
  assert.equal(notices.length, before);
});

test("runs saved workflows by name, and one workflow inside another", async (t) => {
  const { cwd, report } = await session(t, "workflow-saved");
  setWorkflowAgentRunner(async (input) => done(taskOf(input)));
  const folder = join(cwd, ".claude", "workflows");
  await mkdir(folder, { recursive: true });
  await mkdir(join(cwd, ".git"));
  await writeFile(join(folder, "mine.js"), "export const meta = { name: 'mine', description: 'My saved' }\nreturn [args, await agent('kid')]", "utf8");
  await writeFile(join(folder, "deep.js"), "export const meta = { name: 'deep', description: 'D' }\nreturn await workflow('mine')", "utf8");
  await writeFile(join(folder, "broken.js"), "nonsense", "utf8");
  assert.match((await report({ name: "mine", args: { q: 1 } })).notice, /"My saved" completed<\/summary>\n<result>\[\{"q":1\},"kid"\]</u);
  assert.match((await report({ script: `${META}return await workflow('mine', 2)` })).notice, /<result>\[2,"kid"\]</u);
  assert.match((await report({ script: `${META}return await workflow('deep')` })).notice, /nesting is limited to one level[\s\S]*<failures>▸ deep: Error: workflow\(\) cannot be called/u);
  assert.match((await report({ script: `${META}return await workflow('nope')` })).notice, /workflow\('nope'\): no workflow with that name\. Available: deep, deep-research, mine/u);
});

test("follows Claude Code's own workflow settings and limits", async (t) => {
  const { cwd } = await session(t, "workflow-settings");
  assert.deepEqual(workflowSettings(cwd), {});
  await mkdir(join(cwd, ".claude"));
  await writeFile(join(cwd, ".claude", "settings.json"), JSON.stringify({ enableWorkflows: true, disableWorkflows: true, model: "opus" }), "utf8");
  await writeFile(join(cwd, ".claude", "settings.local.json"), JSON.stringify({ enableWorkflows: false, disableWorkflows: false }), "utf8");
  assert.deepEqual(workflowSettings(cwd), { enableWorkflows: false, disableWorkflows: true });
  assert.equal(workflowConcurrency({}, 12), 10);
  assert.equal(workflowConcurrency({}, 64), 16);
  assert.equal(workflowConcurrency({}, 1), 1);
  assert.equal(workflowConcurrency({ CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: "3" }, 12), 3);
});

// ---------------------------------------------------------------- files and commands

test("an edit shows what Claude hasn't seen of a file", async (t) => {
  const { cwd, ctx } = await session(t, "edit-unseen");
  const file = join(cwd, "a.txt");
  const reset = () => writeFile(file, `${Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n")}\n`, "utf8");
  const edit = async (old_string: string, new_string: string, replace_all?: boolean) =>
    textOf(await claudeEditTool.execute("e", { file_path: "a.txt", old_string, new_string, ...(replace_all ? { replace_all } : {}) }, undefined, undefined, ctx));
  const shown = (text: string) => text.split("around your edit:\n")[1]?.replace(/\t/gu, " ").replaceAll("\n", "|");
  const updated = "The file a.txt has been updated successfully.";
  await reset();
  assert.equal(shown(await edit("line 20\nline 21", "A\nB\nC\nD")), "1 line 1|2 line 2|3 line 3|...|17 line 17|18 line 18|19 line 19|[your edit]|24 line 22|25 line 23|26 line 24");
  await reset();
  assert.equal(shown(await edit("line 60", "L60")), "1 line 1|2 line 2|3 line 3|...|57 line 57|58 line 58|59 line 59");
  assert.equal(shown(await edit("ine 30", "INE 30")), "1 line 1|2 line 2|3 line 3|...|27 line 27|28 line 28|29 line 29|30 lINE 30|31 line 31|32 line 32|33 line 33");
  await reset();
  const all = shown(await edit("line", "LN", true))!;
  assert.ok(all.startsWith("1 LN 1|2 LN 2|") && all.endsWith("|30 LN 30|..."));

  // A deleted line goes as a whole.
  await reset();
  await edit("line 5\n", "");
  await edit("line 40", "");
  const text = await readFile(file, "utf8");
  assert.ok(text.includes("line 4\nline 6\n") && text.includes("line 39\nline 41\n"));

  // Lines it has read need no showing; a whole read or its own Write makes the file known.
  await reset();
  await claudeReadTool.execute("r", { file_path: file, offset: 10, limit: 5 }, undefined, undefined, ctx);
  assert.equal(await edit("line 12\n", "L12\nL12b\n"), updated);
  assert.equal(await edit("line 14\n", "L14\n"), updated, "its lines moved with the edit above");
  assert.ok(shown(await edit("line 40\n", "L40\n")));
  assert.equal(textOf(await claudeBashTool.execute("b", { command: "cat a.txt" }, undefined, undefined, ctx)).split("\n")[0], "line 1");
  assert.equal(await edit("line 41\n", "L41\n"), `${updated} (file state is current in your context — no need to Read it back)`);

  // Someone else's change is noted, and refused where it could be overwritten.
  await writeFile(file, "x\ny\nz\n", "utf8");
  assert.match(await edit("y\n", "Y\n"), /modified on disk since you last read it.* depend on surrounding content\.\)$/u);
  assert.ok(shown(await edit("z\n", "Z\n")), "what it had read no longer counts");
  await claudeReadTool.execute("r", { file_path: file }, undefined, undefined, ctx);
  await writeFile(file, "changed\n", "utf8");
  await assert.rejects(edit("nope", "x"), /File has been modified since read/u);
  await assert.rejects(claudeWriteTool.execute("w", { file_path: file, content: "mine" }, undefined, undefined, ctx), /File has been modified since read/u);
  await assert.rejects(edit("", "new"), /Cannot create new file - file already exists/u);
  // What it wrote itself, it may change with a command of its own.
  await rm(file);
  await claudeWriteTool.execute("w", { file_path: file, content: "a\n" }, undefined, undefined, ctx);
  await claudeBashTool.execute("b", { command: "echo b >> a.txt" }, undefined, undefined, ctx);
  await claudeWriteTool.execute("w", { file_path: file, content: "c\n" }, undefined, undefined, ctx);
});

test("knows which models must read first, and what a command shows of a file", () => {
  for (const id of ["claude-opus-4-6", "claude-haiku-4-5", "claude-sonnet-4-5", "claude-opus-4-1-20250805", "claude-3-7-sonnet-latest"]) assert.equal(mustReadFirst(id), true, id);
  for (const id of ["claude-opus-4-7", "claude-sonnet-4-6", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2", undefined]) assert.equal(mustReadFirst(id), false, id);
  assert.deepEqual(viewedFile("cat -n 'a b.ts'"), { path: "a b.ts" });
  assert.deepEqual(viewedFile("head -5 a.ts"), { path: "a.ts", seen: [[1, 5]] });
  assert.deepEqual(viewedFile("sed -n '3,9p' a.ts"), { path: "a.ts", seen: [[3, 9]] });
  assert.deepEqual(viewedFile("grep -n x a.ts"), { path: "a.ts", seen: [] });
  for (const command of ["cat a.ts b.ts", "cat a.ts | head", "cd x && cat a.ts", "cat > a.ts", "echo a.ts"]) assert.equal(viewedFile(command), undefined, command);
});

test("a command that reaches its timeout goes on in the background", { skip: process.platform === "win32" }, async (t) => {
  const { ctx, notices } = await session(t, "bash-timeout");
  const bash = (command: string) => claudeBashTool.execute("toolu_b", { command, timeout: 1_000, description: "Slow" }, undefined, undefined, ctx);
  const moved = textOf(await bash("echo start; sleep 1.6; echo end"));
  assert.match(moved, /^start\nCommand did not complete within its 1s timeout and was moved to the background \(ID: b\w{8}\)\. .*If it is still running after 10m in the background, .*do not start a second copy while it runs\. To check/u);
  for (let tries = 0; tries < 200 && !notices.length; tries++) await sleep(20);
  assert.match(notices[0]!, /<tool-use-id>toolu_b<[\s\S]*<summary>Background command "Slow" completed \(exit code 0\)<\/summary>/u);
  assert.equal(await readFile(/written to: (\S+)\. /u.exec(moved)![1]!, "utf8"), "start\nend\n");

  process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  t.after(() => delete process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS);
  await assert.rejects(bash("echo out; sleep 5"), /^Error: Exit code 143\nout\nCommand timed out after 1s$/u);
  assert.deepEqual([1_500, 60_000, 90_000, 3_600_000, 65_500].map(formatDuration), ["1s", "1m", "1m 30s", "1h", "1m 6s"]);
});
