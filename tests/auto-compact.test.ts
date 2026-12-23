import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createModels, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { shouldCompact } from "@earendil-works/pi-coding-agent";
import { autoCompactWindow, AUTO_COMPACT_WINDOW_ENV, parseWindow, registerAutoCompact } from "../src/auto-compact.ts";
import { createClaudeCodeProvider } from "../src/provider.ts";

const model = (id: string, contextWindow = 1_000_000) => ({ id, baseUrl: "process://claude-code", contextWindow });
const opus = model("claude-opus-5-6");

test("current 1M models compact near 400K, as in Claude Code", () => {
  for (const id of ["claude-opus-5-6", "claude-opus-4-7", "claude-sonnet-5", "claude-haiku-5-5", "claude-fable-5-2"]) {
    assert.equal(autoCompactWindow(model(id), undefined, {}), 400_000, id);
  }
  assert.equal(autoCompactWindow({ ...model("default"), baseUrl: "process://claude-code/claude-opus-5-6" }, undefined, {}), 400_000);
  // Claude Code lets these fill their extended context.
  assert.equal(autoCompactWindow(model("claude-opus-4-6"), undefined, {}), 1_000_000);
  assert.equal(autoCompactWindow(model("claude-sonnet-4-6"), undefined, {}), 1_000_000);
  assert.equal(autoCompactWindow(model("claude-haiku-4-5-20251001", 200_000), undefined, {}), 200_000);
});

test("Claude Code's variable sets the window", () => {
  const window = (value: string, contextWindow?: number) =>
    autoCompactWindow(model("claude-opus-5-6", contextWindow), undefined, { [AUTO_COMPACT_WINDOW_ENV]: value });
  assert.equal(window("200000"), 200_000);
  assert.equal(window("250k"), 250_000);
  assert.equal(window("1M"), 1_000_000);
  assert.equal(window("2m"), 1_000_000, "at most the model's own window");
  assert.equal(window("500k", 200_000), 200_000);
  assert.equal(window("200"), 100_000, "at least 100K");
  for (const ignored of ["", "auto", "0", "-5", "lots"]) assert.equal(window(ignored), 400_000, ignored);
});

test("a reserve set for the model's real window never makes every turn compact", () => {
  for (const reserveTokens of [0, 16_384, 100_000, 400_000, 599_000, 800_000]) {
    const settings = { enabled: true, reserveTokens, keepRecentTokens: 20_000 };
    const contextWindow = autoCompactWindow(opus, reserveTokens, {});
    const point = contextWindow - reserveTokens;
    // Whichever comes first: the user's own point or Claude Code's.
    assert.equal(point, Math.min(1_000_000 - reserveTokens, reserveTokens < 16_384 ? 400_000 : 383_616), String(reserveTokens));
    assert.equal(shouldCompact(150_000, contextWindow, settings), false);
    assert.equal(shouldCompact(point + 1, contextWindow, settings), true);
  }
});

test("Pi gets the smaller window, its saved catalog the real one", async (t) => {
  const agentDir = process.env.PI_CODING_AGENT_DIR!;
  mkdirSync(agentDir, { recursive: true });
  const settings = join(agentDir, "settings.json");
  writeFileSync(settings, JSON.stringify({ compaction: { modelOverrides: { "claude-code/claude-opus-5-5": { reserveTokens: 700_000 } } } }));
  t.after(() => rmSync(settings));

  const store = new InMemoryModelsStore();
  const provider = createClaudeCodeProvider();
  const models = createModels({ modelsStore: store });
  models.setProvider(provider);
  const window = (id: string) => models.getModel("claude-code", id)?.contextWindow;
  assert.equal(window("claude-opus-5-6"), 400_000);
  assert.equal(window("claude-opus-5-5"), 1_000_000, "the user's own setting compacts at 300K");
  assert.equal(provider.getModels(), provider.getModels(), "mapped once per list");

  // As in `pi -p`, which subagents use: the catalog is restored without discovery.
  const saved = { ...provider.getModels()[1]!, id: "claude-saved", contextWindow: 1_000_000 };
  await store.write("claude-code", { models: [saved], checkedAt: 0 });
  await models.refresh({ allowNetwork: false });
  assert.equal(window("claude-saved"), 400_000);
  assert.partialDeepStrictEqual((await store.read("claude-code"))?.models, [{ id: "claude-saved", contextWindow: 1_000_000 }]);
});

test("the window comes from Claude Code's settings files, the model's own entry first", () => {
  const window = (...files: unknown[]) => autoCompactWindow(opus, undefined, {}, files);
  const own = (autoCompactWindow: unknown, name = "claude-opus-5-6") => ({ modelSettings: { [name]: { autoCompactWindow } } });
  assert.equal(window(undefined, { autoCompactWindow: 200_000 }), 200_000);
  assert.equal(window({ ...own(300_000), autoCompactWindow: 200_000 }), 300_000);
  assert.equal(window({ autoCompactWindow: 200_000 }, own(300_000)), 200_000, "the more specific file");
  assert.equal(window({ ...own("auto"), autoCompactWindow: 200_000 }), 400_000);
  assert.equal(window(own(300_000, "Claude-Opus-5-6[1m]")), 300_000);
  assert.equal(window(own(300_000, "claude-opus-5-5")), 400_000, "another model's");
  for (const ignored of [50_000, "300k", null]) assert.equal(window(own(ignored)), 400_000, String(ignored));
  assert.equal(autoCompactWindow(opus, undefined, { [AUTO_COMPACT_WINDOW_ENV]: "250k" }, [own(300_000)]), 250_000);
});

test("/autocompact reads sizes as Claude Code does", () => {
  const sizes = { auto: "auto", "300k": 300_000, "1M": 1_000_000, "200000": 200_000, "200": 200_000, "1000": 1_000_000 };
  for (const [text, tokens] of Object.entries(sizes)) assert.equal(parseWindow(text), tokens, text);
  for (const text of ["50k", "99", "5000", "lots", "-300k", ""]) assert.equal(parseWindow(text), undefined, text);
});

/** A project folder to run in and an empty Claude Code configuration folder. */
function folders(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-claude-code-autocompact-")));
  const saved = { cwd: process.cwd(), config: process.env.CLAUDE_CONFIG_DIR };
  const config = join(root, "config");
  const project = join(root, "project");
  mkdirSync(config);
  mkdirSync(join(project, ".claude"), { recursive: true });
  process.chdir(project);
  process.env.CLAUDE_CONFIG_DIR = config;
  t.after(() => {
    process.chdir(saved.cwd);
    process.env.CLAUDE_CONFIG_DIR = saved.config;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, project, settings: join(config, "settings.json") };
}

test("/autocompact saves the window where Claude Code does, and answers as it does", async (t) => {
  const { project, settings } = folders(t);
  const provider = createClaudeCodeProvider();
  const notes: string[] = [];
  let choice: string | undefined;
  const shown = () => provider.getModels().find((entry) => entry.id === "claude-opus-5-6")!;
  const ctx = {
    mode: "rpc",
    hasUI: false,
    model: shown(),
    ui: { notify: (text: string) => notes.push(text), select: async () => choice },
  };
  let command: any;
  registerAutoCompact(
    {
      registerCommand: (_name: string, spec: unknown) => (command = spec),
      registerProvider: () => (ctx.model = shown()),
      getSettings: () => ({}),
    } as any,
    provider,
  );
  const run = async (args: string) => {
    await command.handler(args, ctx);
    return notes.at(-1)!;
  };
  const saved = () => JSON.parse(readFileSync(settings, "utf8"));

  assert.match(await run(""), /^Auto-compact window for Opus 5\.6: auto \(400k tokens\)\nAuto-compact summarizes/u);
  writeFileSync(settings, JSON.stringify({ theme: "dark", modelSettings: { "claude-opus-5-6": { effortLevel: "medium" }, other: { effortLevel: "low" } } }));
  assert.equal(await run("300k"), "Auto-compact window for Opus 5.6 set to 300k tokens");
  assert.deepEqual(saved(), {
    theme: "dark",
    modelSettings: { "claude-opus-5-6": { effortLevel: "medium", autoCompactWindow: 300_000 }, other: { effortLevel: "low" } },
  });
  assert.equal(ctx.model.contextWindow, 300_000);
  assert.match(await run(""), /^Auto-compact window for Opus 5\.6: 300k tokens \(from settings\)\n/u);
  assert.equal(await run("2M"), "Auto-compact window for Opus 5.6 set to 2m tokens (capped to model limit of 1m)");
  assert.equal(ctx.model.contextWindow, 1_000_000, "up again, although Pi was shown less");
  assert.equal(await run("50k"), "Couldn't parse '50k'. Expected 'auto' or at least 100k tokens (e.g. 500k, 200000, or 200 as shorthand)");

  ctx.hasUI = true;
  choice = "auto";
  assert.equal(await run(""), "Auto-compact window for Opus 5.6 set to auto");
  assert.equal(saved().modelSettings["claude-opus-5-6"].autoCompactWindow, "auto");
  assert.equal(ctx.model.contextWindow, 400_000);

  writeFileSync(join(project, ".claude", "settings.json"), JSON.stringify({ autoCompactWindow: 200_000 }));
  assert.equal(await run("300k"), "Auto-compact window for Opus 5.6 set to 300k tokens, but a higher-priority override is active (200k tokens)");
  assert.equal(ctx.model.contextWindow, 200_000);

  process.env[AUTO_COMPACT_WINDOW_ENV] = "250k";
  t.after(() => delete process.env[AUTO_COMPACT_WINDOW_ENV]);
  assert.equal(await run("500k"), "CLAUDE_CODE_AUTO_COMPACT_WINDOW is set and takes precedence. Unset it to change this setting.");
  delete process.env[AUTO_COMPACT_WINDOW_ENV];

  writeFileSync(settings, "{ not json");
  assert.match(await run("300k"), /^Couldn't save the auto-compact window/u);
  assert.equal(readFileSync(settings, "utf8"), "{ not json", "a file it can't read keeps what it holds");
});

test("/autocompact changes the model of a running Pi session", { skip: process.platform === "win32", timeout: 60_000 }, async (t) => {
  const { root, project, settings } = folders(t);
  const claude = join(root, "claude");
  writeFileSync(claude, "#!/bin/sh\necho '{\"loggedIn\":true,\"authMethod\":\"claude.ai\",\"subscriptionType\":\"max\"}'\n", { mode: 0o755 });
  const cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "cli.js");
  const extension = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const args = [cli, "--mode", "rpc", "--no-session", "--no-mcp", "-ne", "-e", extension, "--model", "claude-code/claude-opus-5-6"];
  const pi = spawn(process.execPath, args, {
    cwd: project,
    env: { ...process.env, PI_OFFLINE: "1", PI_CLAUDE_CODE_COMMAND: claude, PI_CLAUDE_CODE_TOOLS: "0" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  t.after(() => pi.kill());
  const waiting = new Map<string, (data: any) => void>();
  createInterface({ input: pi.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.type === "response") waiting.get(message.id)?.(message);
  });
  let ids = 0;
  const ask = (request: object) =>
    new Promise<any>((done) => {
      const id = String(++ids);
      waiting.set(id, done);
      pi.stdin.write(JSON.stringify({ id, ...request }) + "\n");
    });
  const model = async () => (await ask({ type: "get_state" })).data.model;

  assert.equal((await model()).contextWindow, 400_000);
  for (const [size, tokens] of [["250k", 250_000], ["1m", 1_000_000], ["auto", 400_000]] as const) {
    assert.equal((await ask({ type: "prompt", message: "/autocompact " + size })).success, true);
    const now = await model();
    assert.deepEqual([now.provider, now.id, now.contextWindow], ["claude-code", "claude-opus-5-6", tokens]);
  }
  assert.equal(JSON.parse(readFileSync(settings, "utf8")).modelSettings["claude-opus-5-6"].autoCompactWindow, "auto");
  const { models } = (await ask({ type: "get_available_models" })).data;
  assert.ok(models.some((entry: any) => entry.id === "claude-opus-5-6" && entry.provider === "claude-code"), "still logged in");
});
