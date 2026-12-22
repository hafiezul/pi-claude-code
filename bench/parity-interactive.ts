/**
 * parity.ts for what only exists where someone can answer: plan mode, questions, reviews in
 * the background, goals that wait. The same scripted model answers Claude Code's terminal UI
 * (in tmux, with a configuration of its own) and Pi's RPC mode, a script answers both
 * programs' dialogs, and what each tells Claude is compared. Nothing is sent to Anthropic.
 *
 *   npx tsx bench/parity-interactive.ts [scenario ...]     VERBOSE=1 and LINES=1 as in parity.ts
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { call, cleanUp, report, repository, requireRedirect, say, sleep, startModel, work, type Asked, type Block, type Script } from "./scripted-model.ts";

const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, ".."));
const MODEL = "claude-opus-5-5";

/** The user at Claude Code's terminal. */
interface Terminal {
  type: (text: string) => void;
  key: (...names: string[]) => Promise<void>;
  screen: () => string;
}
interface Scenario extends Script {
  env?: Record<string, string>;
  settings?: Record<string, unknown>;
  /** What the user types, in order: each once Claude has had `pause` ms for the one before. */
  prompts: string[];
  pause?: number;
  /** Answers Claude Code's dialogs; starts with the first prompt. */
  terminal?: (user: Terminal) => Promise<void>;
  /** Answers Pi's dialogs, in order: an option by its start, or text. `undefined` dismisses one. */
  dialogs?: Array<string | undefined>;
}

const main = (first: Block[], ...rest: Block[][]) => ({ turn }: Asked) => [first, ...rest][turn - 1] ?? say(`MAIN ${turn}`);
const question = (extra: Record<string, unknown> = {}) => ({ question: "How?", header: "How", multiSelect: false, options: [{ label: "A", description: "first" }, { label: "B", description: "second" }], ...extra });
const planFile = (asked: Asked) => /(\/\S+\/plans\/\S+?\.md)/u.exec(JSON.stringify(asked.body.messages))?.[1] ?? "/tmp/no-plan.md";
const planning = (...rest: Array<(asked: Asked) => Block[]>) => (asked: Asked) =>
  [() => call("EnterPlanMode", {}), () => call("Write", { file_path: planFile(asked), content: "# Plan\n1. Do it\n" }), () => call("ExitPlanMode", {}), ...rest][asked.turn - 1]?.(asked) ?? say(`MAIN ${asked.turn}`);

const SCENARIOS: Record<string, Scenario> = {
  "a question": {
    prompts: ["MAIN go"],
    answer: main(call("AskUserQuestion", { questions: [question()] })),
    terminal: async (user) => user.key("Down", "Enter"),
    dialogs: ["B"],
  },
  "two questions": {
    prompts: ["MAIN go"],
    answer: main(call("AskUserQuestion", { questions: [question(), question({ question: "Which?", header: "Which" })] })),
    terminal: async (user) => user.key("Down", "Enter", "Enter", "Enter"),
    dialogs: ["B", "A", "Submit"],
  },
  "a question answered in own words": {
    prompts: ["MAIN go"],
    answer: main(call("AskUserQuestion", { questions: [question()] })),
    terminal: async (user) => {
      await user.key("Down", "Down");
      user.type("my own");
      await user.key("Enter");
    },
    dialogs: ["Type something else", "my own"],
  },
  "a question dismissed": {
    prompts: ["MAIN go", "MAIN what now"],
    answer: main(call("AskUserQuestion", { questions: [question()] })),
    terminal: async (user) => user.key("Escape"),
    dialogs: [undefined],
  },
  "a plan approved": {
    prompts: ["MAIN go"],
    answer: planning(),
    terminal: async (user) => user.key("Enter"),
    dialogs: ["Yes"],
    pause: 9_000,
  },
  "a plan dismissed": {
    prompts: ["MAIN go", "MAIN what now"],
    answer: planning(),
    terminal: async (user) => user.key("Escape"),
    dialogs: [undefined],
    pause: 8_000,
  },
  "a plan sent back": {
    prompts: ["MAIN go"],
    answer: planning(),
    terminal: async (user) => {
      await user.key("Up");
      user.type("use a loop");
      await user.key("Enter");
    },
    dialogs: ["Tell Claude what to change", "use a loop"],
    pause: 9_000,
  },
  "background command": {
    prompts: ["MAIN go"],
    answer: main(call("Bash", { command: "sleep 2; echo hi", description: "Say hi", run_in_background: true })),
  },
  "a command reaches its timeout": { prompts: ["MAIN go"], answer: main(call("Bash", { command: "sleep 3", description: "Nap", timeout: 1_000 })), pause: 8_000 },
  "background agent": {
    prompts: ["MAIN go"],
    answer: (asked) => (asked.prompt.startsWith("SUB") ? say("sub report") : main(call("Agent", { description: "Do sub", prompt: "SUB please" }))(asked)),
  },
  "ultracode in a prompt": { settings: { enableWorkflows: true }, prompts: ["MAIN fix it ultracode please", "MAIN again"], answer: main(say("done")), pause: 5_000 },
  "/effort ultracode": { settings: { enableWorkflows: true }, prompts: ["/effort ultracode", "MAIN go", "/effort ultracode off", "MAIN go on"], answer: main(say("done")), pause: 3_000 },
  "a goal": {
    prompts: ["/goal all tests pass"],
    judge: (count) => ({ ok: count > 2, reason: `check ${count}` }),
    answer: (asked) => say(`turn ${asked.turn}`),
  },
  "a goal waits for work": {
    prompts: ["/goal all tests pass"],
    judge: () => ({ ok: true, reason: "done" }),
    answer: (asked) => (asked.turn === 1 ? call("Bash", { command: "sleep 3; echo x", description: "Nap", run_in_background: true }) : say(`turn ${asked.turn}`)),
    pause: 9_000,
  },
  "a goal check fails": {
    prompts: ["/goal all tests pass", "MAIN go on"],
    judge: (count) => (count > 4 ? { ok: true, reason: "done" } : undefined),
    answer: (asked) => say(`turn ${asked.turn}`),
    pause: 12_000,
  },
};

const MARK = /[^\n]*(?:◐|⏵⏵|▝|▐|▗)[^\n]*/gu;

async function claude(scenario: Scenario): Promise<{ told: string[]; efforts: string[]; output: string }> {
  const model = await startModel(scenario);
  const cwd = repository("claude-repo", scenario.settings);
  const config = join(work, "claude-config");
  mkdirSync(config, { recursive: true });
  // Signed in with a token of its own, so neither the user's login nor their settings are used.
  writeFileSync(
    join(config, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, theme: "dark", projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }),
  );
  const env: Record<string, string> = {
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_AUTH_TOKEN: "bench",
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ...scenario.env,
  };
  const allow = ["Agent", "Bash", "Read", "Write", "Edit", "Skill", "Monitor", "Workflow"];
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  const inherited = Object.keys(process.env).filter((name) => /^(?:CLAUDE|ANTHROPIC)/u.test(name));
  const file = join(work, "claude.sh");
  writeFileSync(
    file,
    [
      `unset TMUX ${inherited.join(" ")}`,
      ...Object.entries(env).map(([name, value]) => `export ${name}=${quote(value)}`),
      `cd ${quote(cwd)}`,
      `exec claude --model ${MODEL} --permission-mode default --strict-mcp-config --settings ${quote(JSON.stringify({ permissions: { allow }, attribution: { commit: "", pr: "" }, ...scenario.settings }))}`,
    ].join("\n"),
  );
  const socket = `pi-parity-${process.pid}`;
  const tmux = (...args: string[]) => execFileSync("tmux", ["-L", socket, ...args], { encoding: "utf8" });
  const user: Terminal = {
    type: (text) => void tmux("send-keys", "-t", "p", "-l", text),
    key: async (...names) => {
      for (const name of names) {
        await sleep(500);
        tmux("send-keys", "-t", "p", name);
      }
      await sleep(300);
    },
    screen: () => tmux("capture-pane", "-p", "-t", "p").replace(MARK, "").replace(/\n{2,}/gu, "\n").trim(),
  };
  tmux("-f", "/dev/null", "new-session", "-d", "-s", "p", "-x", "150", "-y", "50", `bash ${file}`);
  try {
    await sleep(3_500);
    for (const [index, prompt] of scenario.prompts.entries()) {
      user.type(prompt);
      await user.key("Enter");
      const until = sleep(scenario.pause ?? 6_000);
      if (index === 0 && scenario.terminal) {
        await sleep(scenario.pause ? 5_000 : 2_500);
        await scenario.terminal(user);
      }
      await until;
    }
    if (process.env.SCREEN) console.log(user.screen());
    return { told: model.told, efforts: model.efforts, output: "" };
  } finally {
    tmux("kill-server");
    model.close();
  }
}

const agentDir = join(work, "agent");
mkdirSync(agentDir, { recursive: true });
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [join(root, "src/index.ts")], defaultThinkingLevel: "medium", retry: { enabled: false } }));

async function pi(scenario: Scenario): Promise<{ told: string[]; efforts: string[]; output: string }> {
  const model = await startModel(scenario);
  const child = spawn("pi", ["--mode", "rpc", "--approve", "--no-mcp", "--no-session", "--model", `claude-code/${MODEL}`, "--thinking", "medium"], {
    cwd: repository("pi-repo", scenario.settings),
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      PI_BENCH_UPSTREAM: `http://127.0.0.1:${model.port}`,
      NODE_OPTIONS: `--import=${pathToFileURL(join(import.meta.dirname, "redirect.mjs")).href}`,
      ...scenario.env,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const send = (message: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const dialogs = [...(scenario.dialogs ?? [])];
  let pending = "";
  child.stdout.on("data", (chunk) => {
    pending += chunk;
    for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.type !== "extension_ui_request") continue;
      if (process.env.SCREEN) console.log(`  ${event.method}: ${JSON.stringify(event.title ?? event.message ?? event.statusText)} ${event.options ? JSON.stringify(event.options) : ""}`);
      if (!["select", "input", "editor", "confirm"].includes(event.method)) continue;
      const wanted = dialogs.shift();
      const value = event.options?.find((option: string) => wanted !== undefined && option.startsWith(wanted)) ?? wanted;
      send({ type: "extension_ui_response", id: event.id, ...(value === undefined ? { cancelled: true } : { value }) });
    }
  });
  try {
    await sleep(3_000);
    for (const prompt of scenario.prompts) {
      send({ type: "prompt", message: prompt });
      await sleep(scenario.pause ?? 6_000);
    }
    return { told: model.told, efforts: model.efforts, output: "" };
  } finally {
    child.kill("SIGTERM");
    model.close();
  }
}

let different = 0;
try {
  await requireRedirect();
  const wanted = process.argv.slice(2);
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    if (wanted.length && !wanted.some((part) => name.includes(part))) continue;
    if (!report(name, await claude(scenario), await pi(scenario))) different += 1;
  }
} finally {
  cleanUp();
}
console.log(different ? `${different} different` : "All the same");
process.exitCode = different ? 1 : 0;
