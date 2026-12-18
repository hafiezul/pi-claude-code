import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  captureClaudeCodeCommand,
  CLAUDE_CODE_COMMANDS,
  commandMessage,
  commandSettings,
  parseCapturedCommand,
  registerClaudeCodeCommands,
  skillArguments,
} from "../src/claude-commands.ts";
import { claudeSkillTool } from "../src/claude-tools/skill.ts";
import { bindToolRuntime, disposeSessionState, SKILL_INSTRUCTIONS_MESSAGE } from "../src/claude-tools/state.ts";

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
});

test("lets a command's read-only git lines run while Claude Code expands it", () => {
  const settings = commandSettings() as any;
  assert.deepEqual(settings.permissions.allow, ["Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)"]);
  assert.equal(settings.hooks, undefined, "the deny-everything hook would refuse the git lines");
  const deny: string[] = settings.permissions.deny;
  assert.ok(deny.some((rule) => rule.startsWith("Edit(")) && deny.some((rule) => rule.startsWith("Write(")));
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
  // Claude Code's `!` lines may use the arguments, so nothing that reads as a git option passes.
  for (const bad of ["--output=/tmp/x", "-O/tmp/x", "--no-index", "a;b", "$(id)"]) {
    assert.match(skillArguments("code-review", `high ${bad}`).error ?? "", /doesn't take/u, bad);
  }
});

async function fakeClaude(t: test.TestContext, reply: "expand" | "unknown" = "expand"): Promise<{ executable: string; cwd: string; log: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-commands-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = join(root, "log.json");
  const script = join(root, "fake-claude.mjs");
  await writeFile(
    script,
    `#!/usr/bin/env node
import {writeFileSync} from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "auth") {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai"}));
  process.exit(0);
}
const typed = args[args.length - 1];
writeFileSync(${JSON.stringify(log)}, JSON.stringify({args, cwd: process.cwd(), base: process.env.ANTHROPIC_BASE_URL}));
const name = typed.split(" ")[0];
const text = ${JSON.stringify(reply)} === "expand" ? "<command-name>" + name + "</command-name>\\nExpanded " + typed : typed;
const body = {
  model: "claude-opus-5-5",
  system: [{type: "text", text: "You are Claude Code."}],
  tools: [{name: "Read", description: "Reads a file.", input_schema: {type: "object"}}],
  messages: [{role: "user", content: [{type: "text", text: "<system-reminder>The user's email address is x@y.z</system-reminder>"}, {type: "text", text}]}],
};
const response = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {method: "POST", body: JSON.stringify(body)});
process.exit(response.status === 400 ? 1 : 2);
`,
    "utf8",
  );
  const executable = process.platform === "win32" ? join(root, "fake-claude.cmd") : script;
  if (executable !== script) await writeFile(executable, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  await chmod(executable, 0o755);
  return { executable, cwd: root, log };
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

function fakePi() {
  const commands = new Map<string, any>();
  const sent: Array<{ message: string; options?: unknown }> = [];
  const pi = {
    registerCommand: (name: string, options: any) => commands.set(name, options),
    sendUserMessage: (message: string, options?: unknown) => sent.push({ message, options }),
  };
  return { pi, commands, sent };
}

test("registers Claude Code's commands and sends the expanded prompt to Claude", async (t) => {
  const fake = await fakeClaude(t);
  useFakeClaude(t, fake.executable);
  const { pi, commands, sent } = fakePi();
  let modeOn = false;
  registerClaudeCodeCommands(pi as never, () => modeOn);
  assert.deepEqual([...commands.keys()], Object.keys(CLAUDE_CODE_COMMANDS));

  const notes: Array<[string, string]> = [];
  let idle = true;
  const ctx = {
    model: { provider: "claude-code", api: "claude-code-stream-json", id: "claude-opus-5-5" },
    cwd: fake.cwd,
    isIdle: () => idle,
    ui: { notify: (text: string, level: string) => notes.push([text, level]) },
  };

  await commands.get("code-review").handler("low", ctx);
  assert.equal(sent.length, 0);
  assert.match(notes[0]![0], /needs Claude Code mode/u);

  modeOn = true;
  await commands.get("code-review").handler("low", ctx);
  assert.deepEqual(sent.at(-1), {
    message: '<skill name="code-review" location="Claude Code">\n<command-name>/code-review</command-name>\nExpanded /code-review low\n</skill>',
    options: undefined,
  });

  idle = false;
  await commands.get("simplify").handler("", ctx);
  assert.deepEqual(sent.at(-1), {
    message: '<skill name="simplify" location="Claude Code">\n<command-name>/simplify</command-name>\nExpanded /simplify\n</skill>',
    options: { deliverAs: "followUp" },
  });

  const complete = commands.get("code-review").getArgumentCompletions;
  assert.deepEqual(complete("hi").map((item: any) => item.value), ["high"]);
  assert.deepEqual(complete("high --f").map((item: any) => item.value), ["high --fix"]);
  assert.equal(complete("zzz"), null);
  // One level, and a number after --max-findings.
  assert.deepEqual(complete("high ").map((item: any) => item.value), ["high --fix", "high --comment", "high --max-findings"]);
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
  assert.equal(sent[0].m.content, "<command-name>/security-review</command-name>\nExpanded /security-review");
  await assert.rejects(claudeSkillTool.execute("2", { skill: "doctor" }, undefined, undefined, ctx), /Unknown skill/u);
  // Claude's arguments are checked before they reach Claude Code.
  await assert.rejects(
    claudeSkillTool.execute("3", { skill: "/code-review", args: "high --output=/tmp/x" }, undefined, undefined, ctx),
    /^Error: <tool_use_error>\/code-review doesn't take "--output=\/tmp\/x"/u,
  );
  await assert.rejects(claudeSkillTool.execute("4", { skill: "init", args: "now" }, undefined, undefined, ctx), /<tool_use_error>\/init takes no arguments/u);
  await claudeSkillTool.execute("5", { skill: "code-review", args: "low 12" }, undefined, undefined, ctx);
  assert.match(sent.at(-1).m.content, /Expanded \/code-review low 12$/u);
});
