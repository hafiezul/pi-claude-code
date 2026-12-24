import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claudeMonitorTool } from "../src/claude-tools/monitor.ts";
import { claudeGlobTool, claudeGrepTool } from "../src/claude-tools/search.ts";
import * as stateModule from "../src/claude-tools/state.ts";

const { bindToolRuntime, disposeSessionState, getSessionState } = stateModule;
const posix = process.platform !== "win32";
const textOf = (result: any): string => result.content.map((block: any) => block.text).join("\n");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function session(t: test.TestContext, id: string) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-noise-")));
  const ctx = { cwd, hasUI: false, isIdle: () => true, sessionManager: { getSessionId: () => id, getBranch: () => [] } } as any;
  t.after(async () => {
    const { taskDir } = getSessionState(ctx);
    disposeSessionState(ctx);
    if (taskDir) await rm(taskDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });
  return { cwd, ctx };
}

async function monitor(t: test.TestContext, id: string, command: string): Promise<string[]> {
  const { ctx } = await session(t, id);
  const sent: string[] = [];
  bindToolRuntime({ sendMessage: (message: any) => sent.push(message.content) } as any);
  await claudeMonitorTool.execute("1", { description: "noise", timeout_ms: 1_000, command }, undefined, undefined, ctx);
  await sleep(1_600);
  return sent;
}

// A write to a log that has ended is an uncaught error, which ends Pi and here fails the test.
for (const [name, redirect] of [["stdout", ""], ["stderr", " >&2"]] as const) {
  test(`a Monitor whose command still floods ${name} as it ends leaves Pi running`, { skip: !posix }, async (t) => {
    const sent = await monitor(t, `flood-${name}`, `yes 'a line of output'${redirect}`);
    assert.match(sent.at(-1)!, /Monitor expired after 1s/u);
    for (const text of sent) assert.ok(text.length < 5_000, `Claude got ${text.length} characters at once`);
  });
}

test("a Monitor's events are cut where Claude Code cuts them", { skip: !posix }, async (t) => {
  const [long] = await monitor(t, "long-line", "head -c 60000 /dev/zero | tr '\\0' x; echo; echo next");
  assert.match(long!, /<event>x{500}\.\.\.\(truncated\)\nnext<\/event>/u);
  const [many] = await monitor(t, "many-lines", "seq 1 100000");
  const event = /<event>([\s\S]*)<\/event>/u.exec(many!)![1]!;
  assert.equal(event.length, 3_000 + "\n...(truncated)".length);
  assert.ok(event.startsWith("1\n2\n") && event.endsWith("\n...(truncated)"));
});

test("a log that can't be written ends neither Pi nor blocks the command", { skip: !posix }, async (t) => {
  const { cwd } = await session(t, "no-log");
  const log = stateModule.openLog(join(cwd, "missing", "x.output"));
  const child = spawn("sh", ["-c", "yes | head -c 2000000"], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  const close = stateModule.pipeToLog(child, log);
  const ended = await Promise.race([new Promise((done) => child.once("close", () => done(true))), sleep(5_000)]);
  assert.equal(ended, true);
  close();
  log.write("late");
  await sleep(50);
});

test("a folder that can't be read doesn't cost the matches found elsewhere", { skip: !posix || process.getuid?.() === 0 }, async (t) => {
  const { cwd, ctx } = await session(t, "locked-folder");
  await writeFile(join(cwd, "a.txt"), "needle\n");
  await mkdir(join(cwd, "locked"));
  await chmod(join(cwd, "locked"), 0);
  t.after(() => chmod(join(cwd, "locked"), 0o700).catch(() => undefined));
  const grep = async (params: Record<string, unknown>) => textOf(await claudeGrepTool.execute("1", params as any, undefined, undefined, ctx));
  const note = "\n\n[Not everything could be searched: ./locked: Permission denied (os error 13)]";

  assert.equal(await grep({ pattern: "needle" }), `Found 1 file\na.txt${note}`);
  assert.equal(await grep({ pattern: "needle", output_mode: "content" }), `a.txt:1:needle${note}`);
  assert.equal(await grep({ pattern: "needle", output_mode: "count" }), `a.txt:1\n\nFound 1 total occurrence across 1 file.${note}`);
  assert.equal(await grep({ pattern: "absent" }), `No files found${note}`);
  assert.equal(textOf(await claudeGlobTool.execute("1", { pattern: "*.txt" }, undefined, undefined, ctx)), `a.txt${note}`);
  await assert.rejects(grep({ pattern: "(" }), /regex parse error/u);
  await assert.rejects(grep({ pattern: "needle", path: "nope" }), /No such file/u);
});
