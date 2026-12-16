import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { formatSkillsForPrompt, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { replacesSystemPrompt } from "./claude-cli.ts";
import {
  ancestorFolders,
  claudeConfigDir,
  launchInstructionFiles,
  subfolderInstructionFiles,
  subfolderInstructionText,
} from "./claude-md.ts";
import { applyClaudeCodePrompt, captureClaudeCodePrompt, claudeCodeModelId, type ClaudeCodePrompt } from "./claude-prompt.ts";
import {
  CLAUDE_CODE_DEFERRED_TOOL_NAMES,
  CLAUDE_CODE_DIRECT_EXTRA_TOOLS,
  CLAUDE_CODE_TOOL_NAMES,
  isKnownClaudeCodeToolName,
  PI_TO_CLAUDE_TOOL,
} from "./claude-tools/names.ts";
import { disposeSessionState, getSessionState } from "./claude-tools/state.ts";
import { registerClaudeCodeTools, type DeferredExposureMode } from "./claude-tools/tools.ts";
import { envFlagEnabled } from "./env.ts";
import { PROVIDER_ID, supportsEffortMessages } from "./model-catalog.ts";

/**
 * Claude Code mode: while a Claude model is selected, Pi's core tools are swapped
 * for Claude Code's full built-in tool set (Read, Edit, Write, Bash, Glob, Grep,
 * Skill, Agent, NotebookEdit, WebFetch, WebSearch, Task*, Monitor, Cron*,
 * ScheduleWakeup, EnterWorktree/ExitWorktree, SendMessage, ListAgents, Workflow,
 * PushNotification, ReportFindings, DesignSync), Claude Code's extra instruction
 * files are loaded, and `ultrathink` raises effort for one turn. Switching to
 * another model restores Pi's tools.
 *
 * Claude models are this extension's own provider and every model Pi reaches
 * through its Anthropic Messages client with `claude` in its id (GitHub Copilot,
 * a company gateway, ...). For direct Claude models (and for codemode script
 * declarations on all Claude models), the extension reads Claude Code's system
 * prompt and tool definitions from the user's `claude` once per model and folder
 * (claude-prompt.ts) and re-registers Pi's tool definitions with them so direct
 * mode, codemode `on`, and codemode `only` all see Claude Code's exact schemas
 * and descriptions.
 *
 * Settings (environment variables):
 * - PI_CLAUDE_CODE_TOOLS=0 turns the whole mode off;
 * - PI_CLAUDE_CODE_CLAUDE_MD=0 skips the extra instruction files;
 * - PI_CLAUDE_CODE_DEFER_TOOLS=0 activates deferred Claude Code tools directly even when codemode/tool_search is active;
 * - PI_CLAUDE_CODE_EFFORT_TOOL=1 adds a change_reasoning tool (off by default).
 * The system prompt setting, PI_CLAUDE_CODE_SYSTEM_PROMPT, is read in claude-cli.ts.
 */

export const MODE_ENV = "PI_CLAUDE_CODE_TOOLS";
export const CLAUDE_MD_ENV = "PI_CLAUDE_CODE_CLAUDE_MD";
export const DEFER_TOOLS_ENV = "PI_CLAUDE_CODE_DEFER_TOOLS";
export const EFFORT_TOOL_ENV = "PI_CLAUDE_CODE_EFFORT_TOOL";
export const EFFORT_TOOL_NAME = "change_reasoning";

/** Pi's tools hidden without a 1:1 counterpart (Claude Code lists directories with Bash/Glob). */
const HIDDEN_PI_TOOLS = ["ls"];

function settingOn(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? fallback : envFlagEnabled(value);
}

export interface ModeState {
  on: boolean;
  /** Pi tools the mode took out, restored when it ends. */
  removed: string[];
}

function unique(names: string[]): string[] {
  return [...new Set(names)];
}

function sameTools(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((name) => right.includes(name));
}

export interface PlanActiveToolsOptions {
  platform?: NodeJS.Platform;
  effortTool?: boolean;
  /**
   * Whether to activate Claude Code's extra built-in tools (Skill, Agent, Task*, ...).
   * Defaults to true whenever the standard coding pair (read + bash) is active.
   */
  extraTools?: boolean;
  /**
   * Whether deferred Claude Code tools stay `deferred` (reachable via codemode/tool_search)
   * instead of being added directly to the active list. Defaults to true when `codemode`
   * or `tool_search` is active.
   */
  deferTools?: boolean;
}

/**
 * The active tool list for a mode change. Pure, for tests: given the current
 * active tools, returns the next list and updates `state`.
 */
export function planActiveTools(
  active: string[],
  state: ModeState,
  want: boolean,
  options: PlanActiveToolsOptions = {},
): string[] {
  const ours: string[] = [...CLAUDE_CODE_TOOL_NAMES, EFFORT_TOOL_NAME];
  if (want) {
    const replaced = unique([
      ...(state.on ? state.removed : []),
      ...active.filter((name) => name in PI_TO_CLAUDE_TOOL || HIDDEN_PI_TOOLS.includes(name)),
    ]);
    state.removed = replaced;
    state.on = true;

    const added = replaced.filter((name) => name in PI_TO_CLAUDE_TOOL).map((name) => PI_TO_CLAUDE_TOOL[name]!);
    const hasCorePair =
      (replaced.includes("read") || active.includes("Read")) &&
      (replaced.includes("bash") || active.includes("Bash"));
    const includeExtras = options.extraTools ?? hasCorePair;
    const canDefer = active.includes("codemode") || active.includes("tool_search");
    const defer = options.deferTools ?? canDefer;

    const extras: string[] = includeExtras
      ? [
          "Glob",
          "Grep",
          ...CLAUDE_CODE_DIRECT_EXTRA_TOOLS,
          ...(defer ? [] : CLAUDE_CODE_DEFERRED_TOOL_NAMES),
        ]
      : [];
    const effort = options.effortTool ? [EFFORT_TOOL_NAME] : [];
    const kept = active.filter((name) => !replaced.includes(name) && (name !== EFFORT_TOOL_NAME || options.effortTool));
    return unique([...kept, ...added, ...extras, ...effort]);
  }
  // Off. When turning off an active mode, restore the exact Pi tools it took out;
  // otherwise undo a persisted selection that still holds Claude Code's tools.
  const restored = state.on
    ? state.removed
    : Object.entries(PI_TO_CLAUDE_TOOL)
        .filter(([, claudeName]) => active.includes(claudeName))
        .map(([piName]) => piName);
  state.on = false;
  state.removed = [];
  return unique([...active.filter((name) => !ours.includes(name)), ...restored]);
}

/** Effort levels the change_reasoning tool offers, as Pi thinking levels. */
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
const ULTRATHINK = /\bultrathink\b/iu;
const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Merge extra instruction files into Pi's list in Claude Code's order: global
 * files first (managed policy, Claude Code's user folder, Pi's own global file),
 * then folder by folder from the top down to `cwd`, with CLAUDE.local.md last in
 * its folder. A folder's `.claude/` files belong to that folder.
 */
export function orderContextFiles(
  cwd: string,
  piFiles: Array<{ path: string; content: string }>,
  extraFiles: Array<{ path: string; content: string }>,
  configDir: string = claudeConfigDir(),
): Array<{ path: string; content: string }> {
  const folders = ancestorFolders(cwd);
  const config = resolve(configDir);
  const ownerFolder = (path: string): number | undefined => {
    const full = resolve(path);
    if (isInsideFolder(config, full)) return -1;
    for (let index = folders.length - 1; index >= 0; index--) {
      const folder = folders[index]!;
      if (dirname(full) === folder || isInsideFolder(join(folder, ".claude"), full)) return index;
    }
    return undefined;
  };
  const rank = (path: string): number => (basename(path) === "CLAUDE.local.md" ? 1 : 0);
  const entries: Array<{ file: { path: string; content: string }; order: number; folder: number; rank: number }> = [];
  for (const file of piFiles) {
    entries.push({ file, order: entries.length, folder: ownerFolder(file.path) ?? -1, rank: rank(file.path) });
  }
  let previous = { folder: -1, rank: 0 };
  for (const file of extraFiles) {
    const folder = ownerFolder(file.path);
    const place = folder === undefined ? previous : { folder, rank: rank(file.path) };
    entries.push({ file, order: entries.length, ...place });
    previous = place;
  }
  return entries
    .sort((a, b) => a.folder - b.folder || a.rank - b.rank || a.order - b.order)
    .map((entry) => entry.file);
}

/** Custom message type of a subfolder's instruction files. */
export const SUBFOLDER_INSTRUCTIONS_MESSAGE = "claude-code-instructions";

/**
 * Pi's skills list, telling Claude to load a skill's file with Read, or, when Read is
 * reachable only through codemode scripts, naming no tool.
 */
export function skillsSection(skills: Parameters<typeof formatSkillsForPrompt>[0], readHidden = false): string {
  if (readHidden) return formatSkillsForPrompt(skills, "indirect").trim();
  return formatSkillsForPrompt(skills, "read").replace("Use the read tool", "Use the Read tool").trim();
}

function isInsideFolder(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Whether Claude Code mode applies to a model: this extension's provider, or a Claude model on Anthropic Messages. */
export function isClaudeModel(model: Pick<Model<Api>, "provider" | "api" | "id"> | undefined): boolean {
  if (!model) return false;
  return model.provider === PROVIDER_ID || (model.api === "anthropic-messages" && /claude/iu.test(model.id));
}

/** A Claude model that Pi's own Anthropic client reaches, so the extension supplies Claude Code's prompt. */
function isDirectClaudeModel(model: Model<Api> | undefined): model is Model<Api> {
  return !!model && model.provider !== PROVIDER_ID && isClaudeModel(model);
}

/** Whether the active codemode tool hides every other active `direct` tool from the model. */
function codemodeHidesTools(pi: ExtensionAPI, active: string[]): boolean {
  if (!active.includes("codemode")) return false;
  try {
    return pi.getSettings().codemode?.mode === "only";
  } catch {
    return false;
  }
}

export function registerClaudeCodeMode(pi: ExtensionAPI): void {
  const modeEnabled = settingOn(MODE_ENV, true);
  // Registered even with the mode off: a session that used them must still be able
  // to switch back to Pi's tools, which needs the names to be known tools.
  const registrar = registerClaudeCodeTools(pi);

  const effortTool = settingOn(EFFORT_TOOL_ENV, false);
  if (effortTool) {
    pi.registerTool({
      name: EFFORT_TOOL_NAME,
      label: "Change reasoning",
      description:
        "Change how much you think before answering, from your next step on: low for simple steps, " +
        "high or xhigh for hard problems, max only when nothing else works.",
      parameters: Type.Object({
        effort: Type.Union(EFFORT_LEVELS.map((level) => Type.Literal(level))),
      }),
      defaultActive: false,
      async execute(_toolCallId, params) {
        pi.setThinkingLevel(params.effort);
        return { content: [{ type: "text", text: `Effort is now ${pi.getThinkingLevel()} from the next step.` }], details: undefined };
      },
    });
  }

  const state: ModeState = { on: false, removed: [] };
  let loadedFolders = new Set<string>();
  let ultrathinkRestore: string | undefined;

  // Claude Code's prompt and tool definitions, cached by Claude Code model id and folder.
  let prompts = new Map<string, Promise<ClaudeCodePrompt>>();
  const promptKey = (model: Model<Api>, cwd: string) => JSON.stringify([claudeCodeModelId(model.id), cwd]);
  const claudeCodePrompt = (model: Model<Api>, cwd: string): Promise<ClaudeCodePrompt> => {
    const key = promptKey(model, cwd);
    let prompt = prompts.get(key);
    if (!prompt) {
      prompt = captureClaudeCodePrompt({ model: claudeCodeModelId(model.id), cwd }).then((captured) => {
        // Re-register Pi's tool definitions with Claude Code's exact captured descriptions
        // and schemas so direct mode, codemode `on`, and codemode `only` all see them.
        registrar.applyCapturedDefinitions(captured.tools);
        return captured;
      });
      prompts.set(key, prompt);
      // A failed attempt is retried on the next turn, for example after `claude auth login`.
      prompt.catch(() => {
        if (prompts.get(key) === prompt) prompts.delete(key);
      });
    }
    return prompt;
  };

  const wanted = (ctx: ExtensionContext) => modeEnabled && isClaudeModel(ctx.model);
  const sync = (ctx: ExtensionContext) => {
    const active = pi.getActiveTools();
    const model = ctx.model;
    const want = wanted(ctx);
    const deferSetting = settingOn(DEFER_TOOLS_ENV, true);
    const canDefer = active.includes("codemode") || active.includes("tool_search");
    const deferTools = deferSetting && canDefer;

    const effortMessages =
      !!model &&
      (model.provider === PROVIDER_ID
        ? supportsEffortMessages(model.id)
        : (model.compat as { supportsMidConvoEffort?: boolean } | undefined)?.supportsMidConvoEffort === true);

    // Update deferred tools' exposure BEFORE calling setActiveTools so newly direct tools can be activated.
    const nextDeferredMode: DeferredExposureMode = !want ? "hidden" : deferTools ? "deferred" : "direct";
    registrar.setDeferredMode(nextDeferredMode);

    const next = planActiveTools(active, state, want, {
      effortTool: effortTool && effortMessages,
      deferTools,
    });
    if (!sameTools(next, active)) {
      pi.setActiveTools(next);
      // A tool allowlist (`--tools read,bash`) keeps Claude Code's tools out. Then keep
      // Pi's rather than leave Claude with none.
      const refused = next.filter((name) => isKnownClaudeCodeToolName(name) && !pi.getActiveTools().includes(name));
      if (refused.length) {
        state.on = false;
        state.removed = [];
        registrar.setDeferredMode("hidden");
        pi.setActiveTools(active);
      }
    }
    // Start reading Claude Code's prompt & tool definitions now, so the first turn doesn't wait for it.
    if (want && model && (isDirectClaudeModel(model) || active.includes("codemode"))) {
      claudeCodePrompt(model, ctx.cwd).catch(() => undefined);
    }
  };

  pi.on("session_start", (_event, ctx) => {
    disposeSessionState(ctx);
    loadedFolders = new Set();
    prompts = new Map();
    sync(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    disposeSessionState(ctx);
  });
  pi.on("model_select", (_event, ctx) => sync(ctx));

  // Capture Claude Code's prompt & re-register exact tool definitions BEFORE before_agent_start
  // runs so codemode's system prompt section sees Claude Code's definitions on turn 1.
  pi.on("input", async (_event, ctx) => {
    if (!wanted(ctx) || !ctx.model) return { action: "continue" as const };
    if (isDirectClaudeModel(ctx.model)) {
      try {
        await claudeCodePrompt(ctx.model, ctx.cwd);
        return { action: "continue" as const };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(
          `Claude Code mode needs Claude Code installed and logged in (${MODE_ENV}=0 turns the mode off). ${reason}`,
          "error",
        );
        return { action: "handled" as const };
      }
    }
    // On the claude-code provider under codemode, capture best-effort so codemode's
    // script declarations match Claude Code's real definitions too.
    if (pi.getActiveTools().includes("codemode")) {
      await claudeCodePrompt(ctx.model, ctx.cwd).catch(() => undefined);
    }
    return { action: "continue" as const };
  });

  // Claude Code's tool definitions, and its system prompt before Pi's, for direct Claude models.
  pi.on("before_provider_request", async (event, ctx) => {
    const model = ctx.model;
    if (!state.on || !isDirectClaudeModel(model) || model.api !== "anthropic-messages") return undefined;
    const payload = event.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const request = payload as Record<string, unknown>;
    // Agent turns only: compaction and summaries use other prompts and no tools.
    if (request.model !== model.id || !Array.isArray(request.tools) || request.tools.length === 0) return undefined;
    const prompt = await claudeCodePrompt(model, ctx.cwd);
    return applyClaudeCodePrompt(request, prompt, { system: !replacesSystemPrompt(process.env) });
  });

  pi.on("before_agent_start", async (event, ctx) => {
    sync(ctx);
    const options = event.systemPromptOptions;
    // Keep Pi's loaded skills available for the Skill tool.
    getSessionState(ctx).skills = [...options.skills];
    // Pi lists skills only when its own read or bash tool is selected. Keep them,
    // pointing at Read, which can load a skill's file.
    if (state.on && options.skills.length && !options.sections.skills) {
      const readHidden = options.hiddenTools?.includes("Read") || codemodeHidesTools(pi, pi.getActiveTools());
      const skills = skillsSection(options.skills, readHidden);
      if (skills) options.sections.skills = skills;
    }
    if (!state.on || !settingOn(CLAUDE_MD_ENV, true)) return;
    const extra = await launchInstructionFiles({
      cwd: ctx.cwd,
      alreadyLoaded: options.contextFiles.map((file) => file.path),
    });
    if (extra.length) options.contextFiles = orderContextFiles(ctx.cwd, options.contextFiles, extra);
  });

  // Claude Code's tools are only for Claude Code models; stop a stray call elsewhere.
  pi.on("tool_call", (event) => {
    if (!state.on && isKnownClaudeCodeToolName(event.toolName)) {
      return { block: true, reason: "This tool is only available with Claude models." };
    }
    return undefined;
  });

  // Claude Code loads a subfolder's CLAUDE.md once Claude reads, writes or edits a file there.
  pi.on("tool_result", async (event, ctx) => {
    if (!state.on || event.isError || !settingOn(CLAUDE_MD_ENV, true)) return undefined;
    if (!["Read", "Edit", "Write", "NotebookEdit"].includes(event.toolName)) return undefined;
    const filePath = event.input.file_path ?? event.input.notebook_path;
    if (typeof filePath !== "string") return undefined;
    const files = await subfolderInstructionFiles(ctx.cwd, filePath, loadedFolders);
    if (!files.length) return undefined;
    // A user-role reminder, as Claude Code sends it, not text inside the tool result:
    // Claude treats instructions that arrive in tool output as untrusted data.
    pi.sendMessage(
      { customType: SUBFOLDER_INSTRUCTIONS_MESSAGE, content: subfolderInstructionText(files), display: false },
      { deliverAs: "steer" },
    );
    return undefined;
  });

  // `ultrathink` in a prompt raises effort to xhigh for that run, as in Claude Code's terminal.
  pi.on("input", (event, ctx) => {
    if (!wanted(ctx) || !ULTRATHINK.test(event.text)) return { action: "continue" as const };
    const current = pi.getThinkingLevel();
    if (THINKING_ORDER.indexOf(current) < THINKING_ORDER.indexOf("xhigh")) {
      ultrathinkRestore ??= current;
      pi.setThinkingLevel("xhigh");
      if (ctx.hasUI) ctx.ui.notify(`ultrathink: effort ${pi.getThinkingLevel()} for this turn`, "info");
    }
    return { action: "continue" as const };
  });
  pi.on("agent_end", () => {
    if (ultrathinkRestore === undefined) return;
    pi.setThinkingLevel(ultrathinkRestore as never);
    ultrathinkRestore = undefined;
  });
}
