import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import claudeCodeExtension from "../src/index.ts";
import {
  CLAUDE_CODE_TOOL_DESCRIPTIONS,
  CLAUDE_CODE_TOOL_NAMES,
  isClaudeCodeTool,
} from "../src/claude-tools/names.ts";
import { expandDisallowedTools, formatSubagentHandback, loadAgentDefinition, resolveAgentModel } from "../src/claude-tools/agents.ts";
import { describeCron, nextCronDate, parseCronExpression } from "../src/claude-tools/schedule.ts";
import { replaceAt, shiftSeen } from "../src/claude-tools/file-state.ts";
import { matchGlob } from "../src/claude-tools/search.ts";
import { expandSkillBody } from "../src/claude-tools/skill.ts";
import {
  bindToolRuntime,
  disposeSessionState,
  ensureTaskDir,
  ENVIRONMENT_UPDATE_MESSAGE,
  FINDINGS_ENTRY_TYPE,
  getSessionState,
  SKILL_INSTRUCTIONS_MESSAGE,
  TASK_NOTIFICATION_MESSAGE,
  TASKS_ENTRY_TYPE,
} from "../src/claude-tools/state.ts";
import {
  claudeBashTool,
  claudeCronCreateTool,
  claudeCronDeleteTool,
  claudeCronListTool,
  claudeDesignSyncTool,
  claudeEditTool,
  claudeEnterWorktreeTool,
  claudeExitWorktreeTool,
  claudeGlobTool,
  claudeGrepTool,
  claudeListAgentsTool,
  claudeMonitorTool,
  claudeNotebookEditTool,
  claudePushNotificationTool,
  claudeReadTool,
  claudeReportFindingsTool,
  claudeScheduleWakeupTool,
  claudeSendMessageTool,
  claudeSkillTool,
  claudeTaskCreateTool,
  claudeTaskGetTool,
  claudeTaskListTool,
  claudeTaskStopTool,
  claudeTaskUpdateTool,
  claudeWriteTool,
  formatNotebookCells,
  parsePdfPageRange,
} from "../src/claude-tools/tools.ts";
import {
  buildWebSearchServerTool,
  executeWebFetch,
  executeWebSearch,
  formatAnthropicWebSearchResponse,
  htmlToMarkdown,
  normalizeWebFetchUrl,
  WEB_FETCH_USER_AGENT,
} from "../src/claude-tools/web.ts";

const execFileAsync = promisify(execFile);

async function tempDir(t: test.TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-cc-parity-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function makeCtx(cwd: string, sessionId: string, extras: Record<string, unknown> = {}) {
  return {
    cwd,
    hasUI: false,
    ui: { notify() {} },
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => undefined,
      getSessionDir: () => undefined,
      getBranch: () => [],
    },
    ...extras,
  } as any;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

// ---------------------------------------------------------------- Re-registration & codemode parity

test("re-registers captured Claude Code definitions so direct, codemode on, and codemode only all see them", async (t) => {
  const root = await tempDir(t);
  const script = join(root, "fake-claude.mjs");
  await writeFile(
    script,
    [
      "#!/usr/bin/env node",
      'import { readFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      'if (args[0] === "auth") {',
      '  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));',
      "  process.exit(0);",
      "}",
      'const append = readFileSync(args[args.indexOf("--append-system-prompt-file") + 1], "utf8");',
      'const requested = args[args.indexOf("--tools") + 1].split(",").filter(Boolean);',
      "const body = {",
      '  model: args[args.indexOf("--model") + 1],',
      "  system: [",
      '    { type: "text", text: "You are Claude Code." },',
      '    { type: "text", text: "Harness rules\\n\\n" + append },',
      "  ],",
      "  tools: requested.map((name) => ({",
      "    name,",
      '    description: "CAPTURED_CC_DESC_" + name,',
      "    input_schema: {",
      '      $schema: "https://json-schema.org/draft/2020-12/schema",',
      '      type: "object",',
      '      properties: { captured_param: { type: "string" } },',
      "      additionalProperties: false,",
      "    },",
      "  })),",
      '  messages: [{ role: "user", content: "hi" }],',
      "};",
      'const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", body: JSON.stringify(body) });',
      "process.exit(res.status === 400 ? 1 : 2);",
    ].join("\n"),
    "utf8",
  );
  await chmod(script, 0o755);

  const prevCmd = process.env.PI_CLAUDE_CODE_COMMAND;
  const prevTools = process.env.PI_CLAUDE_CODE_TOOLS;
  process.env.PI_CLAUDE_CODE_COMMAND = script;
  delete process.env.PI_CLAUDE_CODE_TOOLS;
  t.after(() => {
    if (prevCmd === undefined) delete process.env.PI_CLAUDE_CODE_COMMAND;
    else process.env.PI_CLAUDE_CODE_COMMAND = prevCmd;
    if (prevTools !== undefined) process.env.PI_CLAUDE_CODE_TOOLS = prevTools;
  });

  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const definitions = new Map<string, any>();
  let active = ["codemode", "read", "bash", "edit", "write"];
  const pi = {
    registerProvider() {},
    registerCommand() {},
    registerTool: (tool: any) => definitions.set(tool.name, tool),
    on: (name: string, fn: any) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => (active = [...names]),
    sendMessage() {},
    appendEntry() {},
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    getSettings: () => ({ codemode: { mode: "only" } }),
  };
  claudeCodeExtension(pi as never);

  const emit = async (name: string, event: any, ctx: any) => {
    const out = [];
    for (const h of handlers.get(name) ?? []) out.push(await h(event, ctx));
    return out;
  };

  // A claude-code model under codemode "only":
  const ctx = makeCtx(root, "re-reg-direct", {
    model: { provider: "claude-code", api: "claude-code-stream-json", id: "claude-haiku-5-5" },
  });
  t.after(() => disposeSessionState(ctx));

  await emit("session_start", {}, ctx);
  await emit("input", { text: "hi" }, ctx);

  // Pi's registered tool definitions now carry Claude Code's captured descriptions & schemas
  // (stripped of $schema), so codemode's "only" system prompt section sees them on turn 1.
  assert.equal(definitions.get("Read").description, "CAPTURED_CC_DESC_Read");
  assert.equal(definitions.get("Bash").description, "CAPTURED_CC_DESC_Bash");
  assert.equal(definitions.get("WebFetch").description, "CAPTURED_CC_DESC_WebFetch");
  assert.equal(definitions.get("WebFetch").exposure, "deferred");
  assert.ok(definitions.get("Bash").outputSchema, "Bash keeps Pi structured outputSchema for codemode scripts");
  assert.equal(definitions.get("Bash").parameters.$schema, undefined);
  assert.ok(definitions.get("Bash").parameters.properties.captured_param);

  // Re-registered descriptions are STILL recognised by isClaudeCodeTool (including codemode "on" suffix),
  // while third-party tools with the same name are NOT.
  assert.equal(isClaudeCodeTool({ name: "Read", description: "CAPTURED_CC_DESC_Read" }), true);
  assert.equal(
    isClaudeCodeTool({ name: "Bash", description: "CAPTURED_CC_DESC_Bash\n\nCodemode: tools.Bash(args) resolves to ..." }),
    true,
  );
  assert.equal(isClaudeCodeTool({ name: "Read", description: "Another extension's Read" }), false);

  // Another claude-code model (its own capture) under codemode too.
  const ccCtx = makeCtx(root, "re-reg-cc", {
    model: { provider: "claude-code", api: "claude-code-stream-json", id: "claude-opus-5-5" },
  });
  t.after(() => disposeSessionState(ccCtx));
  await emit("model_select", {}, ccCtx);
  await emit("input", { text: "hello" }, ccCtx);
  assert.equal(definitions.get("Grep").description, "CAPTURED_CC_DESC_Grep");
});

// ---------------------------------------------------------------- Read / Edit / Write parity

test("Read enforces 256KB cap, allow_large, empty/offset reminders, binary detection, notebooks, and PDF ranges", async (t) => {
  const root = await tempDir(t);
  const ctx = makeCtx(root, "read-parity");
  t.after(() => disposeSessionState(ctx));

  await writeFile(join(root, "empty.txt"), "", "utf8");
  assert.match(textOf(await claudeReadTool.execute("1", { file_path: join(root, "empty.txt") }, undefined, undefined, ctx)), /contents are empty/u);

  await writeFile(join(root, "short.txt"), "a\nb", "utf8");
  assert.match(
    textOf(await claudeReadTool.execute("2", { file_path: join(root, "short.txt"), offset: 10 }, undefined, undefined, ctx)),
    /shorter than the provided offset \(10\)\. The file has 2 lines/u,
  );

  await writeFile(join(root, "bin.dat"), Buffer.from([0x89, 0x00, 0x01, 0x02]));
  await assert.rejects(
    claudeReadTool.execute("3", { file_path: join(root, "bin.dat") }, undefined, undefined, ctx),
    /cannot read binary files/u,
  );

  await mkdir(join(root, "sub"));
  await assert.rejects(
    claudeReadTool.execute("4", { file_path: join(root, "sub") }, undefined, undefined, ctx),
    /EISDIR/u,
  );

  await writeFile(join(root, "big.txt"), "x".repeat(300_000), "utf8");
  await assert.rejects(
    claudeReadTool.execute("5", { file_path: join(root, "big.txt") }, undefined, undefined, ctx),
    /exceeds maximum allowed size \(256KB\).*allow_large: true/u,
  );
  const allowed = await claudeReadTool.execute("6", { file_path: join(root, "big.txt"), allow_large: true }, undefined, undefined, ctx);
  assert.ok(textOf(allowed).length > 299_000);

  // Notebook read formats cells with outputs
  const nb = {
    cells: [
      { id: "c1", cell_type: "markdown", metadata: {}, source: ["# Title"] },
      {
        id: "c2",
        cell_type: "code",
        metadata: {},
        source: ["print(1)"],
        outputs: [{ output_type: "stream", name: "stdout", text: ["1\n"] }],
      },
    ],
    metadata: {},
    nbformat: 4,
    nbformat_minor: 5,
  };
  await writeFile(join(root, "nb.ipynb"), JSON.stringify(nb), "utf8");
  const nbRead = textOf(await claudeReadTool.execute("7", { file_path: join(root, "nb.ipynb") }, undefined, undefined, ctx));
  assert.match(nbRead, /<cell id="c1"><cell_type>markdown<\/cell_type># Title<\/cell id="c1">/u);
  assert.match(nbRead, /<cell id="c2">print\(1\)<\/cell id="c2">/u);
  assert.match(nbRead, /\n1/u);
  assert.ok(formatNotebookCells(JSON.stringify(nb)).length > 0);

  // PDF page range parsing
  assert.deepEqual(parsePdfPageRange("3"), { first: 3, last: 3 });
  assert.deepEqual(parsePdfPageRange("1-5"), { first: 1, last: 5 });
  assert.throws(() => parsePdfPageRange("1-25"), /maximum of 20 pages/u);
  assert.throws(() => parsePdfPageRange("bad"), /Invalid pages/u);
});

test("Edit and Write enforce prior Read, report modified-on-disk, and match Claude Code wording", async (t) => {
  const root = await tempDir(t);
  const ctx = makeCtx(root, "edit-write-parity");
  t.after(() => disposeSessionState(ctx));

  const file = join(root, "doc.txt");
  await writeFile(file, "alpha\nalpha\nbeta\n", "utf8");

  // Older models must read an existing file before they change it.
  const older = { ...ctx, model: { provider: "claude-code", id: "claude-opus-4-6" } } as any;
  await assert.rejects(
    claudeEditTool.execute("1", { file_path: file, old_string: "beta", new_string: "BETA" }, undefined, undefined, older),
    /File has not been read yet/u,
  );
  await assert.rejects(
    claudeWriteTool.execute("2", { file_path: file, content: "overwrite" }, undefined, undefined, older),
    /File has not been read yet/u,
  );

  // New file Write succeeds without prior Read and records state
  const fresh = join(root, "fresh.txt");
  const created = textOf(await claudeWriteTool.execute("3", { file_path: fresh, content: "hello" }, undefined, undefined, ctx));
  assert.match(created, /File created successfully at: .*no need to Read it back/u);
  const updated = textOf(await claudeWriteTool.execute("4", { file_path: fresh, content: "hello2" }, undefined, undefined, ctx));
  assert.match(updated, /has been updated successfully\. \(file state is current/u);

  // Read doc.txt, then test duplicate error, external modification note, and replace_all
  await claudeReadTool.execute("5", { file_path: file }, undefined, undefined, ctx);
  await assert.rejects(
    claudeEditTool.execute("6", { file_path: file, old_string: "alpha", new_string: "A" }, undefined, undefined, ctx),
    /Found 2 matches.*replace_all is false/u,
  );
  await assert.rejects(
    claudeEditTool.execute("7", { file_path: file, old_string: "beta", new_string: "beta" }, undefined, undefined, ctx),
    /exactly the same/u,
  );

  // External modification on disk -> clean edit succeeds with modified-on-disk note
  await writeFile(file, "alpha\nalpha\nbeta\nextra\n", "utf8");
  const modEdit = textOf(
    await claudeEditTool.execute("8", { file_path: file, old_string: "beta", new_string: "BETA" }, undefined, undefined, ctx),
  );
  assert.match(modEdit, /modified on disk since you last read it/u);

  const allEdit = textOf(
    await claudeEditTool.execute("9", { file_path: file, old_string: "alpha", new_string: "A", replace_all: true }, undefined, undefined, ctx),
  );
  assert.match(allEdit, /All occurrences were successfully replaced/u);
  assert.equal(await readFile(file, "utf8"), "A\nA\nBETA\nextra\n");
});

// ---------------------------------------------------------------- Bash parity (persistent cd + background + TaskStop)

test("lines Claude has seen move by as many lines as an edit above them added", () => {
  const original = Array.from({ length: 30 }, (_, index) => `line${index + 1}`).join("\n");
  const edits = [
    ["line2\n", "line2\na\n"],
    ["line2\n", ""],
    ["line2", "a\nline2"],
    ["ne2", "ne2\na"],
    // Only one of the two texts ends in a newline.
    ["line2\nline3\n", "x"],
    ["line2", "line2\na\n"],
  ] as const;
  for (const [oldText, newText] of edits) {
    const { next, regions } = replaceAt(original, [original.indexOf(oldText)], oldText, newText);
    const first = next.split("\n").indexOf("line10") + 1;
    assert.deepEqual(shiftSeen([[10, 20]], regions), [[first, first + 10]], JSON.stringify([oldText, newText]));
  }
});

test("Bash persists cd inside workspace, resets outside, and supports run_in_background with TaskStop", async (t) => {
  if (process.platform === "win32") return;
  const root = await tempDir(t);
  await mkdir(join(root, "sub"));
  const sent: any[] = [];
  bindToolRuntime({ sendMessage: (m: any, o: any) => sent.push({ m, o }), appendEntry() {} } as any);
  const ctx = makeCtx(root, "bash-parity");
  t.after(() => disposeSessionState(ctx));

  // Persistent cd inside workspace
  const cdIn = textOf(await claudeBashTool.execute("1", { command: "cd sub && pwd" }, undefined, undefined, ctx));
  assert.equal(cdIn.trim(), join(root, "sub"));
  const pwdAfter = textOf(await claudeBashTool.execute("2", { command: "pwd" }, undefined, undefined, ctx));
  assert.equal(pwdAfter.trim(), join(root, "sub"));

  // cd outside workspace resets to primaryCwd with Claude Code's note
  const cdOut = textOf(await claudeBashTool.execute("3", { command: "cd /tmp && pwd" }, undefined, undefined, ctx));
  assert.ok(cdOut.includes("Shell cwd was reset to " + root), "expected cwd reset note");
  const pwdReset = textOf(await claudeBashTool.execute("4", { command: "pwd" }, undefined, undefined, ctx));
  assert.equal(pwdReset.trim(), root);

  // Empty exit 0 output & non-zero exit formatting with structuredContent preserved
  assert.equal(
    textOf(await claudeBashTool.execute("5", { command: "true" }, undefined, undefined, ctx)),
    "(Bash completed with no output)",
  );
  const fail = (await claudeBashTool.execute("6", { command: "echo oops; exit 3" }, undefined, undefined, ctx)) as any;
  assert.equal(fail.isError, true);
  assert.match(textOf(fail), /^Exit code 3\noops$/u);
  assert.equal(fail.structuredContent.exit_code, 3);

  // Background command emits <task-notification> on completion
  const bg = textOf(
    await claudeBashTool.execute("7", { command: "echo bg-hello", run_in_background: true }, undefined, undefined, ctx),
  );
  const bgId = /background with ID: (\w+)/u.exec(bg)?.[1];
  assert.ok(bgId);
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(
    sent.some((s) => s.m.customType === TASK_NOTIFICATION_MESSAGE && s.m.content.includes("<task-id>" + bgId + "</task-id>") && s.m.content.includes("completed")),
    "background completion sends <task-notification>",
  );

  // Long background command can be stopped via TaskStop
  const bgLong = textOf(
    await claudeBashTool.execute("8", { command: "sleep 30", run_in_background: true }, undefined, undefined, ctx),
  );
  const longId = /background with ID: (\w+)/u.exec(bgLong)?.[1]!;
  const stopped = JSON.parse(textOf(await claudeTaskStopTool.execute("9", { task_id: longId }, undefined, undefined, ctx)));
  assert.equal(stopped.task_id, longId);
  assert.equal(stopped.task_type, "local_bash");
});

// ---------------------------------------------------------------- Glob & Grep parity

test("Glob and Grep match Claude Code modes, flags, and pagination", async (t) => {
  const root = await tempDir(t);
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "a.ts"), "export const hello = 1;\nexport const world = 2;\n", "utf8");
  await writeFile(join(root, "src", "b.ts"), "const HELLO = 3;\n", "utf8");
  await writeFile(join(root, "README.md"), "hello readme\n", "utf8");
  const ctx = makeCtx(root, "search-parity");
  t.after(() => disposeSessionState(ctx));

  // Glob
  const globRel = textOf(await claudeGlobTool.execute("1", { pattern: "**/*.ts" }, undefined, undefined, ctx));
  assert.match(globRel, /src\/a\.ts/u);
  assert.match(globRel, /src\/b\.ts/u);
  const globAbs = textOf(await claudeGlobTool.execute("2", { pattern: "**/*.ts", path: root }, undefined, undefined, ctx));
  assert.ok(globAbs.includes(join(root, "src", "a.ts")));
  assert.equal(textOf(await claudeGlobTool.execute("3", { pattern: "*.nomatch" }, undefined, undefined, ctx)), "No files found");
  assert.equal(matchGlob("src/a.ts", "**/*.{ts,tsx}"), true);
  assert.equal(matchGlob("src/a.js", "**/*.{ts,tsx}"), false);

  // Grep: files_with_matches (default), content (-i, -n:false, head_limit, offset), count
  const files = textOf(await claudeGrepTool.execute("4", { pattern: "hello" }, undefined, undefined, ctx));
  assert.match(files, /^Found 2 files\n/u);

  const content = textOf(
    await claudeGrepTool.execute("5", { pattern: "hello", output_mode: "content", "-i": true, glob: "*.ts" }, undefined, undefined, ctx),
  );
  assert.match(content, /src\/a\.ts:1:export const hello = 1;/u);
  assert.match(content, /src\/b\.ts:1:const HELLO = 3;/u);

  const noNums = textOf(
    await claudeGrepTool.execute("6", { pattern: "world", output_mode: "content", "-n": false }, undefined, undefined, ctx),
  );
  assert.equal(noNums.trim(), "src/a.ts:export const world = 2;");

  const paginated = textOf(
    await claudeGrepTool.execute("7", { pattern: "hello", output_mode: "content", "-i": true, head_limit: 1, offset: 1 }, undefined, undefined, ctx),
  );
  assert.match(paginated, /\[Showing results with pagination = limit: 1, offset: 1\]/u);

  const counts = textOf(await claudeGrepTool.execute("8", { pattern: "hello", output_mode: "count", "-i": true }, undefined, undefined, ctx));
  assert.match(counts, /Found 3 total occurrences across 3 files\./u);

  assert.equal(textOf(await claudeGrepTool.execute("9", { pattern: "zzzzz", output_mode: "content" }, undefined, undefined, ctx)), "No matches found");

  // Long minified lines are truncated per line, and huge output is capped in bytes.
  const hugeLine = "MATCH_" + "x".repeat(3_000);
  await writeFile(join(root, "src", "minified.js"), `${hugeLine}\n`, "utf8");
  const truncLine = textOf(
    await claudeGrepTool.execute("10", { pattern: "MATCH_", output_mode: "content", path: join(root, "src", "minified.js") }, undefined, undefined, ctx),
  );
  assert.match(truncLine, /\[line truncated at 2000 characters\]/u);
  assert.ok(truncLine.length < 2_200);

  // Byte cap protects context when many long lines match.
  const manyLines = Array.from({ length: 120 }, (_, i) => `BULK_${i}_` + "y".repeat(1_500)).join("\n") + "\n";
  await writeFile(join(root, "src", "bulk.txt"), manyLines, "utf8");
  const truncBulk = textOf(
    await claudeGrepTool.execute("11", { pattern: "BULK_", output_mode: "content", path: join(root, "src", "bulk.txt"), head_limit: 0 }, undefined, undefined, ctx),
  );
  assert.match(truncBulk, /\[Output truncated at 100 KB/u);
  assert.ok(Buffer.byteLength(truncBulk, "utf8") < 105_000);

  // Glob truncates after 100 matches with Claude Code's note.
  const manyDir = join(root, "many");
  await mkdir(manyDir);
  await Promise.all(Array.from({ length: 105 }, (_, i) => writeFile(join(manyDir, `f${String(i).padStart(3, "0")}.txt`), "x", "utf8")));
  const globMany = textOf(await claudeGlobTool.execute("12", { pattern: "*.txt", path: manyDir }, undefined, undefined, ctx));
  const globLines = globMany.split("\n");
  assert.equal(globLines.length, 101);
  assert.match(globLines.at(-1)!, /Results are truncated/u);
});

// ---------------------------------------------------------------- NotebookEdit parity

test("NotebookEdit enforces prior Read and supports replace, insert, and delete", async (t) => {
  const root = await tempDir(t);
  const nbPath = join(root, "test.ipynb");
  await writeFile(
    nbPath,
    JSON.stringify({
      cells: [{ id: "c1", cell_type: "code", metadata: {}, source: ["x = 1"], outputs: [], execution_count: 1 }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    }),
    "utf8",
  );
  const ctx = makeCtx(root, "nb-parity");
  t.after(() => disposeSessionState(ctx));

  await assert.rejects(
    claudeNotebookEditTool.execute("1", { notebook_path: nbPath, cell_id: "c1", new_source: "x = 2" }, undefined, undefined, ctx),
    /File has not been read yet/u,
  );
  await claudeReadTool.execute("2", { file_path: nbPath }, undefined, undefined, ctx);

  assert.equal(
    textOf(await claudeNotebookEditTool.execute("3", { notebook_path: nbPath, cell_id: "c1", new_source: "x = 2" }, undefined, undefined, ctx)),
    "Updated cell c1 with x = 2",
  );
  const ins = textOf(
    await claudeNotebookEditTool.execute(
      "4",
      { notebook_path: nbPath, cell_id: "c1", new_source: "# Heading", cell_type: "markdown", edit_mode: "insert" },
      undefined,
      undefined,
      ctx,
    ),
  );
  const insertedId = /^Inserted cell ([0-9a-f]+) with # Heading$/u.exec(ins)?.[1];
  assert.ok(insertedId);

  assert.equal(
    textOf(
      await claudeNotebookEditTool.execute(
        "5",
        { notebook_path: nbPath, cell_id: insertedId!, new_source: "", edit_mode: "delete" },
        undefined,
        undefined,
        ctx,
      ),
    ),
    "Deleted cell " + insertedId,
  );
  const saved = JSON.parse(await readFile(nbPath, "utf8"));
  assert.equal(saved.cells.length, 1);
  assert.equal(saved.cells[0].source.join(""), "x = 2");
});

// ---------------------------------------------------------------- Skill parity

test("Skill loads instructions, expands $ARGUMENTS, and steers follow-up message", async (t) => {
  const root = await tempDir(t);
  const skillDir = join(root, "skills", "demo");
  await mkdir(skillDir, { recursive: true });
  const skillFile = join(skillDir, "SKILL.md");
  await writeFile(skillFile, "---\nname: demo\ndescription: demo\n---\n\nRun step with $ARGUMENTS.\n", "utf8");

  const sent: any[] = [];
  bindToolRuntime({ sendMessage: (m: any, o: any) => sent.push({ m, o }), appendEntry() {} } as any);
  const ctx = makeCtx(root, "skill-parity");
  t.after(() => disposeSessionState(ctx));
  getSessionState(ctx).skills = [
    { name: "demo", description: "demo", filePath: skillFile, baseDir: skillDir, sourceInfo: {} as any, disableModelInvocation: false },
  ];

  assert.equal(expandSkillBody("---\nname: a\n---\nBody.", "foo"), "Body.\n\n\nARGUMENTS: foo");
  assert.equal(expandSkillBody("Use $ARGUMENTS[0] and $1.", "one two"), "Use one and two.");

  const res = textOf(await claudeSkillTool.execute("1", { skill: "/demo", args: "hello world" }, undefined, undefined, ctx));
  assert.equal(res, "Launching skill: demo");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].m.customType, SKILL_INSTRUCTIONS_MESSAGE);
  assert.match(sent[0].m.content, /Base directory for this skill: .*demo\n\nRun step with hello world\./u);

  await assert.rejects(claudeSkillTool.execute("2", { skill: "nonexistent" }, undefined, undefined, ctx), /Unknown skill/u);
});

// ---------------------------------------------------------------- Task* parity

test("TaskCreate, TaskGet, TaskList, TaskUpdate persist and manage blockers/metadata", async (t) => {
  const root = await tempDir(t);
  const entries: any[] = [];
  bindToolRuntime({ sendMessage() {}, appendEntry: (type: string, data: any) => entries.push({ type, data }) } as any);
  const ctx = makeCtx(root, "tasks-parity");
  t.after(() => disposeSessionState(ctx));

  assert.equal(textOf(await claudeTaskListTool.execute("0", {}, undefined, undefined, ctx)), "No tasks found");
  assert.equal(
    textOf(await claudeTaskCreateTool.execute("1", { subject: "First", description: "do 1" }, undefined, undefined, ctx)),
    "Task #1 created successfully: First",
  );
  assert.equal(
    textOf(await claudeTaskCreateTool.execute("2", { subject: "Second", description: "do 2" }, undefined, undefined, ctx)),
    "Task #2 created successfully: Second",
  );
  assert.equal(
    textOf(await claudeTaskUpdateTool.execute("3", { taskId: "1", status: "in_progress", metadata: { a: 1, b: 2 } }, undefined, undefined, ctx)),
    "Updated task #1 status, metadata",
  );
  assert.equal(
    textOf(await claudeTaskUpdateTool.execute("4", { taskId: "2", addBlockedBy: ["1"] }, undefined, undefined, ctx)),
    "Updated task #2 blockedBy",
  );
  assert.equal(
    textOf(await claudeTaskListTool.execute("5", {}, undefined, undefined, ctx)),
    "#1 [in_progress] First\n#2 [pending] Second [blocked by #1]",
  );
  await claudeTaskUpdateTool.execute("6", { taskId: "1", status: "completed", metadata: { b: null } }, undefined, undefined, ctx);
  assert.match(textOf(await claudeTaskGetTool.execute("7", { taskId: "1" }, undefined, undefined, ctx)), /Metadata: \{"a":1\}/u);
  assert.equal(
    textOf(await claudeTaskListTool.execute("8", {}, undefined, undefined, ctx)),
    "#1 [completed] First\n#2 [pending] Second",
  );
  assert.equal(
    textOf(await claudeTaskUpdateTool.execute("9", { taskId: "2", status: "deleted" }, undefined, undefined, ctx)),
    "Updated task #2 deleted",
  );
  assert.ok(entries.some((e) => e.type === TASKS_ENTRY_TYPE));
});

// ---------------------------------------------------------------- Monitor parity

test("Monitor streams stdout lines as batched <task-notification> events and ends cleanly", async (t) => {
  if (process.platform === "win32") return;
  const root = await tempDir(t);
  const sent: any[] = [];
  bindToolRuntime({ sendMessage: (m: any, o: any) => sent.push({ m, o }), appendEntry() {} } as any);
  const ctx = makeCtx(root, "monitor-parity");
  t.after(() => disposeSessionState(ctx));

  const started = textOf(
    await claudeMonitorTool.execute(
      "1",
      { description: "ticks", timeout_ms: 5000, command: "echo tick1; echo tick2" },
      undefined,
      undefined,
      ctx,
    ),
  );
  assert.match(started, /Monitor started \(task b\w+, expires in 5s/u);
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(sent.some((s) => s.m.content.includes("tick1") && s.m.content.includes("tick2")));
  assert.ok(sent.some((s) => s.m.content.includes('Monitor "ticks" stream ended')));
});

// ---------------------------------------------------------------- Cron* & ScheduleWakeup parity

test("CronCreate/List/Delete and ScheduleWakeup parse schedules and cancel cleanly", async (t) => {
  const root = await tempDir(t);
  const ctx = makeCtx(root, "sched-parity");
  t.after(() => disposeSessionState(ctx));

  const parsed = parseCronExpression("*/15 9-17 * * 1-5");
  assert.ok(parsed.minutes.has(0) && parsed.minutes.has(45));
  assert.equal(describeCron("*/5 * * * *"), "Every 5 minutes");
  assert.equal(describeCron("7 9 * * *"), "Every day at 9:07 AM");
  const next = nextCronDate("*/5 * * * *", new Date(2026, 0, 1, 10, 2, 0));
  assert.equal(next.getMinutes(), 5);

  assert.equal(textOf(await claudeCronListTool.execute("0", {}, undefined, undefined, ctx)), "No scheduled jobs.");
  const oneShot = textOf(
    await claudeCronCreateTool.execute("1a", { cron: "7 9 * * *", prompt: "once", recurring: false }, undefined, undefined, ctx),
  );
  assert.match(oneShot, /^Scheduled one-shot task \w+ \(Every day at 9:07 AM\)/u);
  await claudeCronDeleteTool.execute("1b", { id: /task (\w+)/u.exec(oneShot)![1]! }, undefined, undefined, ctx);
  const created = textOf(
    await claudeCronCreateTool.execute("1", { cron: "7 9 * * *", prompt: "check build", recurring: true }, undefined, undefined, ctx),
  );
  const jobId = /Scheduled recurring job ([0-9a-f]+)/u.exec(created)?.[1];
  assert.ok(jobId);
  assert.match(textOf(await claudeCronListTool.execute("2", {}, undefined, undefined, ctx)), new RegExp(jobId!));
  assert.match(textOf(await claudeCronDeleteTool.execute("3", { id: jobId! }, undefined, undefined, ctx)), /Deleted scheduled job/u);
  await assert.rejects(claudeCronDeleteTool.execute("4", { id: "missing" }, undefined, undefined, ctx), /No scheduled job/u);

  const wake = textOf(
    await claudeScheduleWakeupTool.execute("5", { delaySeconds: 10, reason: "check", prompt: "loop" }, undefined, undefined, ctx),
  );
  const seconds = Number(/\(in (\d+)s\)/u.exec(wake)?.[1]);
  assert.ok(seconds >= 60 && seconds <= 120, "delaySeconds below 60 is clamped to 60, and it wakes on a whole minute");
  assert.match(wake, /Next wakeup scheduled for \d\d:\d\d:00 /u);
  const stopped = textOf(await claudeScheduleWakeupTool.execute("6", { stop: true }, undefined, undefined, ctx));
  assert.match(stopped, /^Cancelled the pending wakeup\.$/u);
});

// ---------------------------------------------------------------- EnterWorktree / ExitWorktree parity

test("EnterWorktree and ExitWorktree switch working directory and clean up git worktrees", async (t) => {
  if (process.platform === "win32") return;
  const root = await tempDir(t);
  await execFileAsync("git", ["init", "-q"], { cwd: root });
  await writeFile(join(root, "a.txt"), "hello\n", "utf8");
  await execFileAsync("git", ["add", "-A"], { cwd: root });
  await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "init"], { cwd: root });

  const sent: any[] = [];
  bindToolRuntime({ sendMessage: (m: any, o: any) => sent.push({ m, o }), appendEntry() {} } as any);
  const ctx = makeCtx(root, "wt-parity");
  t.after(() => disposeSessionState(ctx));

  // No-op outside a worktree
  await assert.rejects(claudeExitWorktreeTool.execute("0", { action: "keep" }, undefined, undefined, ctx), /No-op: there is no active EnterWorktree session/u);

  const entered = textOf(await claudeEnterWorktreeTool.execute("1", { name: "feat-1" }, undefined, undefined, ctx));
  assert.match(entered, /Created worktree at .*worktrees\/feat-1.*on branch “worktree-feat-1”/u);

  // Bash now runs inside the worktree
  const pwd = textOf(await claudeBashTool.execute("2", { command: "pwd" }, undefined, undefined, ctx));
  assert.equal(pwd.trim(), join(root, ".claude", "worktrees", "feat-1"));

  // Dirty check blocks removal unless discard_changes: true
  await writeFile(join(root, ".claude", "worktrees", "feat-1", "dirty.txt"), "x", "utf8");
  await assert.rejects(
    claudeExitWorktreeTool.execute("3", { action: "remove" }, undefined, undefined, ctx),
    /Worktree has 1 uncommitted file\. Removing will discard this work permanently/u,
  );
  const exited = textOf(await claudeExitWorktreeTool.execute("4", { action: "remove", discard_changes: true }, undefined, undefined, ctx));
  assert.match(exited, /Exited and removed worktree at “.*”\. Discarded 1 uncommitted file\. Session is now back/u);
  assert.equal(textOf(await claudeBashTool.execute("5", { command: "pwd" }, undefined, undefined, ctx)).trim(), root);
  assert.ok(sent.filter((s) => s.m.customType === ENVIRONMENT_UPDATE_MESSAGE).length >= 2);
});

// ---------------------------------------------------------------- WebFetch & WebSearch parity

test("WebFetch upgrades http->https, rejects localhost, reports cross-host redirects, and caches markdown", async (t) => {
  const root = await tempDir(t);
  const ctx = makeCtx(root, "web-parity");
  t.after(() => disposeSessionState(ctx));

  assert.equal(normalizeWebFetchUrl("http://example.com/page").toString(), "https://example.com/page");
  assert.throws(() => normalizeWebFetchUrl("http://localhost:3000"), /cannot fetch localhost/u);
  assert.throws(() => normalizeWebFetchUrl("http://intranet/x"), /without a dot/u);

  assert.match(htmlToMarkdown('<h1>Title</h1><p>Hello <a href="https://a.test">world</a></p><script>bad()</script>'), /# Title/u);
  assert.doesNotMatch(htmlToMarkdown("<script>bad()</script><p>ok</p>"), /bad/u);

  // Cross-host redirect is returned rather than followed
  const redirectText = await executeWebFetch(
    { url: "https://example.com/old", prompt: "title" },
    ctx,
    undefined,
    async () => new Response(null, { status: 302, headers: { location: "https://other.org/new" } }),
  );
  assert.match(redirectText, /REDIRECT DETECTED.*https:\/\/other\.org\/new/u);

  // Successful fetch + 15-min cache hit + model summarization
  let fetchCalls = 0;
  const userAgents: string[] = [];
  const ctxWithModel = makeCtx(root, "web-parity-model", {
    model: { provider: "test", api: "anthropic-messages", id: "claude-haiku-5-5" },
    modelRegistry: {
      getAvailable: () => [{ provider: "test", api: "anthropic-messages", id: "claude-haiku-5-5" }],
      complete: async () => ({ content: [{ type: "text", text: "Summary: Example Page" }] }),
    },
  });
  t.after(() => disposeSessionState(ctxWithModel));
  const mockFetch = async (_url: string | URL | Request, init?: RequestInit) => {
    fetchCalls++;
    userAgents.push(new Headers(init?.headers).get("user-agent") ?? "");
    return new Response("<html><body><h1>Example</h1><p>Body text</p></body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  };
  assert.equal(await executeWebFetch({ url: "http://example.com/a", prompt: "summarize" }, ctxWithModel, undefined, mockFetch), "Summary: Example Page");
  assert.equal(await executeWebFetch({ url: "https://example.com/a", prompt: "summarize" }, ctxWithModel, undefined, mockFetch), "Summary: Example Page");
  assert.equal(fetchCalls, 1, "second fetch hits 15-minute URL cache");
  // WebFetch names Pi honestly instead of posing as Claude Code.
  assert.deepEqual(userAgents, [WEB_FETCH_USER_AGENT]);
  assert.equal(WEB_FETCH_USER_AGENT, "pi-claude-code/0.1 (compatible; Pi coding agent)");
  assert.doesNotMatch(userAgents[0]!, /ClaudeCode|claude\.ai|Mozilla/u);

  // WebSearch builds Anthropic's native web_search_20250305 server tool (no external extension dependency)
  assert.deepEqual(buildWebSearchServerTool({ allowed_domains: ["docs.example.com"] }), {
    type: "web_search_20250305",
    name: "web_search",
    max_uses: 8,
    allowed_domains: ["docs.example.com"],
  });
  assert.throws(
    () => buildWebSearchServerTool({ allowed_domains: ["a.com"], blocked_domains: ["b.com"] }),
    /Cannot specify both allowed_domains and blocked_domains/u,
  );

  // Formats Anthropic web_search_tool_result + contiguous text blocks in Claude Code's exact shape
  const formatted = formatAnthropicWebSearchResponse("node lts", [
    { type: "server_tool_use", name: "web_search" },
    {
      type: "web_search_tool_result",
      content: [
        { type: "web_search_result", title: "Node Releases", url: "https://nodejs.org/releases" },
        { type: "web_search_result", title: "Duplicate", url: "https://nodejs.org/releases" },
      ],
    },
    { type: "text", text: "Current LTS is " },
    { type: "text", text: "Node 26." },
  ]);
  assert.match(formatted, /^Web search results for query: "node lts"/u);
  assert.ok(formatted.includes('Links: [{"title":"Node Releases","url":"https://nodejs.org/releases"}]'));
  assert.match(formatted, /Current LTS is Node 26./u);
  assert.match(formatted, /REMINDER: You MUST include the sources/u);

  // On claude-code models, WebSearch runs the server tool through Claude Code (the session's subscription).
  let sawTool: any;
  let directCalls = 0;
  const ccCtx = makeCtx(root, "web-search-cc", { model: { provider: "claude-code", api: "claude-code-stream-json", id: "claude-opus-5-5" } });
  t.after(() => disposeSessionState(ccCtx));
  const searchOut = await executeWebSearch(
    { query: "test", allowed_domains: ["example.com"] },
    ccCtx,
    undefined,
    {
      directAnthropic: async () => {
        directCalls++;
        return undefined;
      },
      claudeCode: async (_q, tool) => {
        sawTool = tool;
        return [
          { type: "web_search_tool_result", content: [{ type: "web_search_result", title: "Good", url: "https://docs.example.com/a" }] },
          { type: "text", text: "Found docs." },
        ];
      },
    },
  );
  assert.deepEqual(sawTool, { type: "web_search_20250305", name: "web_search", max_uses: 8, allowed_domains: ["example.com"] });
  assert.match(searchOut, /docs.example.com/u);
  assert.match(searchOut, /Found docs./u);
  assert.equal(directCalls, 0);
});

test("WebSearch, WebFetch and Agent never cross from another provider to the claude-code subscription", async (t) => {
  const root = await tempDir(t);
  const claudeCodeHaiku = { provider: "claude-code", api: "claude-code-stream-json", id: "claude-haiku-5-5" };
  const gatewayOpus = { provider: "example-gateway", api: "anthropic-messages", id: "claude-opus-5-5" };
  const available = [claudeCodeHaiku, gatewayOpus];

  // WebSearch: another provider uses only its own endpoint and never falls back to Claude Code.
  let subscriptionCalls = 0;
  const claudeCode = async () => {
    subscriptionCalls++;
    return [{ type: "text", text: "from the subscription" }];
  };
  const results = [{ type: "web_search_tool_result", content: [{ type: "web_search_result", title: "Own", url: "https://own.example.com" }] }];
  for (const model of [gatewayOpus, { provider: "anthropic", api: "anthropic-messages", id: "claude-haiku-5-5" }, undefined]) {
    const ctx = makeCtx(root, `web-search-${model?.provider ?? "none"}`, { ...(model ? { model } : {}) });
    t.after(() => disposeSessionState(ctx));
    // The provider's own endpoint works: its results are used.
    assert.match(await executeWebSearch({ query: "q" }, ctx, undefined, { directAnthropic: async () => results, claudeCode }), /own\.example\.com/u);
    // It doesn't support the server tool, or fails: a clear tool error, no fallback.
    await assert.rejects(
      executeWebSearch({ query: "q" }, ctx, undefined, { directAnthropic: async () => undefined, claudeCode }),
      /<tool_use_error>WebSearch is unavailable here .*never falls back to the Claude Code subscription/u,
    );
    await assert.rejects(
      executeWebSearch({ query: "q" }, ctx, undefined, {
        directAnthropic: async () => {
          throw new Error("HTTP 400 unknown tool type");
        },
        claudeCode,
      }),
      /<tool_use_error>WebSearch is unavailable here .*failed: HTTP 400 unknown tool type/u,
    );
  }
  assert.equal(subscriptionCalls, 0, "WebSearch never used the Claude Code subscription from another provider");

  // WebFetch: summarizes with the session's provider, never with claude-code's Haiku.
  const completedWith: string[] = [];
  const fetchCtx = makeCtx(root, "web-fetch-gateway", {
    model: gatewayOpus,
    modelRegistry: {
      getAvailable: () => available,
      complete: async (model: { provider: string; id: string }) => {
        completedWith.push(`${model.provider}/${model.id}`);
        return { content: [{ type: "text", text: "summary" }] };
      },
    },
  });
  t.after(() => disposeSessionState(fetchCtx));
  const page = async () => new Response("<p>hello</p>", { status: 200, headers: { "content-type": "text/html" } });
  assert.equal(await executeWebFetch({ url: "https://example.com/x", prompt: "sum" }, fetchCtx, undefined, page), "summary");
  assert.deepEqual(completedWith, ["example-gateway/claude-opus-5-5"]);

  // Agent: an alias with no match on the session's provider keeps the session's model.
  const agentCtx = { model: gatewayOpus, modelRegistry: { getAvailable: () => available } } as any;
  assert.equal(resolveAgentModel("haiku", agentCtx), "example-gateway/claude-opus-5-5");
  assert.equal(resolveAgentModel("opus", agentCtx), "example-gateway/claude-opus-5-5");
  // On claude-code, aliases resolve within claude-code.
  const ccAgentCtx = { model: { provider: "claude-code", id: "claude-opus-5-5" }, modelRegistry: { getAvailable: () => available } } as any;
  assert.equal(resolveAgentModel("haiku", ccAgentCtx), "claude-code/claude-haiku-5-5");
});

// ---------------------------------------------------------------- Agents, Workflow, PushNotification, ReportFindings, DesignSync

test("Agent helpers, ListAgents, SendMessage, PushNotification, ReportFindings, and DesignSync work as specified", async (t) => {
  const root = await tempDir(t);
  const sent: any[] = [];
  const entries: any[] = [];
  bindToolRuntime({
    sendMessage: (m: any, o: any) => sent.push({ m, o }),
    appendEntry: (type: string, data: any) => entries.push({ type, data }),
  } as any);
  const ctx = makeCtx(root, "misc-parity");
  t.after(() => disposeSessionState(ctx));

  // Hand-back formatting
  const frame = formatSubagentHandback("line1\nline2", "a1234", { tokens: 10, toolUses: 2, durationMs: 50 });
  assert.match(frame, /^\[Subagent hand-back\]/u);
  assert.match(frame, /\n  line1\n  line2\nagentId: a1234 \(use SendMessage with to: 'a1234', summary: '<5-10 word recap>' to continue this agent\)\n<usage>subagent_tokens: 10/u);

  // ListAgents & SendMessage
  assert.equal(textOf(await claudeListAgentsTool.execute("1", {}, undefined, undefined, ctx)), "No agents available.");
  assert.deepEqual(JSON.parse(textOf(await claudeSendMessageTool.execute("2", { to: "ghost", message: "hi" }, undefined, undefined, ctx))), {
    success: false,
    message: "No agent named 'ghost' is reachable.\nUse ListAgents to see everyone you can message.",
  });

  // PushNotification
  assert.equal(
    textOf(await claudePushNotificationTool.execute("4", { message: "done" }, undefined, undefined, ctx)),
    "Mobile push not sent (Remote Control inactive).",
  );
  const notes: string[] = [];
  const uiCtx = makeCtx(root, "misc-ui", { hasUI: true, ui: { notify: (msg: string) => notes.push(msg) } });
  assert.match(
    textOf(await claudePushNotificationTool.execute("5", { message: "build green" }, undefined, undefined, uiCtx)),
    /Notification sent: build green/u,
  );
  assert.deepEqual(notes, ["build green"]);

  // ReportFindings
  assert.equal(textOf(await claudeReportFindingsTool.execute("6", { findings: [] }, undefined, undefined, ctx)), "No findings reported.");
  assert.equal(
    textOf(
      await claudeReportFindingsTool.execute(
        "7",
        { findings: [{ file: "src/a.ts", line: 10, branch: "feat/stack-1", summary: "bug", failure_scenario: "crash" }] },
        undefined,
        undefined,
        ctx,
      ),
    ),
    "1 finding reported.",
  );
  assert.ok(entries.some((e) => e.type === FINDINGS_ENTRY_TYPE));

  // DesignSync reports clear auth/retirement message
  await assert.rejects(
    claudeDesignSyncTool.execute("8", { method: "list_projects" }, undefined, undefined, ctx),
    /DesignSync \(list_projects\) requires a claude\.ai\/design OAuth session/u,
  );

  // Every single tool in CLAUDE_CODE_TOOL_NAMES has a fallback description
  assert.equal(CLAUDE_CODE_TOOL_NAMES.length, 32);
  for (const name of CLAUDE_CODE_TOOL_NAMES) {
    assert.ok(CLAUDE_CODE_TOOL_DESCRIPTIONS[name].length > 10, "missing description for " + name);
  }
});

test("Agent built-in definitions (Explore, Plan, ...) and .claude/agents/*.md frontmatter", async (t) => {
  const root = await tempDir(t);
  const explore = await loadAgentDefinition("Explore", root);
  assert.equal(explore.model, undefined, "Explore runs on the parent's model and effort");
  assert.equal(explore.effort, undefined);
  assert.equal(explore.tools, undefined, "every tool but the ones that change files or start agents");
  assert.deepEqual(explore.disallowedTools, ["Edit", "Write", "NotebookEdit", "Agent"]);
  assert.match(explore.systemPrompt ?? "", /read-only Explore agent/u);

  const plan = await loadAgentDefinition("Plan", root);
  assert.equal(plan.model, undefined, "Plan inherits the parent model");
  assert.equal(plan.tools, undefined);
  assert.deepEqual(plan.disallowedTools, ["Edit", "Write", "NotebookEdit", "Agent"]);
  assert.match(plan.systemPrompt ?? "", /Plan agent/u);

  const guide = await loadAgentDefinition("claude-code-guide", root);
  assert.equal(guide.model, "haiku");
  assert.deepEqual(guide.tools, ["Bash", "Glob", "Grep", "Read", "WebFetch", "WebSearch"]);

  assert.deepEqual(expandDisallowedTools(["Edit", "Write", "NotebookEdit", "Agent"]), [
    "Edit",
    "edit",
    "Write",
    "write",
    "NotebookEdit",
    "Agent",
  ]);

  // Project .claude/agents/*.md overrides built-ins and supports full frontmatter.
  await mkdir(join(root, ".claude", "agents"), { recursive: true });
  await writeFile(
    join(root, ".claude", "agents", "reviewer.md"),
    [
      "---",
      "model: inherit",
      "effort: high",
      "tools: Read, Grep, Glob",
      "disallowedTools: Edit, Write",
      "isolation: worktree",
      "background: false",
      "---",
      "Review carefully.",
    ].join("\n"),
    "utf8",
  );
  const custom = await loadAgentDefinition("reviewer", root);
  assert.equal(custom.model, undefined, "model: inherit stays undefined to inherit parent model");
  assert.equal(custom.effort, "high");
  assert.deepEqual(custom.tools, ["Read", "Grep", "Glob"]);
  assert.deepEqual(custom.disallowedTools, ["Edit", "Write"]);
  assert.equal(custom.isolation, "worktree");
  assert.equal(custom.background, false);
  assert.equal(custom.systemPrompt, "Review carefully.");

  // The frontmatter's name counts, not the file's; folders below .claude/agents are read too.
  await mkdir(join(root, ".claude", "agents", "team"), { recursive: true });
  await writeFile(join(root, ".claude", "agents", "team", "x.md"), "---\nname: tester\n---\nTest it.", "utf8");
  assert.equal((await loadAgentDefinition("tester", root)).systemPrompt, "Test it.");
  await assert.rejects(
    loadAgentDefinition("x", root),
    /^Error: Agent type 'x' not found\. Available agents: claude, claude-code-guide, Explore, general-purpose, Plan, reviewer, statusline-setup, tester$/u,
  );
});

test("task output folders are private to the current user", { skip: process.platform === "win32" ? "POSIX permissions" : false }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-cc-taskdir-"));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  const contexts: Array<{ sessionManager: { getSessionId: () => string } }> = [];
  const context = (id: string) => {
    const ctx = { sessionManager: { getSessionId: () => id } };
    contexts.push(ctx);
    return ctx as never;
  };
  t.after(async () => {
    for (const ctx of contexts) disposeSessionState(ctx as never);
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    await rm(temp, { recursive: true, force: true });
  });
  const taskRoot = join(temp, `pi-claude-code-tasks-${process.getuid!()}`);

  // A new parent and session folder are created without group or other access.
  const dir = await ensureTaskDir(context("taskdir-new"));
  assert.equal(dir, join(taskRoot, "taskdir-new"));
  assert.equal((await stat(taskRoot)).mode & 0o777, 0o700);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);

  // A parent that is open to others may hold entries planted meanwhile (here a session
  // folder that is a symlink to someone else's folder): it is left alone, and task
  // output goes to a fresh private folder instead.
  await chmod(taskRoot, 0o777);
  const elsewhere = join(temp, "elsewhere");
  await mkdir(elsewhere);
  await symlink(elsewhere, join(taskRoot, "taskdir-loose"));
  if (process.getuid!() !== 0) {
    // A failure to make the fresh folder isn't kept: once it can be made, it is.
    await chmod(temp, 0o555);
    await assert.rejects(ensureTaskDir(context("taskdir-full")), /EACCES/u);
    await chmod(temp, 0o755);
  }
  const loose = await ensureTaskDir(context("taskdir-loose"));
  const fallback = dirname(loose);
  assert.ok(fallback.startsWith(`${taskRoot}-`), loose);
  assert.equal((await lstat(fallback)).mode & 0o777, 0o700);
  assert.equal((await lstat(loose)).isDirectory(), true);
  assert.equal((await stat(taskRoot)).mode & 0o777, 0o777, "the open folder is not touched");

  // So is a symlink in the parent's place, as another account could make one first.
  await rm(taskRoot, { recursive: true, force: true });
  await symlink(elsewhere, taskRoot);
  const linked = await ensureTaskDir(context("taskdir-symlink"));
  assert.equal(dirname(linked), fallback);
  assert.equal((await lstat(taskRoot)).isSymbolicLink(), true);
  assert.deepEqual(await readdir(elsewhere), [], "nothing was written into the other folder");

  // And a file in its place.
  await rm(taskRoot, { force: true });
  await writeFile(taskRoot, "", { mode: 0o600 });
  assert.equal(dirname(await ensureTaskDir(context("taskdir-file"))), fallback);
});
