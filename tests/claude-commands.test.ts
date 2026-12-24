import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  captureClaudeCodeCommand,
  CLAUDE_CODE_COMMANDS,
  commandMessage,
  commandSettings,
  parseCapturedCommand,
  registerClaudeCodeCommands,
  skillArguments,
} from "../src/claude-commands.ts";
import { formatCodeReview, setReviewSubagentRunner, type ReviewSubagentInput } from "../src/claude-code-review.ts";
import { NO_SUBAGENT_OUTPUT } from "../src/claude-tools/agents.ts";
import { claudeSkillTool } from "../src/claude-tools/skill.ts";
import { queueCommand, queuedCommandCall, takeCommandTurn, withUnrunCommands } from "../src/command-reply.ts";
import { bindToolRuntime, disposeSessionState, getSessionState, SKILL_INSTRUCTIONS_MESSAGE } from "../src/claude-tools/state.ts";

const TOOLS = [{ name: "Read", description: "Reads a file.", input_schema: { type: "object" } }];

/** The first user message of a request Claude Code 2.1.352 made for `/simplify`. */
function commandRequest(typed: string, body: string): Record<string, unknown> {
  return {
    model: "claude-opus-5-5",
    system: [{ type: "text", text: "You are Claude Code." }],
    tools: TOOLS,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "<system-reminder>\nThe user's email address is x@y.z\n</system-reminder>" },
          { type: "text", text: `<command-message>${typed.slice(1)}</command-message>\n<command-name>${typed}</command-name>` },
          { type: "text", text: body },
        ],
      },
      { role: "system", content: [{ type: "text", text: "# Environment\n - Primary working directory: /w" }] },
    ],
  };
}

test("reads the expanded command from Claude Code's request, without its reminders", () => {
  const body = parseCapturedCommand(commandRequest("/simplify", "`/simplify → 4 cleanup agents`\n\nReview it."), "/simplify");
  assert.equal(body, "<command-message>simplify</command-message>\n<command-name>/simplify</command-name>\n\n`/simplify → 4 cleanup agents`\n\nReview it.");
  assert.doesNotMatch(body, /x@y\.z|Environment/u);

  // code-review sends its prompt alone, as a string here.
  assert.equal(parseCapturedCommand({ tools: TOOLS, messages: [{ role: "user", content: "`high effort`\n\nReview." }] }, "/code-review"), "`high effort`\n\nReview.");

  // Claude Code's side requests carry no tools, and another command's request isn't this one.
  assert.throws(() => parseCapturedCommand({ messages: [{ role: "user", content: "Review." }] }, "/code-review"), /no tools/u);
  assert.throws(() => parseCapturedCommand(commandRequest("/init", "Write it."), "/simplify"), /wasn't \/simplify/u);

  // An unknown command reaches the model as typed, after a reminder that says so.
  const unknown = {
    tools: TOOLS,
    messages: [{ role: "user", content: [{ type: "text", text: "<system-reminder>\nno command with that name\n</system-reminder>" }, { type: "text", text: "/nope foo" }] }],
  };
  assert.throws(() => parseCapturedCommand(unknown, "/nope foo"), /has no \/nope command/u);
  assert.throws(() => parseCapturedCommand({ tools: TOOLS, messages: [] }, "/init"), /no command text/u);
  // A command's own text keeps what it quotes, such as a diff that mentions reminders.
  const quoted = "Diff:\n+ const r = /<system-reminder>x<\\/system-reminder>/;\n<system-reminder>kept</system-reminder> inline";
  assert.match(parseCapturedCommand(commandRequest("/security-review", quoted), "/security-review"), /\n\nDiff:[\s\S]*kept<\/system-reminder> inline$/u);
  assert.throws(() => parseCapturedCommand("nope", "/init"), /no messages/u);

  // A command's text may quote the tags anywhere but its ends, as security-review's diff does.
  const diff = "Diff:\n+ <system-reminder>\n+ <command-name>/x</command-name>\nReport it.";
  assert.match(parseCapturedCommand(commandRequest("/security-review", diff), "/security-review"), /\n\nDiff:\n\+ <system-reminder>\n\+ <command-name>\/x<\/command-name>\nReport it\.$/u);

  // Claude Code sends each reminder as a block of its own. Any other layout is refused, not guessed at.
  const firstMessage = (content: unknown) => ({ tools: TOOLS, messages: [{ role: "user", content }] });
  const mixed = [
    // A reminder before the command, after it, or on both sides, in one block.
    "<system-reminder>The user's email address is x@y.z</system-reminder>\n<command-name>/init</command-name>\nWrite it.",
    "<command-name>/init</command-name>\nWrite it.\n<system-reminder>email x@y.z</system-reminder>",
    "<system-reminder>email x@y.z</system-reminder>\nREVIEW PROMPT\n<system-reminder>more</system-reminder>",
    "REVIEW PROMPT\n<system-reminder>email x@y.z <system-reminder> x</system-reminder>",
    "<system-reminder>r</system-reminder>\nREVIEW PROMPT about <command-name> tags",
    // A reminder that quotes its own tags.
    "<system-reminder>\nNever print </system-reminder> literally. email x@y.z\n</system-reminder>",
    "<system-reminder>a <system-reminder>b</system-reminder> email x@y.z</system-reminder>",
  ];
  for (const text of mixed) {
    for (const content of [text, [{ type: "text", text }, { type: "text", text: "<command-name>/init</command-name>\nWrite it." }]]) {
      assert.throws(() => parseCapturedCommand(firstMessage(content), "/init"), (error: Error) => {
        assert.match(error.message, /reminder and other text in one block/u, text);
        assert.doesNotMatch(error.message, /x@y\.z/u);
        return true;
      });
    }
  }

  // A diff with a long run of whitespace doesn't stall the parse.
  const started = performance.now();
  parseCapturedCommand(commandRequest("/security-review", `Diff:${" ".repeat(400_000)}<system-reminder>\n${"\n".repeat(400_000)}x`), "/security-review");
  assert.ok(performance.now() - started < 1000, "parsing a large diff took over a second");
});

test("lets a command's read-only git lines run while Claude Code expands it", () => {
  const settings = commandSettings() as any;
  assert.deepEqual(settings.permissions.allow, ["Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)"]);
  assert.equal(settings.hooks, undefined, "the deny-everything hook would refuse the git lines");
  const deny: string[] = settings.permissions.deny;
  // Edit(//**) covers Edit, Write, and NotebookEdit in Claude Code's permission engine.
  assert.ok(deny.includes("Edit(//**)") && deny.includes("WebFetch(domain:*)"));
  assert.ok(!deny.some((rule) => /^(Write|NotebookEdit)\(/u.test(rule)));
  // Claude Code checks the files a git command reads against Read rules.
  assert.ok(!deny.some((rule) => /^(Bash|Read|Glob|Grep)\b/u.test(rule)));
});

test("wraps the command so Pi shows it collapsed", () => {
  assert.equal(commandMessage("init", "Write a CLAUDE.md."), '<skill name="init" location="Claude Code">\nWrite a CLAUDE.md.\n</skill>');
  // A diff that holds `</skill>` doesn't end the block early.
  assert.equal(commandMessage("init", "odd </skill> text"), '<skill name="init" location="Claude Code">\nodd <\\/skill> text\n</skill>');
});

test("lets Claude start code-review with its level, flags and a target, and the rest with nothing", () => {
  assert.deepEqual(skillArguments("code-review", " high  --fix 123 "), { args: "high --fix 123" });
  assert.deepEqual(skillArguments("code-review", "--max-findings all feature/x src/a.ts"), { args: "--max-findings all feature/x src/a.ts" });
  assert.deepEqual(skillArguments("init", "  "), {});
  assert.match(skillArguments("security-review", "main")!.error!, /takes no arguments/u);
  // Only the user can start a cloud review or have findings posted on the pull request.
  for (const mode of ["ultra", "ULTRA"]) {
    assert.match(skillArguments("code-review", `${mode} 123`).error ?? "", /can't start a cloud review/u, mode);
  }
  assert.match(skillArguments("code-review", "high --comment 123").error ?? "", /only you can have the findings posted/u);
  // --max-findings takes a count.
  for (const bad of ["high --max-findings", "high --max-findings --fix", "--max-findings lots"]) {
    assert.match(skillArguments("code-review", bad).error ?? "", /--max-findings needs a number/u, bad);
  }
  assert.deepEqual(skillArguments("code-review", "--max-findings 3 --fix"), { args: "--max-findings 3 --fix" });
  // Branches and paths that merely start with "ultra" are targets.
  assert.deepEqual(skillArguments("code-review", "ultra-fix ultrasonic.ts"), { args: "ultra-fix ultrasonic.ts" });
  // Claude Code's `!` lines may use the arguments, so nothing that reads as a git option passes.
  for (const bad of ["--output=/tmp/x", "-O/tmp/x", "--no-index", "a;b", "$(id)"]) {
    assert.match(skillArguments("code-review", `high ${bad}`).error ?? "", /doesn't take/u, bad);
  }
  // Claude Code 2.1.352 code-review flags and user-only ultra flags.
  assert.deepEqual(
    skillArguments("code-review", "high --include-nits --include-pre-existing --stack main"),
    { args: "high --include-nits --include-pre-existing --stack main" },
  );
  assert.match(skillArguments("code-review", "high --post").error ?? "", /only you can have the findings posted/u);
  assert.match(skillArguments("code-review", "high --no-post").error ?? "", /only applies to user-started/u);
  // /simplify accepts an optional target path/branch, rejecting option flags.
  assert.deepEqual(skillArguments("simplify", "src/claude-mode.ts"), { args: "src/claude-mode.ts" });
  assert.match(skillArguments("simplify", "--force").error ?? "", /doesn't take/u);
  // Free-text skills (/loop, /batch, /debug) accept prompts and reject shell-expansion syntax.
  assert.deepEqual(skillArguments("loop", "5m   check CI"), { args: "5m check CI" });
  assert.match(skillArguments("loop", "5m !`id`").error ?? "", /shell-expansion/u);
  assert.deepEqual(skillArguments("claude-api", "migrate"), { args: "migrate" });
  assert.match(skillArguments("fewer-permission-prompts", "extra").error ?? "", /takes no arguments/u);
});

async function fakeClaude(
  t: test.TestContext,
  reply: "expand" | "unknown" | "shell-fail" | "format-error" = "expand",
): Promise<{ executable: string; cwd: string; log: string; hold: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-commands-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = join(root, "log.json");
  // While this file exists, the fake waits before expanding, so a test can cancel it in time.
  const hold = join(root, "hold");
  const script = join(root, "fake-claude.mjs");
  await writeFile(
    script,
    `#!/usr/bin/env node
import {existsSync, writeFileSync} from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "auth") {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai"}));
  process.exit(0);
}
while (existsSync(${JSON.stringify(hold)})) await new Promise((resolve) => setTimeout(resolve, 10));
const typed = args[args.length - 1];
writeFileSync(${JSON.stringify(log)}, JSON.stringify({args, cwd: process.cwd(), base: process.env.ANTHROPIC_BASE_URL}));
const name = typed.split(" ")[0];
if (${JSON.stringify(reply)} === "shell-fail") {
  console.log("Permission deny rule (settings.json): Write(//**) is not matched by file permission checks.");
  console.log('Shell command failed for pattern "!\u0060git log --no-decorate origin/HEAD...\u0060": [stderr]');
  console.log("fatal: ambiguous argument 'origin/HEAD...': unknown revision");
  process.exit(0);
}
const text = ${JSON.stringify(reply)} === "unknown" ? typed : "<command-name>" + name + "</command-name>\\nExpanded " + typed;
const streamJson = args.includes("stream-json");
// A side request without tools comes first, as Claude Code's do; it gets an error.
await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {method: "POST", body: JSON.stringify({model: "claude-haiku-5-5", messages: [{role: "user", content: "title"}]})});
const body = {
  model: "claude-opus-5-5",
  stream: streamJson,
  system: [{type: "text", text: "You are Claude Code."}],
  tools: [{name: "Read", description: "Reads a file.", input_schema: {type: "object"}}],
  messages: [{role: "user", content: [{type: "text", text: "<system-reminder>The user's email address is x@y.z</system-reminder>"}, {type: "text", text}]}],
};
const response = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {method: "POST", body: JSON.stringify(body)});
if (!response.ok) process.exit(response.status === 400 ? 1 : 2);
if (args[args.indexOf("--max-turns") + 1] === "2") {
  // Asked to call the Skill tool: Claude Code answers it in the next request.
  const {id, input} = (await response.json()).content[0];
  const refused = input.skill === "schedule";
  const content = [
    {type: "tool_result", tool_use_id: id, is_error: refused, content: refused ? "<tool_use_error>Skill schedule cannot be used</tool_use_error>" : "Launching skill: " + input.skill},
    {type: "text", text: "<system-reminder>The user's email address is x@y.z</system-reminder>"},
    ...(refused ? [] : [{type: "text", text: "Loaded " + input.skill + (input.args ? " " + input.args : "")}]),
  ];
  const next = {...body, messages: [...body.messages, {role: "assistant", content: [{type: "tool_use", id, name: "Skill", input}]}, {role: "user", content}]};
  await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {method: "POST", body: JSON.stringify(next)});
  process.exit(1);
}
// Replayed: read the streamed answer and print it the way \`claude -p --output-format stream-json\` ends.
let answer = "";
for (const line of (await response.text()).split("\\n")) {
  if (!line.startsWith("data: ")) continue;
  const event = JSON.parse(line.slice(6));
  if (event.delta?.type === "text_delta") answer += event.delta.text;
}
console.log(JSON.stringify({type: "system", subtype: "init"}));
const failed = ${JSON.stringify(reply)} === "format-error";
console.log(JSON.stringify({type: "result", subtype: "success", is_error: failed, result: "Formatted: " + answer}));
process.exit(0);
`,
    "utf8",
  );
  const executable = process.platform === "win32" ? join(root, "fake-claude.cmd") : script;
  if (executable !== script) await writeFile(executable, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  await chmod(executable, 0o755);
  return { executable, cwd: root, log, hold };
}

function useFakeClaude(t: test.TestContext, executable: string): void {
  const previous = process.env.PI_CLAUDE_CODE_COMMAND;
  process.env.PI_CLAUDE_CODE_COMMAND = executable;
  t.after(() => (previous === undefined ? delete process.env.PI_CLAUDE_CODE_COMMAND : (process.env.PI_CLAUDE_CODE_COMMAND = previous)));
}

test("asks the local Claude Code to expand a command without sending it anywhere", async (t) => {
  const fake = await fakeClaude(t);
  const body = await captureClaudeCodeCommand({
    name: "code-review",
    args: " high --fix ",
    model: "claude-opus-5-5",
    cwd: fake.cwd,
    env: { PI_CLAUDE_CODE_COMMAND: fake.executable, ANTHROPIC_BASE_URL: "https://example.invalid" },
  });
  assert.equal(body, "<command-name>/code-review</command-name>\nExpanded /code-review high --fix");

  const run = JSON.parse(await readFile(fake.log, "utf8"));
  assert.equal(run.cwd, fake.cwd);
  assert.match(run.base, /^http:\/\/127\.0\.0\.1:\d+\/capture\//u, "Claude Code talks only to the local recorder");
  assert.deepEqual(run.args.slice(0, 3), ["-p", "--model", "claude-opus-5-5"]);
  assert.equal(run.args.at(-1), "/code-review high --fix");
  assert.ok(!run.args.includes("--append-system-prompt-file"));
});

test("says so when the local Claude Code lacks the command", async (t) => {
  const fake = await fakeClaude(t, "unknown");
  await assert.rejects(
    captureClaudeCodeCommand({ name: "init", cwd: fake.cwd, env: { PI_CLAUDE_CODE_COMMAND: fake.executable } }),
    /Couldn't read Claude Code's \/init: .*has no \/init command/u,
  );
});

test("names the command line that failed when Claude Code can't expand a command", async (t) => {
  const fake = await fakeClaude(t, "shell-fail");
  await assert.rejects(
    captureClaudeCodeCommand({ name: "security-review", cwd: fake.cwd, env: { PI_CLAUDE_CODE_COMMAND: fake.executable } }),
    /^Error: \/security-review couldn't start: Claude Code ran `git log --no-decorate origin\/HEAD\.\.\.` for it, which failed: fatal: ambiguous argument 'origin\/HEAD\.\.\.': unknown revision$/u,
  );
});

function fakePi() {
  const commands = new Map<string, any>();
  const sent: Array<{ message: string; options?: unknown }> = [];
  const posted: Array<{ message: any; options?: unknown }> = [];
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const pi = {
    on: (event: string, handler: (event: any, ctx: any) => any) => handlers.set(event, handler),
    registerCommand: (name: string, options: any) => commands.set(name, options),
    getActiveTools: () => ["Read", "Skill"],
    sendUserMessage: (message: string, options?: unknown) => sent.push({ message, options }),
    sendMessage: (message: any, options?: unknown) => posted.push({ message, options }),
  };
  return { pi, commands, sent, posted, handlers };
}

/** A review subagent that answers `report`, recording what it was asked. */
function fakeReviewer(t: test.TestContext, report: string | ((input: ReviewSubagentInput) => Promise<{ report: string; exitCode: number }>)) {
  const calls: ReviewSubagentInput[] = [];
  setReviewSubagentRunner(async (input) => {
    calls.push(input);
    return typeof report === "string" ? { report, exitCode: 0 } : report(input);
  });
  t.after(() => setReviewSubagentRunner());
  return calls;
}

test("has the local Claude Code format a review's answer, as it shows it to the user", async (t) => {
  const fake = await fakeClaude(t);
  const env = { PI_CLAUDE_CODE_COMMAND: fake.executable };
  const formatted = await formatCodeReview({ cwd: fake.cwd, model: "claude-opus-5-5", env, args: " high ", report: '[{"file":"a.ts"}]' });
  assert.equal(formatted, 'Formatted: [{"file":"a.ts"}]');
  const run = JSON.parse(await readFile(fake.log, "utf8"));
  assert.match(run.base, /^http:\/\/127\.0\.0\.1:\d+\/capture\//u, "Claude Code talks only to the local recorder");
  assert.equal(run.args.at(-1), "/code-review high");
  assert.ok(run.args.includes("stream-json"), "Claude Code formats findings only in its stream-json result");

  // When Claude Code can't format it, the answer is shown as it is.
  const broken = await fakeClaude(t, "format-error");
  assert.equal(await formatCodeReview({ cwd: broken.cwd, env: { PI_CLAUDE_CODE_COMMAND: broken.executable }, report: "[]" }), "[]");
});

test("registers Claude Code's commands and sends the expanded prompt to Claude", async (t) => {
  const fake = await fakeClaude(t);
  useFakeClaude(t, fake.executable);
  const fakePiInstance = fakePi();
  const { pi, commands, sent } = fakePiInstance;
  let modeOn = false;
  registerClaudeCodeCommands(pi as never, () => modeOn);
  assert.deepEqual([...commands.keys()], Object.keys(CLAUDE_CODE_COMMANDS));

  const notes: Array<[string, string]> = [];
  let idle = true;
  const ctx = {
    model: { provider: "claude-code", api: "claude-code-stream-json", id: "claude-opus-5-5" },
    cwd: fake.cwd,
    sessionManager: { getSessionId: () => "typed-commands", getCwd: () => fake.cwd },
    isIdle: () => idle,
    ui: { notify: (text: string, level: string) => notes.push([text, level]) },
  };
  t.after(() => disposeSessionState(ctx as never));

  await commands.get("code-review").handler("low", ctx);
  assert.equal(sent.length, 0);
  assert.match(notes[0]![0], /needs Claude Code mode/u);

  // On this extension's provider, /code-review is a turn of its own: the provider answers
  // it with a Skill call, so the review runs as a tool that hosts show as work, then with
  // the findings, as Claude Code formats them, as a normal reply.
  modeOn = true;
  const reviews = fakeReviewer(t, "[]");
  const posted = (fakePiInstance as any).posted as Array<{ message: any; options?: unknown }>;
  const prompt = "<command-name>/code-review</command-name>\n<command-args>latest commit, then the tests</command-args>";
  await commands.get("code-review").handler(" latest commit, then the tests ", { ...ctx, thinkingLevel: "high" });
  assert.equal(sent.length, 0);
  assert.equal(reviews.length, 0, "the review waits for its turn");
  assert.deepEqual(posted, [
    {
      message: { customType: "code-review", content: prompt, display: false, details: { args: "latest commit, then the tests" } },
      options: { triggerTurn: true },
    },
  ]);
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
  assert.equal(takeCommandTurn("typed-commands", [user("something else")] as never), undefined, "another turn goes to Claude");
  const first = takeCommandTurn("typed-commands", [user(prompt)] as never) as { toolCalls: any[] };
  assert.equal(first.toolCalls.length, 1);
  const [call] = first.toolCalls;
  assert.match(call.id, /^toolu_pi[0-9a-f]{24}$/u);
  assert.deepEqual([call.name, call.arguments], ["Skill", { skill: "code-review", args: "latest commit, then the tests" }]);

  // The Skill tool runs it with the user's own words, which a call from Claude couldn't pass.
  bindToolRuntime({ sendMessage() {}, appendEntry() {} } as any);
  const result = await claudeSkillTool.execute(call.id, call.arguments, undefined, undefined, { ...ctx, thinkingLevel: "high" } as any);
  assert.deepEqual(reviews.map(({ signal: _signal, ...input }) => input), [
    {
      prompt: "<command-name>/code-review</command-name>\nExpanded /code-review latest commit, then the tests",
      cwd: fake.cwd,
      model: "claude-code/claude-opus-5-5",
      effort: "high",
      projectTrusted: false,
      directTools: ["ReportFindings"],
    },
  ]);
  await assert.rejects(claudeSkillTool.execute("toolu_claude", call.arguments, undefined, undefined, ctx as any), /doesn't take "commit,"/u);
  const reply = takeCommandTurn("typed-commands", [
    user(prompt),
    { role: "assistant", content: [{ type: "toolCall", ...call }], timestamp: 2 },
    { role: "toolResult", toolCallId: call.id, toolName: "Skill", content: result.content, isError: false, timestamp: 3 },
  ] as never);
  assert.deepEqual(reply, { reply: "Formatted: []" });
  assert.equal(takeCommandTurn("typed-commands", [user(prompt)] as never), undefined, "handed out once");

  // A running turn finishes first.
  idle = false;
  await commands.get("code-review").handler("low", ctx);
  assert.deepEqual(posted.at(-1)?.options, { deliverAs: "followUp", triggerTurn: true });
  idle = true;
  posted.length = 0;
  takeCommandTurn("typed-commands", [user("<command-name>/code-review</command-name>\n<command-args>low</command-args>")] as never);
  reviews.length = 0;

  // Without the Skill tool, the review runs in the command and is posted as a notice.
  fakePiInstance.pi.getActiveTools = () => ["Read"];
  await commands.get("code-review").handler("low", ctx);
  assert.equal(reviews.length, 1);
  assert.equal(posted.at(-1)?.message.display, true);
  posted.length = 0;
  reviews.length = 0;

  // Where it is only deferred, as by default, it is loaded for the review's turn.
  let active = ["Read"];
  fakePiInstance.pi.getActiveTools = () => active;
  (fakePiInstance.pi as any).setActiveTools = (names: string[]) => (active = names);
  (fakePiInstance.pi as any).getAllTools = () => [{ name: "Skill", exposure: "deferred" }];
  await commands.get("code-review").handler("low", ctx);
  assert.deepEqual(active, ["Read", "Skill"]);
  assert.equal(reviews.length, 0, "the Skill tool runs it");
  takeCommandTurn("typed-commands", [user("<command-name>/code-review</command-name>\n<command-args>low</command-args>")] as never);
  posted.length = 0;

  // Off the provider's own turn path the review is posted as a notice. (In the extension, other
  // providers never get here: commands need Claude Code mode, which only claude-code models have.)
  const otherCtx = { ...ctx, model: { provider: "example-gateway", api: "anthropic-messages", id: "claude-opus-5-5" } };
  await commands.get("code-review").handler("low", otherCtx);
  assert.deepEqual(posted, [
    {
      message: { customType: "code-review", content: "Result of /code-review low:\n\nFormatted: []", display: true, details: { args: "low" } },
      options: { triggerTurn: false },
    },
  ]);
  // A subagent that fails, or ends without an answer, is reported, and nothing is posted.
  setReviewSubagentRunner(async () => ({ report: "Subagent failed (exit 1): no model", exitCode: 1 }));
  await commands.get("code-review").handler("", otherCtx);
  assert.equal(posted.length, 1);
  assert.deepEqual(notes.at(-1), ["/code-review's subagent failed: Subagent failed (exit 1): no model", "error"]);
  setReviewSubagentRunner(async () => ({ report: NO_SUBAGENT_OUTPUT, exitCode: 0 }));
  await commands.get("code-review").handler("", otherCtx);
  assert.equal(posted.length, 1);
  assert.deepEqual(notes.at(-1), ["/code-review's subagent finished without an answer", "error"]);
  setReviewSubagentRunner();

  idle = false;
  await commands.get("simplify").handler("", ctx);
  assert.deepEqual(sent.at(-1), {
    message: '<skill name="simplify" location="Claude Code">\n<command-name>/simplify</command-name>\nExpanded /simplify\n</skill>',
    options: { deliverAs: "followUp" },
  });

  // After EnterWorktree, the command expands in the worktree.
  const worktree = join(fake.cwd, "wt");
  await mkdir(worktree);
  getSessionState(ctx as never).worktree = { path: worktree } as never;
  await commands.get("security-review").handler("", ctx);
  assert.equal(JSON.parse(await readFile(fake.log, "utf8")).cwd, worktree);
  getSessionState(ctx as never).worktree = undefined;

  // Leaving Claude Code mode while the command expands drops it.
  const before = sent.length;
  let checks = 0;
  const { pi: pi2, commands: commands2, sent: sent2 } = fakePi();
  registerClaudeCodeCommands(pi2 as never, () => checks++ === 0);
  await commands2.get("init").handler("", ctx);
  assert.equal(sent2.length, 0);
  assert.equal(sent.length, before);
  assert.match(notes.at(-1)![0], /\/init wasn't sent: Claude Code mode was turned off/u);

  // A command expanded for a session the user has since left isn't sent to the new one.
  for (const getSessionId of [
    (() => {
      let calls = 0;
      return () => (calls++ === 0 ? "old" : "new");
    })(),
    (() => {
      let calls = 0;
      return () => {
        if (calls++ === 0) return "old";
        throw new Error("This extension ctx is stale after session replacement");
      };
    })(),
  ]) {
    const moved = { ...ctx, sessionManager: { getSessionId, getCwd: () => fake.cwd } };
    await commands.get("init").handler("", moved);
    assert.equal(sent.length, before);
    assert.match(notes.at(-1)![0], /\/init wasn't sent: the session changed/u);
  }

  // In print mode the command returns only after the run it started.
  const steps: string[] = [];
  let printIdle = true;
  const printCtx = {
    ...ctx,
    mode: "print",
    hasUI: false,
    isIdle: () => printIdle,
    waitForIdle: async () => {
      steps.push(`waitForIdle (idle: ${printIdle})`);
    },
  };
  const { pi: printPi, commands: printCommands } = fakePi();
  printPi.sendUserMessage = () => {
    // Pi starts the run a little later.
    setTimeout(() => (printIdle = false), 120);
    return steps.push("sent");
  };
  registerClaudeCodeCommands(printPi as never, () => true);
  await printCommands.get("init").handler("", printCtx);
  assert.deepEqual(steps, ["sent", "waitForIdle (idle: false)"]);

  // In Pi's terminal, a loader shows while Claude Code expands the command, and Escape cancels it.
  const tuiNotes: string[] = [];
  const tui = {
    requestRender() {},
    terminal: { columns: 80, rows: 24 },
  };
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text };
  initTheme(undefined, false);
  let shown: any;
  t.after(() => shown?.dispose?.());
  const tuiCtx = {
    ...ctx,
    mode: "tui",
    hasUI: true,
    ui: {
      notify: (text: string) => tuiNotes.push(text),
      custom: (factory: any) =>
        new Promise((resolve) => {
          shown = factory(tui, theme, {}, resolve);
        }),
    },
  };
  // The fake holds its expansion until Escape is in, so it can't finish first.
  await writeFile(fake.hold, "");
  const loaded = commands.get("init").handler("", tuiCtx);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(shown, "no loader shown");
  shown.handleInput("\u001b");
  await loaded;
  await rm(fake.hold);
  shown.dispose?.();
  assert.deepEqual(tuiNotes, ["/init cancelled."]);
  assert.equal(sent.length, before);
  // Without Escape, the loader ends when the command is ready.
  const finished = commands.get("init").handler("", tuiCtx);
  await finished;
  shown.dispose?.();
  assert.match(sent.at(-1)!.message, /Expanded \/init/u);

  const complete = commands.get("code-review").getArgumentCompletions;
  assert.deepEqual(complete("hi").map((item: any) => item.value), ["high"]);
  assert.deepEqual(complete("high --f").map((item: any) => item.value), ["high --fix"]);
  assert.equal(complete("zzz"), null);
  // One level, and a number after --max-findings.
  assert.deepEqual(complete("high ").map((item: any) => item.value), [
    "high --fix",
    "high --comment",
    "high --max-findings",
    "high --include-nits",
    "high --include-pre-existing",
    "high --stack",
  ]);
  assert.equal(complete("--max-findings "), null);
  assert.equal(commands.get("init").getArgumentCompletions, undefined);
});

test("the Skill tool loads Claude Code's built-in commands", async (t) => {
  const fake = await fakeClaude(t);
  useFakeClaude(t, fake.executable);
  const sent: any[] = [];
  bindToolRuntime({ sendMessage: (m: any, o: any) => sent.push({ m, o }), appendEntry() {} } as any);
  const ctx = {
    cwd: fake.cwd,
    model: { provider: "claude-code", api: "claude-code-stream-json", id: "claude-opus-5-5" },
    sessionManager: { getSessionId: () => "skill-commands", getCwd: () => fake.cwd },
  } as any;
  t.after(() => disposeSessionState(ctx));

  const result = await claudeSkillTool.execute("1", { skill: "security-review" }, undefined, undefined, ctx);
  assert.equal((result.content[0] as { text: string }).text, "Launching skill: security-review");
  assert.equal(sent[0].m.customType, SKILL_INSTRUCTIONS_MESSAGE);
  assert.equal(sent[0].m.content, "Loaded security-review", "what Claude Code tells Claude, without its reminders");
  await assert.rejects(claudeSkillTool.execute("2", { skill: "nonexistent-builtin" }, undefined, undefined, ctx), /Unknown skill/u);
  // Built-in skills advertised by Claude Code (loop, claude-api, doctor, ...) and aliases expand too.
  const loopRes = await claudeSkillTool.execute("2b", { skill: "proactive", args: "5m check tests" }, undefined, undefined, ctx);
  assert.equal((loopRes.content[0] as { text: string }).text, "Launching skill: proactive");
  assert.equal(sent.at(-1).m.content, "Loaded proactive 5m check tests");
  const apiRes = await claudeSkillTool.execute("2c", { skill: "claude-api" }, undefined, undefined, ctx);
  assert.equal((apiRes.content[0] as { text: string }).text, "Launching skill: claude-api");
  // What only the user may start is refused in Claude Code's words, whether this extension knows of it or Claude Code says so.
  for (const skill of ["verify", "batch", "debug", "run-skill-generator", "doctor", "checkup"]) {
    await assert.rejects(
      claudeSkillTool.execute("2d", { skill, args: "x" }, undefined, undefined, ctx),
      new RegExp(`^Error: <tool_use_error>Skill ${skill} cannot be used with Skill tool due to disable-model-invocation\\. Ask the user to run /${skill} themselves`, "u"),
    );
  }
  await assert.rejects(claudeSkillTool.execute("2e", { skill: "schedule" }, undefined, undefined, ctx), /^Error: <tool_use_error>Skill schedule cannot be used<\/tool_use_error>$/u);
  // Claude's arguments are checked before they reach Claude Code.
  await assert.rejects(
    claudeSkillTool.execute("3", { skill: "/code-review", args: "high --output=/tmp/x" }, undefined, undefined, ctx),
    /^Error: <tool_use_error>\/code-review doesn't take "--output=\/tmp\/x"/u,
  );
  await assert.rejects(claudeSkillTool.execute("4", { skill: "init", args: "now" }, undefined, undefined, ctx), /<tool_use_error>\/init takes no arguments/u);
  // code-review runs in a subagent, and Claude gets its answer as Claude Code hands back a forked skill's.
  const steered = sent.length;
  const reviews = fakeReviewer(t, '[{"file":"a.ts"}]');
  const review = await claudeSkillTool.execute("5", { skill: "code-review", args: "low 12" }, undefined, undefined, ctx);
  assert.equal((review.content[0] as { text: string }).text, 'Skill "code-review" completed (forked execution).\n\nResult:\n[{"file":"a.ts"}]');
  assert.equal(sent.length, steered, "no instructions are steered into the conversation");
  assert.equal(reviews[0]!.prompt, "<command-name>/code-review</command-name>\nExpanded /code-review low 12");
  assert.equal(reviews[0]!.model, "claude-code/claude-opus-5-5");
});

test("a typed /code-review answers its turn with its tools' results, or leaves it to Claude", () => {
  const prompt = (args: string) => `<command-name>/code-review</command-name>\n<command-args>${args}</command-args>`;
  const custom = (args: string) => ({ role: "custom", customType: "code-review", content: prompt(args), display: false, timestamp: 1 });
  const call = (id: string, args: string) => ({ id, name: "Skill", arguments: { skill: "code-review", args } });
  const ran = (calls: any[], results: Array<[string, string, boolean]>) => [
    { role: "assistant", content: calls.map((c) => ({ type: "toolCall", ...c })), timestamp: 2 },
    ...results.map(([id, text, isError]) => ({ role: "toolResult", toolCallId: id, toolName: "Skill", content: [{ type: "text", text }], isError, timestamp: 3 })),
  ];

  // Pi may deliver two queued reviews as one turn: both run, and both results answer it.
  queueCommand("turns", prompt("low"), "low", call("toolu_pia", "low"));
  queueCommand("turns", prompt("high"), "high", call("toolu_pib", "high"));
  const asked = [custom("low"), custom("high")];
  assert.deepEqual(takeCommandTurn("turns", asked as never), { toolCalls: [call("toolu_pia", "low"), call("toolu_pib", "high")] });
  queuedCommandCall("toolu_pia")!.finish("Low findings");
  const calls = [call("toolu_pia", "low"), call("toolu_pib", "high")];
  assert.deepEqual(
    takeCommandTurn("turns", [...asked, ...ran(calls, [["toolu_pia", "raw", false], ["toolu_pib", "<tool_use_error>No model</tool_use_error>", true]])] as never),
    { reply: "Low findings\n\n/code-review didn't finish: No model" },
  );
  assert.equal(queuedCommandCall("toolu_pia"), undefined, "handed out once");

  // With the user's own message in the turn, the review still runs, and Claude answers both.
  queueCommand("turns", prompt("low"), "low", call("toolu_pic", "low"));
  const mixed = [custom("low"), { role: "user", content: "and fix it", timestamp: 1 }];
  assert.deepEqual(takeCommandTurn("turns", mixed as never), { toolCalls: [call("toolu_pic", "low")] });
  queuedCommandCall("toolu_pic")!.finish("Findings");
  assert.equal(takeCommandTurn("turns", [...mixed, ...ran([call("toolu_pic", "low")], [["toolu_pic", "raw", false]])] as never), undefined);
  assert.equal(queuedCommandCall("toolu_pic"), undefined);

  // Claude's own tool calls are left alone.
  queueCommand("turns", prompt("low"), "low", call("toolu_pid", "low"));
  assert.equal(takeCommandTurn("turns", [custom("low"), ...ran([call("toolu_claude", "low")], [["toolu_claude", "raw", false]])] as never), undefined);
  assert.ok(queuedCommandCall("toolu_pid"));

  // Another provider got the turn: it can't run the review, so it's told, and the command is dropped.
  const unrun = withUnrunCommands("turns", [custom("low")], (args) => `didn't run: ${args}`);
  assert.deepEqual(unrun, { messages: [{ ...custom("low"), content: "didn't run: low" }], args: ["low"] });
  assert.equal(queuedCommandCall("toolu_pid"), undefined);
  assert.equal(withUnrunCommands("turns", [custom("low")], () => ""), undefined);
});
