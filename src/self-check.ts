import { execFile } from "node:child_process";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ALLOW_USAGE_CREDITS_ENV } from "./billing.ts";
import { captureProcess, claudeEnvironment, getClaudeStatus, resolveClaudeExecutable } from "./claude-cli.ts";
import { isClaudeModel, MODE_ENV } from "./claude-mode.ts";
import { captureClaudeCodePrompt, claudeCodeModelId } from "./claude-prompt.ts";
import {
  CLAUDE_CODE_ACTIVE_TOOL_NAMES,
  CLAUDE_CODE_INTERACTIVE_TOOL_NAMES,
  CLAUDE_CODE_CORE_PROFILE_EXTRA_TOOLS,
  CLAUDE_CODE_UNCAPTURED_TOOL_NAMES,
} from "./claude-tools/names.ts";
import { claudeCodeToolsMode, envFlagEnabled } from "./env.ts";
import { PROVIDER_ID, resolvedModelId } from "./model-catalog.ts";

/** The Claude Code release this fork's tool definitions and relay were checked against. */
export const TESTED_CLAUDE_CODE_VERSION = "2.1.357";

/** The tools Claude Code mode cannot work without (`--tools` requires them, see claude-prompt.ts). */
const REQUIRED_TOOLS = ["Read", "Edit", "Write", "Bash"] as const;

/** The tools Claude Code declares in its own request, so a prompt capture should find all of them. */
const CAPTURABLE_TOOLS = CLAUDE_CODE_ACTIVE_TOOL_NAMES.filter((name) => !CLAUDE_CODE_UNCAPTURED_TOOL_NAMES.has(name));

const CORE_PROFILE_TOOL_COUNT = 6 + CLAUDE_CODE_CORE_PROFILE_EXTRA_TOOLS.length;

/** `info`: optional, nothing to fix; it doesn't count as a warning. */
export type CheckStatus = "ok" | "info" | "warn" | "fail" | "skip";

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface SelfCheckInput {
  /** The environment the provider uses to find Claude Code (see `claudeCodeEnv`). */
  env: Record<string, string | undefined>;
  /**
   * The environment Claude Code mode captures the prompt with. The mode reads only
   * `process.env`, not the provider's config, so that is the default.
   */
  modeEnv?: Record<string, string | undefined>;
  cwd: string;
  model?: Model<Api>;
  activeTools: readonly string[];
  signal?: AbortSignal;
  /** Overrides for tests. */
  captureTimeoutMs?: number;
  probe?: (command: string, args: string[]) => Promise<boolean>;
  platform?: NodeJS.Platform;
}

/** Install commands for a helper program, by package manager. */
interface Packages {
  brew: string;
  apt: string;
  scoop: string;
}

const RIPGREP: Packages = { brew: "ripgrep", apt: "ripgrep", scoop: "ripgrep" };
const POPPLER: Packages = { brew: "poppler", apt: "poppler-utils", scoop: "poppler" };

function installCommand(packages: Packages, platform: NodeJS.Platform): string {
  if (platform === "darwin") return `\`brew install ${packages.brew}\``;
  if (platform === "win32") return `\`scoop install ${packages.scoop}\``;
  return `your package manager, e.g. \`sudo apt-get install ${packages.apt}\``;
}

/** Whether a helper program runs at all. A non-zero exit still means it is installed. */
function probeProgram(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 5_000, windowsHide: true }, (error) => {
      resolve(!error || (error as NodeJS.ErrnoException).code !== "ENOENT");
    });
  });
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
 * Check that Claude Code and this extension are set up to work. The prompt capture's
 * request goes to a local recorder, not to Anthropic, though Claude Code itself may
 * still contact Anthropic, for example to refresh its login.
 */
export async function runSelfCheck(input: SelfCheckInput): Promise<Check[]> {
  const checks: Check[] = [];
  const probe = input.probe ?? probeProgram;
  const platform = input.platform ?? process.platform;

  const model = input.model;
  const toolsMode = claudeCodeToolsMode(process.env, MODE_ENV);
  const modeOn = toolsMode !== "off";
  // Claude Code mode applies only to this extension's provider; other providers stay on normal Pi.
  const claudeModel = !!model && isClaudeModel(model);
  const modeEnv = input.modeEnv ?? process.env;

  // This extension's turns find Claude Code with the provider's `env`; the mode's capture uses `modeEnv`.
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

  // A version other than the tested one is fine when the prompt capture below reads
  // all its tool definitions: the mode uses the installed version's prompt and tools.
  let untested: { check: Check; version: string } | undefined;
  if (!status.command) {
    checks.push({ name: "Version", status: "skip", detail: "Claude Code was not found" });
  } else {
    try {
      const result = await captureProcess(status.command, ["--version"], claudeEnvironment(input.env), input.signal, 10_000);
      const version = result.code === 0 ? /\d+\.\d+\.\d+/u.exec(result.stdout)?.[0] : undefined;
      if (result.code !== 0) {
        const output = (result.stderr || result.stdout).trim().slice(-300);
        checks.push({
          name: "Version",
          status: "warn",
          detail: `\`claude --version\` exited with code ${result.code}${output ? `: ${output}` : ""}`,
        });
      } else if (!version) {
        checks.push({ name: "Version", status: "warn", detail: `couldn't read the version from \`claude --version\`` });
      } else {
        const order = compareVersions(version, TESTED_CLAUDE_CODE_VERSION);
        if (order === 0) {
          checks.push({ name: "Version", status: "ok", detail: version });
        } else {
          const check: Check = {
            name: "Version",
            status: "warn",
            detail: `${version}, ${order > 0 ? "newer" : "older"} than ${TESTED_CLAUDE_CODE_VERSION}, the version this extension was tested with`,
          };
          untested = { check, version };
          checks.push(check);
        }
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

  if (!modeOn) {
    checks.push({ name: "Claude Code mode", status: "warn", detail: `off (${MODE_ENV}=${process.env[MODE_ENV]})` });
  } else if (!model) {
    checks.push({ name: "Claude Code mode", status: "skip", detail: "no model selected" });
  } else if (!claudeModel) {
    checks.push({
      name: "Claude Code mode",
      status: "skip",
      detail: `applies to ${PROVIDER_ID} models only; ${model.provider}/${model.id} stays on normal Pi`,
    });
  } else {
    // Plan mode and questions are only there where someone can answer.
    const answered = CLAUDE_CODE_INTERACTIVE_TOOL_NAMES.some((name) => input.activeTools.includes(name));
    // Workflow follows the plan and Claude Code's own settings.
    const workflows = input.activeTools.includes("Workflow");
    const allTools = CLAUDE_CODE_ACTIVE_TOOL_NAMES.length - (answered ? 0 : CLAUDE_CODE_INTERACTIVE_TOOL_NAMES.length) - (workflows ? 0 : 1);
    const expectedCount = toolsMode === "core" ? CORE_PROFILE_TOOL_COUNT : allTools;
    const active = CLAUDE_CODE_ACTIVE_TOOL_NAMES.filter((name) => input.activeTools.includes(name));
    const missing = REQUIRED_TOOLS.filter((name) => !input.activeTools.includes(name));
    const profileNote = toolsMode === "core" ? " (core profile)" : "";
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
            detail: `on${profileNote} for ${model.provider}/${model.id}, ${active.length} of ${expectedCount} tools active`,
          },
    );
  }

  if (!modeOn || !claudeModel) {
    checks.push({ name: "Prompt capture", status: "skip", detail: `needs Claude Code mode with a ${PROVIDER_ID} model` });
  } else {
    // Not gated on `status`: it may come from the provider's environment, and the
    // capture reports a missing or logged-out Claude Code itself.
    try {
      const prompt = await captureClaudeCodePrompt({
        model: claudeCodeModelId(resolvedModelId(model)),
        cwd: input.cwd,
        env: modeEnv,
        signal: input.signal,
        // Shorter than the mode's 60 s so the interactive command answers sooner.
        timeoutMs: input.captureTimeoutMs ?? 30_000,
      });
      const missing = CAPTURABLE_TOOLS.filter((name) => !(name in prompt.tools));
      const found = CAPTURABLE_TOOLS.length - missing.length;
      const local = "the request went to a local recorder, not to Anthropic";
      checks.push(
        missing.length
          ? {
              name: "Prompt capture",
              status: "warn",
              detail: `read Claude Code's prompt and ${found} of ${CAPTURABLE_TOOLS.length} tool definitions; missing ${missing.join(", ")} (${local})`,
            }
          : {
              name: "Prompt capture",
              status: "ok",
              detail: `read Claude Code's prompt and all ${CAPTURABLE_TOOLS.length} tool definitions it sends (${local})`,
            },
      );
      // Only a capture of the same `claude` vouches for the version read above.
      const captured = untested && !missing.length ? await resolveClaudeExecutable({ ...process.env, ...modeEnv }) : undefined;
      if (untested && captured === status.command) {
        untested.check.status = "ok";
        untested.check.detail = `${untested.version} (tested with ${TESTED_CLAUDE_CODE_VERSION}; its prompt and tool definitions read fine)`;
      }
    } catch (error) {
      if (input.signal?.aborted) throw error;
      // The provider works without it: the capture is best-effort.
      checks.push({ name: "Prompt capture", status: "warn", detail: message(error) });
    }
  }

  const [ripgrep, poppler] = await Promise.all([probe("rg", ["--version"]), probe("pdftoppm", ["-v"])]);
  checks.push(
    ripgrep
      ? { name: "ripgrep", status: "ok", detail: "installed" }
      : {
          name: "ripgrep",
          status: "warn",
          detail: `\`rg\` not found: Grep fails and Glob uses a slower fallback; install it with ${installCommand(RIPGREP, platform)}`,
        },
    poppler
      ? { name: "poppler", status: "ok", detail: "installed" }
      : {
          name: "poppler",
          status: "info",
          detail: `not installed (optional): only needed to Read PDF pages; install it with ${installCommand(POPPLER, platform)}`,
        },
  );

  // Only this extension's provider refuses turns charged to usage credits.
  checks.push(
    model?.provider !== PROVIDER_ID
      ? { name: "Usage credits", status: "skip", detail: `applies only to ${PROVIDER_ID} models` }
      : envFlagEnabled(input.env[ALLOW_USAGE_CREDITS_ENV])
        ? { name: "Usage credits", status: "warn", detail: `turns charged to usage credits are allowed (${ALLOW_USAGE_CREDITS_ENV})` }
        : { name: "Usage credits", status: "ok", detail: "turns charged to usage credits are refused" },
  );

  return checks;
}

const MARKS: Record<CheckStatus, string> = { ok: "✓", info: "·", warn: "!", fail: "✗", skip: "-" };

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
