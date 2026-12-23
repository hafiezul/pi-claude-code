import assert from "node:assert/strict";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CLAUDE_CODE_TOOL_NAMES, CLAUDE_CODE_UNCAPTURED_TOOL_NAMES } from "../src/claude-tools/names.ts";
import { API_ID, PROVIDER_ID } from "../src/model-catalog.ts";
import { formatSelfCheck, runSelfCheck, TESTED_CLAUDE_CODE_VERSION, type Check } from "../src/self-check.ts";

/** The tools Claude Code declares in its own request. */
const CAPTURABLE = CLAUDE_CODE_TOOL_NAMES.filter((name) => !CLAUDE_CODE_UNCAPTURED_TOOL_NAMES.has(name));

/**
 * A fake `claude` that answers `auth status`, `--version` (failing if it sees
 * `ANTHROPIC_API_KEY`), and a prompt capture declaring `tools`.
 */
async function fakeClaude(
  t: test.TestContext,
  options: { loggedIn: boolean; version: string; tools?: readonly string[]; versionExit?: number },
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
  if (process.env.ANTHROPIC_API_KEY) process.exit(3);
  console.log("${options.version} (Claude Code)");
  process.exit(${options.versionExit ?? 0});
}
const append = readFileSync(args[args.indexOf("--append-system-prompt-file") + 1], "utf8");
const body = {
  model: args[args.indexOf("--model") + 1],
  system: [{type: "text", text: "You are Claude Code."}, {type: "text", text: "Rules\\n\\n" + append}],
  tools: ${JSON.stringify(options.tools ?? CAPTURABLE)}.map(name => ({name, description: "CC " + name, input_schema: {type: "object", properties: {}}})),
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

function withModeSetting(t: test.TestContext, value?: string): void {
  const previous = process.env.PI_CLAUDE_CODE_TOOLS;
  if (value === undefined) delete process.env.PI_CLAUDE_CODE_TOOLS;
  else process.env.PI_CLAUDE_CODE_TOOLS = value;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CLAUDE_CODE_TOOLS;
    else process.env.PI_CLAUDE_CODE_TOOLS = previous;
  });
}
const withoutModeSetting = (t: test.TestContext) => withModeSetting(t);

test("reports a working setup without sending anything upstream", async (t) => {
  withoutModeSetting(t);
  const fake = await fakeClaude(t, { loggedIn: true, version: TESTED_CLAUDE_CODE_VERSION });
  const env = { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: fake.executable };
  const checks = byName(
    await runSelfCheck({
      // The version check must not pass ANTHROPIC_API_KEY on to Claude Code.
      env: { ...env, ANTHROPIC_API_KEY: "sk-test" },
      modeEnv: env,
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
  assert.match(checks["Claude Code mode"].detail, /6 of 23 tools active/u);
  // Claude Code never sends the uncaptured tools, so all it does send counts as complete.
  assert.equal(checks["Prompt capture"].status, "ok");
  assert.match(checks["Prompt capture"].detail, new RegExp(`all ${CAPTURABLE.length} tool definitions`, "u"));
  assert.equal(checks["Usage credits"].status, "ok");
});

test("warns about missing tool definitions and a failing version command", async (t) => {
  withoutModeSetting(t);
  const fake = await fakeClaude(t, {
    loggedIn: true,
    version: TESTED_CLAUDE_CODE_VERSION,
    tools: ["Read", "Edit", "Write", "Bash"],
    versionExit: 1,
  });
  const env = { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: fake.executable };
  const checks = byName(
    await runSelfCheck({ env, modeEnv: env, cwd: fake.cwd, model, activeTools: ["Read", "Edit", "Write", "Bash"], probe: async () => true }),
  );
  assert.equal(checks.Version.status, "warn");
  assert.match(checks.Version.detail, /exited with code 1/u);
  assert.equal(checks["Prompt capture"].status, "warn");
  assert.match(checks["Prompt capture"].detail, new RegExp(`4 of ${CAPTURABLE.length} tool definitions; missing Glob, `, "u"));
});

test("captures with the mode's environment, not the provider's config", async (t) => {
  withoutModeSetting(t);
  const fake = await fakeClaude(t, { loggedIn: true, version: TESTED_CLAUDE_CODE_VERSION });
  const checks = byName(
    await runSelfCheck({
      env: { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: fake.executable },
      // The mode doesn't see the provider's PI_CLAUDE_CODE_COMMAND, so it can't find Claude Code.
      modeEnv: { PATH: "", PI_CLAUDE_CODE_COMMAND: join(tmpdir(), "no-such-claude") },
      cwd: fake.cwd,
      model,
      activeTools: ["Read", "Edit", "Write", "Bash"],
      probe: async () => true,
    }),
  );
  assert.equal(checks["Claude Code"].status, "ok");
  assert.equal(checks["Prompt capture"].status, "warn");
  assert.match(checks["Prompt capture"].detail, /not installed/u);
});

test("captures even when the provider's environment can't find Claude Code", async (t) => {
  withoutModeSetting(t);
  const fake = await fakeClaude(t, { loggedIn: true, version: TESTED_CLAUDE_CODE_VERSION });
  const checks = byName(
    await runSelfCheck({
      env: { PATH: "", PI_CLAUDE_CODE_COMMAND: join(tmpdir(), "no-such-claude") },
      modeEnv: { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: fake.executable },
      cwd: fake.cwd,
      model,
      activeTools: ["Read", "Edit", "Write", "Bash"],
      probe: async () => true,
    }),
  );
  // This provider's turns use the provider's environment, so that check fails...
  assert.equal(checks["Claude Code"].status, "fail");
  // ...but the mode's capture uses its own and still works.
  assert.equal(checks["Prompt capture"].status, "ok");
});

test("skips the mode checks for another provider's Claude model, which stays on normal Pi", async (t) => {
  withoutModeSetting(t);
  const fake = await fakeClaude(t, { loggedIn: true, version: TESTED_CLAUDE_CODE_VERSION });
  for (const other of [
    { provider: "anthropic", api: "anthropic-messages", id: "claude-haiku-5-5" },
    { provider: "github-copilot", api: "anthropic-messages", id: "claude-haiku-5.5" },
    { provider: "amazon-bedrock", api: "bedrock-converse-stream", id: "us.anthropic.claude-haiku-5-5-v1:0" },
  ]) {
    const checks = byName(
      await runSelfCheck({
        // Claude Code is checked with the provider's environment, not the mode's.
        env: { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: fake.executable },
        modeEnv: { PATH: "", PI_CLAUDE_CODE_COMMAND: join(tmpdir(), "no-such-claude") },
        cwd: fake.cwd,
        model: other as never,
        activeTools: ["read", "bash", "edit", "write"],
        probe: async () => true,
      }),
    );
    assert.equal(checks["Claude Code"].status, "ok", other.provider);
    assert.equal(checks["Claude Code mode"].status, "skip", other.provider);
    assert.match(checks["Claude Code mode"].detail, /applies to claude-code models only; .* stays on normal Pi/u);
    assert.deepEqual(checks["Prompt capture"], {
      name: "Prompt capture",
      status: "skip",
      detail: "needs Claude Code mode with a claude-code model",
    });
    assert.equal(checks["Usage credits"].status, "skip", other.provider);
  }
});

test("accepts an untested version whose prompt reads fine, and calls poppler optional", async (t) => {
  withoutModeSetting(t);
  const fake = await fakeClaude(t, { loggedIn: true, version: "9.0.0" });
  const env = { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: fake.executable };
  const checks = await runSelfCheck({
    env,
    modeEnv: env,
    cwd: fake.cwd,
    model,
    activeTools: ["Read", "Edit", "Write", "Bash"],
    probe: async (command) => command !== "pdftoppm",
    platform: "darwin",
  });
  const named = byName(checks);
  assert.deepEqual(named.Version, {
    name: "Version",
    status: "ok",
    detail: `9.0.0 (tested with ${TESTED_CLAUDE_CODE_VERSION}; its prompt and tool definitions read fine)`,
  });
  assert.equal(named.poppler.status, "info");
  assert.match(named.poppler.detail, /`brew install poppler`/u);
  const { text, level } = formatSelfCheck(checks);
  assert.equal(level, "info");
  assert.match(text, /^pi-claude-code self-check: all good$/mu);
  assert.match(text, /^· poppler: /mu);
});

test("keeps the untested-version warning when the prompt capture misses tools", async (t) => {
  withoutModeSetting(t);
  const fake = await fakeClaude(t, { loggedIn: true, version: "9.0.0", tools: ["Read", "Edit", "Write", "Bash"] });
  const env = { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: fake.executable };
  const checks = byName(
    await runSelfCheck({ env, modeEnv: env, cwd: fake.cwd, model, activeTools: ["Read", "Edit", "Write", "Bash"], probe: async () => true }),
  );
  assert.equal(checks.Version.status, "warn");
  assert.match(checks.Version.detail, /newer than/u);
});

test("keeps the untested-version warning when the capture read another Claude Code", async (t) => {
  withoutModeSetting(t);
  const untested = await fakeClaude(t, { loggedIn: true, version: "9.0.0" });
  const tested = await fakeClaude(t, { loggedIn: true, version: TESTED_CLAUDE_CODE_VERSION });
  const checks = byName(
    await runSelfCheck({
      // This provider's turns use one `claude`; the mode captures with another.
      env: { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: untested.executable },
      modeEnv: { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: tested.executable },
      cwd: tested.cwd,
      model,
      activeTools: ["Read", "Edit", "Write", "Bash"],
      probe: async () => true,
    }),
  );
  assert.equal(checks["Prompt capture"].status, "ok");
  assert.equal(checks.Version.status, "warn");
  assert.match(checks.Version.detail, /^9\.0\.0, newer than/u);
});

test("reports the core profile count when PI_CLAUDE_CODE_TOOLS=core", async (t) => {
  withModeSetting(t, "core");
  const fake = await fakeClaude(t, { loggedIn: true, version: TESTED_CLAUDE_CODE_VERSION });
  const env = { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: fake.executable };
  const checks = byName(
    await runSelfCheck({
      env,
      modeEnv: env,
      cwd: fake.cwd,
      model,
      activeTools: ["Read", "Edit", "Write", "Bash", "Glob", "Grep", "Skill"],
      probe: async () => true,
    }),
  );
  assert.equal(checks["Claude Code mode"].status, "ok");
  assert.match(checks["Claude Code mode"].detail, /on \(core profile\) for .*, 7 of 7 tools active/u);
});

test("reports the mode setting's actual value when it is off", async (t) => {
  withModeSetting(t, "no");
  const checks = byName(
    await runSelfCheck({
      env: { PATH: "", PI_CLAUDE_CODE_COMMAND: join(tmpdir(), "no-such-claude") },
      cwd: process.cwd(),
      model,
      activeTools: [],
      probe: async () => true,
    }),
  );
  assert.deepEqual(checks["Claude Code mode"], { name: "Claude Code mode", status: "warn", detail: "off (PI_CLAUDE_CODE_TOOLS=no)" });
});

test("flags a logged-out Claude Code, an untested version and missing helpers", async (t) => {
  withoutModeSetting(t);
  const fake = await fakeClaude(t, { loggedIn: false, version: "9.0.0" });
  const env = { PATH: process.env.PATH, PI_CLAUDE_CODE_COMMAND: fake.executable, PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS: "1" };
  const checks = await runSelfCheck({
    env,
    modeEnv: env,
    cwd: fake.cwd,
    model,
    activeTools: ["read", "bash"],
    probe: async () => false,
    platform: "linux",
  });
  const named = byName(checks);
  assert.equal(named["Claude Code"].status, "fail");
  assert.equal(named.Version.status, "warn");
  assert.match(named.Version.detail, /newer than/u);
  assert.equal(named["Claude Code mode"].status, "warn");
  assert.match(named["Claude Code mode"].detail, /Read, Edit, Write, Bash not active/u);
  // The capture reports the logout itself; this provider's turns work without it.
  assert.equal(named["Prompt capture"].status, "warn");
  assert.match(named["Prompt capture"].detail, /not logged in/u);
  assert.equal(named.ripgrep.status, "warn");
  assert.match(named.ripgrep.detail, /apt-get install ripgrep/u);
  // poppler only adds PDF pages, so its absence is a note, not a warning.
  assert.equal(named.poppler.status, "info");
  assert.match(named.poppler.detail, /optional.*apt-get install poppler-utils/u);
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
  assert.equal(checks["Usage credits"].status, "skip");
});

test("summarises an all-good run as info", () => {
  const { text, level } = formatSelfCheck([{ name: "Claude Code", status: "ok", detail: "installed and logged in (max)" }]);
  assert.equal(level, "info");
  assert.equal(text, "pi-claude-code self-check: all good\n✓ Claude Code: installed and logged in (max)");
});
