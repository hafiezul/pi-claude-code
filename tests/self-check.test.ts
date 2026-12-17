import assert from "node:assert/strict";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { API_ID, PROVIDER_ID } from "../src/model-catalog.ts";
import { formatSelfCheck, runSelfCheck, TESTED_CLAUDE_CODE_VERSION, type Check } from "../src/self-check.ts";

/** A fake `claude` that answers `auth status`, `--version`, and a prompt capture with Claude Code's 4 core tools. */
async function fakeClaude(
  t: test.TestContext,
  options: { loggedIn: boolean; version: string },
): Promise<{ executable: string; cwd: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-self-check-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, "fake-claude.mjs");
  await writeFile(
    script,
    `#!/usr/bin/env node
import {readFileSync} from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "auth") {
  console.log(JSON.stringify({loggedIn: ${options.loggedIn}, authMethod: "claude.ai", subscriptionType: "max"}));
  process.exit(0);
}
if (args[0] === "--version") {
  console.log("${options.version} (Claude Code)");
  process.exit(0);
}
const append = readFileSync(args[args.indexOf("--append-system-prompt-file") + 1], "utf8");
const body = {
  model: args[args.indexOf("--model") + 1],
  system: [{type: "text", text: "You are Claude Code."}, {type: "text", text: "Rules\\n\\n" + append}],
  tools: ["Read", "Edit", "Write", "Bash"].map(name => ({name, description: "CC " + name, input_schema: {type: "object", properties: {}}})),
  messages: [{role: "user", content: "hi"}],
};
const response = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {method: "POST", body: JSON.stringify(body)});
process.exit(response.status === 400 ? 1 : 2);
`,
    "utf8",
  );
  const executable = process.platform === "win32" ? join(root, "fake-claude.cmd") : script;
  if (executable !== script) await writeFile(executable, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  await chmod(executable, 0o755);
  return { executable, cwd: root };
}

const model = { provider: PROVIDER_ID, api: API_ID, id: "claude-haiku-5-5" } as never;
const byName = (checks: Check[]) => Object.fromEntries(checks.map((check) => [check.name, check]));

function withoutModeSetting(t: test.TestContext): void {
  const previous = process.env.PI_CLAUDE_CODE_TOOLS;
  delete process.env.PI_CLAUDE_CODE_TOOLS;
  t.after(() => {
    if (previous !== undefined) process.env.PI_CLAUDE_CODE_TOOLS = previous;
  });
}

test("reports a working setup without sending anything upstream", async (t) => {
  withoutModeSetting(t);
  const fake = await fakeClaude(t, { loggedIn: true, version: TESTED_CLAUDE_CODE_VERSION });
  const checks = byName(
    await runSelfCheck({
      env: { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: fake.executable },
      cwd: fake.cwd,
      model,
      activeTools: ["Read", "Edit", "Write", "Bash", "Glob", "Grep"],
      probe: async () => true,
    }),
  );
  assert.equal(checks["Claude Code"].status, "ok");
  assert.match(checks["Claude Code"].detail, /\(max\)/u);
  assert.deepEqual(checks.Version, { name: "Version", status: "ok", detail: TESTED_CLAUDE_CODE_VERSION });
  assert.equal(checks.Settings.detail, `PI_CLAUDE_CODE_COMMAND=${fake.executable}`);
  assert.equal(checks["Claude Code mode"].status, "ok");
  assert.match(checks["Claude Code mode"].detail, /6 of 29 tools active/u);
  // The fake declares 4 of 29 tools, so the capture works but warns.
  assert.equal(checks["Prompt capture"].status, "warn");
  assert.match(checks["Prompt capture"].detail, /4 of 29 tool definitions/u);
  assert.equal(checks["Usage credits"].status, "ok");
});

test("flags a logged-out Claude Code, an untested version and missing helpers", async (t) => {
  withoutModeSetting(t);
  const fake = await fakeClaude(t, { loggedIn: false, version: "9.0.0" });
  const checks = await runSelfCheck({
    env: { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: fake.executable, PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS: "1" },
    cwd: fake.cwd,
    model,
    activeTools: ["read", "bash"],
    probe: async () => false,
  });
  const named = byName(checks);
  assert.equal(named["Claude Code"].status, "fail");
  assert.equal(named.Version.status, "warn");
  assert.match(named.Version.detail, /newer than/u);
  assert.equal(named["Claude Code mode"].status, "warn");
  assert.match(named["Claude Code mode"].detail, /Read, Edit, Write, Bash not active/u);
  assert.equal(named["Prompt capture"].status, "skip");
  assert.equal(named.ripgrep.status, "warn");
  assert.equal(named.poppler.status, "warn");
  assert.equal(named["Usage credits"].status, "warn");

  const { text, level } = formatSelfCheck(checks);
  assert.equal(level, "error");
  assert.match(text.split("\n")[0], /1 problem$/u);
  assert.match(text, /^✗ Claude Code: /mu);
});

test("skips the mode checks for a model that isn't Claude, and finds a missing executable", async (t) => {
  withoutModeSetting(t);
  const checks = byName(
    await runSelfCheck({
      env: { PATH: "", PI_CLAUDE_CODE_COMMAND: join(tmpdir(), "no-such-claude") },
      cwd: process.cwd(),
      model: { provider: "openai", api: "openai-responses", id: "gpt-6" } as never,
      activeTools: [],
      probe: async () => true,
    }),
  );
  assert.equal(checks["Claude Code"].status, "fail");
  assert.match(checks["Claude Code"].detail, /not installed/u);
  assert.equal(checks.Version.status, "skip");
  assert.equal(checks["Claude Code mode"].status, "skip");
  assert.equal(checks["Prompt capture"].status, "skip");
});

test("summarises an all-good run as info", () => {
  const { text, level } = formatSelfCheck([{ name: "Claude Code", status: "ok", detail: "installed and logged in (max)" }]);
  assert.equal(level, "info");
  assert.equal(text, "pi-claude-code self-check: all good\n✓ Claude Code: installed and logged in (max)");
});
