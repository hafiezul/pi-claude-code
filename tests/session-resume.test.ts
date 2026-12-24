import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { registerClaudeCodeMode } from "../src/claude-mode.ts";
import { claudeBashTool } from "../src/claude-tools/core.ts";
import { claudeEnterPlanModeTool, claudeExitPlanModeTool } from "../src/claude-tools/plan.ts";
import { disposeSessionState, getSessionState, registerSubagentConfig } from "../src/claude-tools/state.ts";
import { claudeEnterWorktreeTool, claudeExitWorktreeTool } from "../src/claude-tools/worktree.ts";

// T3 Code ends an idle Pi and resumes its conversation later, so what a conversation says about
// where it works and whether it is planning has to hold in the next process too.

const textOf = (result: any): string => result.content.map((block: any) => block.text).join("\n");

async function repository(t: test.TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-resume-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  await writeFile(join(root, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-qm", "start");
  return root;
}

/** The conversation as one Pi process has it: the extension's own handlers on a real session file. */
async function openPi(t: test.TestContext, cwd: string, sessions: SessionManager, reason = "resume") {
  const command = process.env.PI_CLAUDE_CODE_COMMAND;
  process.env.PI_CLAUDE_CODE_COMMAND = join(cwd, "missing-claude");
  t.after(() => (command === undefined ? delete process.env.PI_CLAUDE_CODE_COMMAND : (process.env.PI_CLAUDE_CODE_COMMAND = command)));
  const handlers = new Map<string, any[]>();
  const told: string[] = [];
  const notices: string[] = [];
  const statuses: Array<string | undefined> = [];
  const asked: string[] = [];
  let active = ["read", "bash", "edit", "write"];
  const pi = {
    on: (name: string, handler: unknown) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerTool: () => undefined,
    registerCommand: () => undefined,
    getActiveTools: () => active,
    setActiveTools: (next: string[]) => (active = next),
    getAllTools: () => [],
    getSettings: () => ({}),
    getThinkingLevel: () => "medium",
    appendEntry: (type: string, data: unknown) => sessions.appendCustomEntry(type, data),
    sendMessage: (message: any) => {
      told.push(message.content);
      sessions.appendCustomMessageEntry(message.customType, message.content, message.display);
    },
  } as any;
  const ctx = {
    cwd,
    mode: "rpc",
    hasUI: true,
    model: { provider: "claude-code", api: "claude-code", id: "claude-opus-5-5", contextWindow: 200_000 },
    isIdle: () => true,
    ui: {
      notify: (text: string) => notices.push(text),
      setStatus: (_key: string, text: string | undefined) => statuses.push(text),
      select: async (title: string) => void asked.push(title),
    },
    sessionManager: sessions,
  } as any;
  registerClaudeCodeMode(pi);
  const fire = async (name: string, event: unknown = {}) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
    return result;
  };
  await fire("session_start", { type: "session_start", reason });
  t.after(() => disposeSessionState(ctx));
  const run = (tool: any, params: Record<string, unknown>) => tool.execute("toolu", params, undefined, undefined, ctx).then(textOf) as Promise<string>;
  return { ctx, fire, told, notices, statuses, asked, run, pwd: async () => (await run(claudeBashTool, { command: "pwd" })).trim(), end: () => fire("session_shutdown") };
}

function newSession(cwd: string): SessionManager {
  const sessions = SessionManager.create(cwd, join(cwd, ".sessions"));
  sessions.appendMessage({ role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 } as any);
  say(sessions, "ok");
  return sessions;
}
const say = (sessions: SessionManager, text: string) =>
  sessions.appendMessage({ role: "assistant", content: [{ type: "text", text }], usage: {}, stopReason: "stop", timestamp: 1 } as any);
const reopen = (sessions: SessionManager) => SessionManager.open(sessions.getSessionFile()!);

test("a resumed conversation is still in its worktree, until it leaves it", async (t) => {
  const root = await repository(t);
  const sessions = newSession(root);
  const first = await openPi(t, root, sessions, "startup");
  await first.run(claudeEnterWorktreeTool, { name: "wt1" });
  const worktree = join(root, ".claude/worktrees/wt1");
  assert.equal(await first.pwd(), worktree);
  await first.end();

  const again = reopen(sessions);
  again.appendCompaction("summary", say(again, "ok"), 1_000);
  const second = await openPi(t, root, reopen(again));
  assert.equal(await second.pwd(), worktree);
  assert.deepEqual(second.told, [], "the conversation already says so");
  await second.run(claudeExitWorktreeTool, { action: "remove" });
  assert.equal(existsSync(worktree), false, "still the conversation's own to remove");
  await second.end();

  const third = await openPi(t, root, reopen(again));
  assert.equal(await third.pwd(), root);
  assert.deepEqual(third.notices, []);
});

test("a worktree deleted meanwhile is reported once, to the user and to Claude", async (t) => {
  const root = await repository(t);
  const sessions = newSession(root);
  const first = await openPi(t, root, sessions, "startup");
  await first.run(claudeEnterWorktreeTool, { name: "wt1" });
  await first.end();
  execFileSync("git", ["worktree", "remove", "--force", ".claude/worktrees/wt1"], { cwd: root });

  const second = await openPi(t, root, reopen(sessions));
  assert.equal(await second.pwd(), root);
  assert.match(second.notices.join("\n"), /wt1.* no longer exists/u);
  assert.match(second.told.join("\n"), /Primary working directory: \S+ \(was \S+wt1, which no longer exists\)/u);
  await second.end();

  const third = await openPi(t, root, reopen(sessions));
  assert.equal(await third.pwd(), root);
  assert.deepEqual([...third.notices, ...third.told], []);
});

test("/tree and forks take the worktree and plan mode of the conversation they lead to", async (t) => {
  const root = await repository(t);
  const sessions = newSession(root);
  const before = sessions.getLeafId()!;
  const pi = await openPi(t, root, sessions, "startup");
  await pi.run(claudeEnterWorktreeTool, { name: "wt1" });
  await pi.run(claudeEnterPlanModeTool, {});
  const after = say(sessions, "ok");
  const worktree = join(root, ".claude/worktrees/wt1");

  sessions.branch(before);
  await pi.fire("session_tree");
  assert.equal(await pi.pwd(), root);
  assert.equal(getSessionState(pi.ctx).planMode, undefined);
  sessions.branch(after);
  await pi.fire("session_tree");
  assert.equal(await pi.pwd(), worktree);
  assert.equal(getSessionState(pi.ctx).planMode?.active, true);

  const copy = reopen(sessions);
  copy.createBranchedSession(after);
  const fork = await openPi(t, root, copy, "fork");
  assert.equal(await fork.pwd(), worktree);
  await assert.rejects(fork.run(claudeExitWorktreeTool, { action: "remove" }), /not the owner of the worktree/u);

  // A forked subagent has the entries too, but its folder comes from its parent.
  const child = reopen(sessions);
  child.createBranchedSession(after);
  registerSubagentConfig(child.getSessionId(), { depth: 1, cwd: root } as any);
  const subagent = await openPi(t, root, child, "startup");
  assert.equal(await subagent.pwd(), root);
  assert.equal(getSessionState(subagent.ctx).planMode, undefined);
});

test("a resumed conversation is still in plan mode, until the plan is approved", async (t) => {
  const root = await repository(t);
  const sessions = newSession(root);
  const first = await openPi(t, root, sessions, "startup");
  await first.run(claudeEnterPlanModeTool, {});
  const { file } = getSessionState(first.ctx).planMode!;
  await first.end();

  const second = await openPi(t, root, reopen(sessions));
  assert.deepEqual(second.statuses, ["⏸ plan mode on"]);
  const edit = { toolName: "Write", input: { file_path: join(root, "harmless.txt"), content: "x" } };
  assert.equal((await second.fire("tool_call", edit))?.block, true);
  assert.match(second.asked[0]!, /Plan mode is on/u);
  assert.equal(await second.fire("tool_call", { toolName: "Write", input: { file_path: file } }), undefined, "the plan itself stays free");
  second.ctx.ui.select = async () => "Yes";
  await second.run(claudeExitPlanModeTool, {});
  await second.end();

  const third = await openPi(t, root, reopen(sessions));
  assert.equal(await third.fire("tool_call", edit), undefined);
  assert.equal(getSessionState(third.ctx).planMode?.file, file, "going back to plan mode finds the same plan");
});
