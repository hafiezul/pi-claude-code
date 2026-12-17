import { execFile } from "node:child_process";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ALLOW_USAGE_CREDITS_ENV } from "./billing.ts";
import { captureProcess, getClaudeStatus } from "./claude-cli.ts";
import { isClaudeModel, MODE_ENV } from "./claude-mode.ts";
import { captureClaudeCodePrompt, claudeCodeModelId } from "./claude-prompt.ts";
import { CLAUDE_CODE_TOOL_NAMES } from "./claude-tools/names.ts";
import { envFlagEnabled, settingOn } from "./env.ts";
import { PROVIDER_ID } from "./model-catalog.ts";

/** The Claude Code release this fork's tool definitions and relay were checked against. */
export const TESTED_CLAUDE_CODE_VERSION = "2.1.348";

/** The tools Claude Code mode cannot work without (`--tools` requires them, see claude-prompt.ts). */
const REQUIRED_TOOLS = ["Read", "Edit", "Write", "Bash"] as const;

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface SelfCheckInput {
  /** The environment the provider uses to find Claude Code (see `claudeCodeEnv`). */
  env: Record<string, string | undefined>;
  cwd: string;
  model?: Model<Api>;
  activeTools: readonly string[];
  signal?: AbortSignal;
  /** Overrides for tests. */
  captureTimeoutMs?: number;
  probe?: (command: string, args: string[]) => Promise<boolean>;
}

/** Whether a helper program runs at all. A non-zero exit still means it is installed. */
function probeProgram(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 5_000, windowsHide: true }, (error) => {
      resolve(!error || (error as NodeJS.ErrnoException).code !== "ENOENT");
    });
  });
}

function definedEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return Math.sign(diff);
  }
  return 0;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Check that Claude Code and this extension are set up to work, without sending
 * anything to Anthropic: the prompt capture talks only to a local recorder.
 */
export async function runSelfCheck(input: SelfCheckInput): Promise<Check[]> {
  const checks: Check[] = [];
  const probe = input.probe ?? probeProgram;

  const status = await getClaudeStatus(input.env, input.signal);
  if (!status.available || !status.loggedIn) {
    checks.push({ name: "Claude Code", status: "fail", detail: status.detail ?? "Claude Code is not ready" });
  } else if (!status.subscription) {
    checks.push({
      name: "Claude Code",
      status: "warn",
      detail: `logged in without a Claude subscription${status.authMethod ? ` (${status.authMethod})` : ""}`,
    });
  } else {
    checks.push({ name: "Claude Code", status: "ok", detail: `installed and logged in (${status.plan})` });
  }

  if (!status.command) {
    checks.push({ name: "Version", status: "skip", detail: "Claude Code was not found" });
  } else {
    try {
      const result = await captureProcess(status.command, ["--version"], definedEnv(input.env), input.signal, 10_000);
      const version = /\d+\.\d+\.\d+/u.exec(result.stdout)?.[0];
      if (!version) {
        checks.push({ name: "Version", status: "warn", detail: `couldn't read the version from \`claude --version\`` });
      } else {
        const order = compareVersions(version, TESTED_CLAUDE_CODE_VERSION);
        checks.push(
          order === 0
            ? { name: "Version", status: "ok", detail: version }
            : {
                name: "Version",
                status: "warn",
                detail: `${version}, ${order > 0 ? "newer" : "older"} than ${TESTED_CLAUDE_CODE_VERSION}, the version this extension was tested with`,
              },
        );
      }
    } catch (error) {
      if (input.signal?.aborted) throw error;
      checks.push({ name: "Version", status: "warn", detail: `\`claude --version\` failed: ${message(error)}` });
    }
  }

  const changed = Object.keys(input.env)
    .filter((name) => name.startsWith("PI_CLAUDE_CODE_") && input.env[name]?.trim())
    .sort();
  checks.push({
    name: "Settings",
    status: "ok",
    detail: changed.length ? changed.map((name) => `${name}=${input.env[name]}`).join(", ") : "defaults",
  });

  const model = input.model;
  const modeOn = settingOn(MODE_ENV, true);
  const claudeModel = !!model && isClaudeModel(model);
  if (!modeOn) {
    checks.push({ name: "Claude Code mode", status: "warn", detail: `off (${MODE_ENV}=0)` });
  } else if (!model) {
    checks.push({ name: "Claude Code mode", status: "skip", detail: "no model selected" });
  } else if (!claudeModel) {
    checks.push({
      name: "Claude Code mode",
      status: "skip",
      detail: `${model.provider}/${model.id} is not a Claude model; the mode turns on when you pick one`,
    });
  } else {
    const active = CLAUDE_CODE_TOOL_NAMES.filter((name) => input.activeTools.includes(name));
    const missing = REQUIRED_TOOLS.filter((name) => !input.activeTools.includes(name));
    checks.push(
      missing.length
        ? {
            name: "Claude Code mode",
            status: "warn",
            detail: `${missing.join(", ")} not active for ${model.provider}/${model.id}; a tool allowlist keeps Pi's tools`,
          }
        : {
            name: "Claude Code mode",
            status: "ok",
            detail: `on for ${model.provider}/${model.id}, ${active.length} of ${CLAUDE_CODE_TOOL_NAMES.length} tools active`,
          },
    );
  }

  if (!modeOn || !claudeModel || !status.loggedIn) {
    checks.push({
      name: "Prompt capture",
      status: "skip",
      detail: !status.loggedIn ? "needs Claude Code logged in" : "needs Claude Code mode with a Claude model",
    });
  } else {
    try {
      const prompt = await captureClaudeCodePrompt({
        model: claudeCodeModelId(model.id),
        cwd: input.cwd,
        env: input.env,
        signal: input.signal,
        timeoutMs: input.captureTimeoutMs ?? 30_000,
      });
      const tools = Object.keys(prompt.tools).length;
      checks.push({
        name: "Prompt capture",
        status: tools === CLAUDE_CODE_TOOL_NAMES.length ? "ok" : "warn",
        detail: `read Claude Code's prompt and ${tools} of ${CLAUDE_CODE_TOOL_NAMES.length} tool definitions (nothing sent to Anthropic)`,
      });
    } catch (error) {
      if (input.signal?.aborted) throw error;
      // This extension's provider works without it (the capture is best-effort there); other providers refuse the turn.
      const status = model.provider === PROVIDER_ID ? "warn" : "fail";
      checks.push({ name: "Prompt capture", status, detail: message(error) });
    }
  }

  const [ripgrep, poppler] = await Promise.all([probe("rg", ["--version"]), probe("pdftoppm", ["-v"])]);
  checks.push(
    ripgrep
      ? { name: "ripgrep", status: "ok", detail: "installed" }
      : { name: "ripgrep", status: "warn", detail: "`rg` not found: Grep fails and Glob uses a slower fallback" },
    poppler
      ? { name: "poppler", status: "ok", detail: "installed" }
      : { name: "poppler", status: "warn", detail: "`pdftoppm` not found: Read can't render PDF pages" },
  );

  checks.push(
    envFlagEnabled(input.env[ALLOW_USAGE_CREDITS_ENV])
      ? { name: "Usage credits", status: "warn", detail: `turns charged to usage credits are allowed (${ALLOW_USAGE_CREDITS_ENV})` }
      : { name: "Usage credits", status: "ok", detail: "turns charged to usage credits are refused" },
  );

  return checks;
}

const MARKS: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗", skip: "-" };

/** One summary line, then one line per check. */
export function formatSelfCheck(checks: readonly Check[]): { text: string; level: "info" | "warning" | "error" } {
  const failures = checks.filter((check) => check.status === "fail").length;
  const warnings = checks.filter((check) => check.status === "warn").length;
  const summary = failures
    ? `pi-claude-code self-check: ${failures} problem${failures === 1 ? "" : "s"}`
    : warnings
      ? `pi-claude-code self-check: working, ${warnings} warning${warnings === 1 ? "" : "s"}`
      : "pi-claude-code self-check: all good";
  const lines = checks.map((check) => `${MARKS[check.status]} ${check.name}: ${check.detail}`);
  return { text: [summary, ...lines].join("\n"), level: failures ? "error" : warnings ? "warning" : "info" };
}
