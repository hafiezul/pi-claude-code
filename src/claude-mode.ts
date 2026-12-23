import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { formatSkillsForPrompt, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { HOOKS_ENV, runClaudeToolHooks } from "./claude-hooks.ts";
import {
  ancestorFolders,
  autoMemoryPromptSection,
  captureGitStatusSnapshot,
  claudeConfigDir,
  launchInstructionFiles,
  pathScopedRuleFiles,
  projectMemoryDir,
  subfolderInstructionFiles,
  subfolderInstructionText,
} from "./claude-md.ts";
import {
  ADVISOR_ENV,
  ADVISOR_REMOVED,
  clearSessionOptions,
  getSessionOptions,
  hydrateSessionOptions,
  resolveOutputStylePrompt,
} from "./claude-session-options.ts";
import { claudeCodeModelId, claudeCodeTools, type CapturedClaudeCodeTools } from "./claude-prompt.ts";
import {
  CLAUDE_CODE_CORE_PROFILE_EXTRA_TOOLS,
  CLAUDE_CODE_DEFERRED_TOOL_NAMES,
  CLAUDE_CODE_DIRECT_EXTRA_TOOLS,
  CLAUDE_CODE_INTERACTIVE_TOOL_NAMES,
  CLAUDE_CODE_TOOL_NAMES,
  isKnownClaudeCodeToolName,
  PI_TO_CLAUDE_TOOL,
} from "./claude-tools/names.ts";
import { SUBAGENT_DIRECT_TOOLS_ENV, SUBAGENT_TOOLS_ENV } from "./claude-tools/agents.ts";
import { registerBackgroundWait } from "./claude-tools/background.ts";
import { guardPlanMode } from "./claude-tools/plan.ts";
import { isSubagent } from "./claude-tools/subagent-env.ts";
import { offerWorkflowCommands, savedWorkflowList, workflowCommandMessage } from "./claude-tools/workflow.ts";
import { registerStructuredOutput } from "./claude-tools/structured-output.ts";
import { registerSubagentInbox } from "./claude-tools/subagent-inbox.ts";
import { activePrimaryCwd, disposeSessionState, emitSteerMessage, getSessionState } from "./claude-tools/state.ts";
import { registerClaudeCodeTools, type DeferredExposureMode } from "./claude-tools/tools.ts";
import { claudeCodeToolsMode, settingOn } from "./env.ts";
import { PROVIDER_ID, resolvedModelId, supportsEffortMessages } from "./model-catalog.ts";

/**
 * Claude Code mode: while a model from this extension's `claude-code` provider (the
 * user's Claude Code subscription) is selected, Pi's core tools are swapped for
 * Claude Code's full built-in tool set (Read, Edit, Write, Bash, Glob, Grep,
 * Skill, Agent, NotebookEdit, WebFetch, WebSearch, Task*, Monitor, Cron*,
 * ScheduleWakeup, EnterWorktree/ExitWorktree, SendMessage, ListAgents, Workflow,
 * PushNotification, ReportFindings, DesignSync), Claude Code's extra instruction
 * files are loaded, and `ultrathink` raises effort for one turn. Switching to
 * another model restores Pi's tools.
 *
 * Every other provider, Claude models included (Anthropic, Amazon Bedrock,
 * OpenRouter, GitHub Copilot, a company gateway, ...), stays on normal Pi: this
 * extension registers no request, header or system-prompt hooks for them.
 *
 * On `claude-code` models the extension reads Claude Code's tool definitions from
 * the user's `claude` once per model and version (claude-prompt.ts, against a local
 * recorder) and re-registers Pi's tool definitions with them, so direct mode,
 * codemode `on`, and codemode `only` all see Claude Code's exact schemas and
 * descriptions, and the provider can send Pi's full tool list so tools added
 * mid-conversation keep the prompt cache (stream.ts).
 *
 * Settings (environment variables):
 * - PI_CLAUDE_CODE_TOOLS=0 turns the whole mode off;
 * - PI_CLAUDE_CODE_CLAUDE_MD=0 skips the extra instruction files;
 * - PI_CLAUDE_CODE_DEFER_TOOLS=0 activates deferred Claude Code tools directly even when codemode/tool_search is active;
 * - PI_CLAUDE_CODE_LEAN_OUTPUT=0 leaves out the note that keeps tool output small;
 * - PI_CLAUDE_CODE_EFFORT_TOOL=1 adds a change_reasoning tool (off by default).
 * The system prompt setting, PI_CLAUDE_CODE_SYSTEM_PROMPT, is read in claude-cli.ts.
 */

export const MODE_ENV = "PI_CLAUDE_CODE_TOOLS";
export const CLAUDE_MD_ENV = "PI_CLAUDE_CODE_CLAUDE_MD";
export const AUTO_MEMORY_ENV = "PI_CLAUDE_CODE_AUTO_MEMORY";
export const GIT_STATUS_ENV = "PI_CLAUDE_CODE_GIT_STATUS";
export const DEFER_TOOLS_ENV = "PI_CLAUDE_CODE_DEFER_TOOLS";
export const EFFORT_TOOL_ENV = "PI_CLAUDE_CODE_EFFORT_TOOL";
export const LEAN_OUTPUT_ENV = "PI_CLAUDE_CODE_LEAN_OUTPUT";
export const EFFORT_TOOL_NAME = "change_reasoning";

/**
 * Claude 5.6 reads more than the models before it, and at times more than the task needs
 * (https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6#keep-research-focused).
 * Anthropic's own text for that is meant for work other than coding, so this one also says
 * what must still be read.
 */
export const LEAN_OUTPUT_SECTION = `<tool_output_size>
Everything a tool prints stays in the conversation and is processed again with every later request, so print what you need and no more:
- Find the place first (Grep, or grep -n), then print that function or section, not the whole file. Read a whole file only when you need all of it.
- Filter inside the command or script: the failing tests rather than the full log, the fields you want rather than the whole object.
- Aim for less than 5,000 tokens per call. Long output is cut in the middle, and what was cut has to be read again, so don't print many files in one script.
- Don't print again what you have already seen and nothing has changed.
This is about output, not care: still read all the code that a change or a claim depends on, and widen the search when the first look doesn't settle it.
</tool_output_size>`;

const readsBroadly = (modelId: string): boolean => /claude-(?:opus|sonnet)-5[-.]6(?!\d)/u.test(modelId);

/** Pi's tools hidden without a 1:1 counterpart (Claude Code lists directories with Bash/Glob). */
const HIDDEN_PI_TOOLS = ["ls"];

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
  /**
   * Tool profile: `full` (default) exposes all usable Claude Code tools (with
   * infrequent tools deferred when codemode/tool_search is active); `core`
   * exposes only the Core 6 (`Read`, `Edit`, `Write`, `Bash`, `Glob`, `Grep`)
   * plus `Skill`.
   */
  profile?: "full" | "core";
  /**
   * Explicit Claude Code tool allowlist for a subagent spawned with a `tools:`
   * frontmatter list (e.g. `["Glob", "Grep", "Read"]`).
   */
  explicitTools?: string[];
  /**
   * Additional Claude Code tools forced direct for this process (e.g.
   * `ReportFindings` inside a `/code-review` subagent).
   */
  directTools?: string[];
  /** Whether someone can answer Claude: adds plan mode and questions. */
  interactive?: boolean;
  /** Whether Claude Code offers Workflow with this plan and these settings. */
  workflows?: boolean;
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

    if (options.explicitTools?.length) {
      const kept = active.filter((name) => !replaced.includes(name) && !ours.includes(name));
      return unique([...kept, ...options.explicitTools]);
    }

    const added = replaced.filter((name) => name in PI_TO_CLAUDE_TOOL).map((name) => PI_TO_CLAUDE_TOOL[name]!);
    const hasCorePair =
      (replaced.includes("read") || active.includes("Read")) &&
      (replaced.includes("bash") || active.includes("Bash"));
    const includeExtras = options.extraTools ?? hasCorePair;
    const coreOnly = options.profile === "core";
    const canDefer = active.includes("codemode") || active.includes("tool_search");
    const defer = options.deferTools ?? canDefer;

    const extras: string[] = includeExtras
      ? coreOnly
        ? ["Glob", "Grep", ...CLAUDE_CODE_CORE_PROFILE_EXTRA_TOOLS]
        : [
            "Glob",
            "Grep",
            ...CLAUDE_CODE_DIRECT_EXTRA_TOOLS,
            ...(defer
              ? []
              : CLAUDE_CODE_DEFERRED_TOOL_NAMES.filter(
                  (name) =>
                    (name !== "Workflow" || options.workflows) &&
                    (options.interactive || !(CLAUDE_CODE_INTERACTIVE_TOOL_NAMES as readonly string[]).includes(name)),
                )),
          ]
      : [];
    const forcedDirect = (options.directTools ?? []).filter(isKnownClaudeCodeToolName);
    const effort = options.effortTool ? [EFFORT_TOOL_NAME] : [];
    const kept = active.filter((name) => !replaced.includes(name) && (name !== EFFORT_TOOL_NAME || options.effortTool));
    return unique([...kept, ...added, ...extras, ...forcedDirect, ...effort]);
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

/**
 * Whether Claude Code mode applies to a model: only this extension's `claude-code`
 * provider (the Claude Code subscription). Claude models on every other provider
 * stay on normal Pi.
 */
export function isClaudeModel(model: Pick<Model<Api>, "provider" | "api" | "id"> | undefined): boolean {
  return model?.provider === PROVIDER_ID;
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
  const toolsMode = claudeCodeToolsMode(process.env, MODE_ENV);
  const modeEnabled = toolsMode !== "off";
  const profile: "full" | "core" = toolsMode === "core" ? "core" : "full";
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
  let loadedRules = new Set<string>();
  let gitStatusSnapshot: Promise<string | undefined> | undefined;
  let ultrathinkRestore: string | undefined;

  // Claude Code's tool definitions by Claude Code model id: they differ between models.
  let definitions = new Map<string, Promise<CapturedClaudeCodeTools>>();
  let wantedDefinitions: string | undefined;
  /** Returns whether the list of offered tools changed with them. */
  const applyClaudeCodeTools = async (model: Model<Api>, ctx: ExtensionContext): Promise<boolean> => {
    const { cwd } = ctx;
    const id = claudeCodeModelId(resolvedModelId(model));
    wantedDefinitions = id;
    let captured = definitions.get(id);
    if (!captured) {
      captured = claudeCodeTools({ model: id, cwd });
      definitions.set(id, captured);
      // A failed attempt is retried on the next turn, for example after `claude auth login`.
      captured.catch(() => {
        if (definitions.get(id) === captured) definitions.delete(id);
      });
    }
    const tools = await captured;
    // Re-register Pi's tool definitions with Claude Code's exact captured descriptions and
    // schemas so direct mode, codemode `on`, and codemode `only` all see them. Every time,
    // since another model's may be registered now; definitions already in place are skipped.
    // Not when the user has switched models during the capture.
    if (wantedDefinitions !== id) return false;
    registrar.applyCapturedDefinitions(tools);
    const workflows = "Workflow" in tools;
    const state = getSessionState(ctx);
    if (workflows && !state.workflowsOn && !isSubagent()) await offerWorkflowCommands(pi, ctx).catch(() => undefined);
    state.workflowsOn = workflows;
    return registrar.setWorkflows(workflows);
  };

  const wanted = (ctx: ExtensionContext) => modeEnabled && isClaudeModel(ctx.model);
  const sync = (ctx: ExtensionContext) => {
    const active = pi.getActiveTools();
    const model = ctx.model;
    const want = wanted(ctx);
    const explicitTools = process.env[SUBAGENT_TOOLS_ENV]
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const directTools = process.env[SUBAGENT_DIRECT_TOOLS_ENV]
      ?.split(",")
      .map((s) => s.trim())
      .filter(isKnownClaudeCodeToolName);
    const deferSetting = settingOn(DEFER_TOOLS_ENV, true);
    const canDefer = active.includes("codemode") || active.includes("tool_search");
    const needsDirectForExplicit = !!explicitTools?.some((name) =>
      (CLAUDE_CODE_DEFERRED_TOOL_NAMES as readonly string[]).includes(name),
    );
    const deferTools = deferSetting && canDefer && !needsDirectForExplicit;

    // `wanted` already limits the mode to this extension's provider.
    const effortMessages = !!model && supportsEffortMessages(model.id);

    // Update deferred tools' exposure BEFORE calling setActiveTools so newly direct tools can be activated.
    const nextDeferredMode: DeferredExposureMode = !want
      ? "hidden"
      : profile === "core" && !needsDirectForExplicit
        ? "hidden"
        : deferTools
          ? "deferred"
          : "direct";
    registrar.setDeferredMode(nextDeferredMode, want ? (directTools ?? []) : []);
    const interactive = want && profile === "full" && ctx.hasUI === true && !isSubagent();
    registrar.setInteractive(interactive);

    const next = planActiveTools(active, state, want, {
      effortTool: effortTool && effortMessages,
      deferTools,
      profile,
      interactive,
      workflows: registrar.offersWorkflows,
      ...(explicitTools?.length ? { explicitTools } : {}),
      ...(directTools?.length ? { directTools } : {}),
    });
    if (!sameTools(next, active)) {
      pi.setActiveTools(next);
      // A Pi-only tool allowlist (`--tools read,bash`) removes Pi's tools while refusing
      // their Claude Code replacements. Fall back to Pi's tools then rather than leaving
      // Claude with none. In contrast, `--exclude-tools Edit,Write,Agent` (e.g. Explore/Plan
      // subagents) excludes both sides and keeps Claude Code mode active for allowed tools.
      const actual = pi.getActiveTools();
      const replacedCoreRefused = state.removed.some((piTool) => {
        const claudeTool = PI_TO_CLAUDE_TOOL[piTool];
        return !!claudeTool && next.includes(claudeTool) && !actual.includes(claudeTool);
      });
      if (replacedCoreRefused) {
        state.on = false;
        state.removed = [];
        registrar.setDeferredMode("hidden");
        registrar.setInteractive(false);
        pi.setActiveTools(active);
      }
    }
    // Start reading Claude Code's prompt & tool definitions now, so the first turn doesn't wait for it.
    // They let the provider send Pi's full tool list, so tools added later (tool_search,
    // MCP servers) keep the prompt cache (see stream.ts).
    if (want && model) {
      const applied = applyClaudeCodeTools(model, ctx);
      getSessionState(ctx).workflowsKnown = applied.catch(() => undefined);
      applied
        .then((changed) => {
          if (changed && ctx.isIdle()) sync(ctx);
        })
        .catch(() => undefined);
    }
  };

  // Once per process, and not in subagents: they inherit the variable but have no UI.
  let advisorNoticeShown = false;
  const noticeRemovedAdvisor = (ctx: ExtensionContext) => {
    if (advisorNoticeShown || !state.on || !ctx.hasUI || !process.env[ADVISOR_ENV]?.trim()) return;
    advisorNoticeShown = true;
    ctx.ui.notify(`${ADVISOR_ENV} no longer has any effect. ${ADVISOR_REMOVED}`, "warning");
  };

  // A subagent's messages come before it settles or waits for work of its own.
  registerSubagentInbox(pi);
  registerBackgroundWait(pi, () => state.on);
  registerStructuredOutput(pi);
  // Compaction may have taken the loop's instructions out of the conversation.
  pi.on("session_compact", (_event, ctx) => {
    const session = getSessionState(ctx);
    session.autonomousLoopSent = undefined;
    // And what it said about ultracode.
    session.workflowReferenceSent = false;
    session.ultracodeTold = undefined;
  });

  pi.on("session_start", (_event, ctx) => {
    disposeSessionState(ctx);
    hydrateSessionOptions(ctx);
    loadedFolders = new Set();
    loadedRules = new Set();
    gitStatusSnapshot = undefined;
    definitions = new Map();
    sync(ctx);
    noticeRemovedAdvisor(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    // Switching branches via /tree may land before earlier subfolder/rule reminders or task mutations.
    hydrateSessionOptions(ctx);
    loadedFolders = new Set();
    loadedRules = new Set();
    gitStatusSnapshot = undefined;
    getSessionState(ctx).tasksHydrated = false;
  });
  pi.on("session_shutdown", (_event, ctx) => {
    disposeSessionState(ctx);
    clearSessionOptions(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    sync(ctx);
    noticeRemovedAdvisor(ctx);
  });

  // Capture Claude Code's prompt & re-register exact tool definitions BEFORE before_agent_start
  // runs so codemode's system prompt section sees Claude Code's definitions on turn 1.
  pi.on("input", async (event, ctx) => {
    if (!wanted(ctx) || !ctx.model) return { action: "continue" as const };
    // Best-effort: declarations then carry Claude Code's definitions, and later tool
    // additions keep the prompt cache. Without it the provider keeps Claude Code's own list.
    if (await applyClaudeCodeTools(ctx.model, ctx).catch(() => false)) sync(ctx);
    // A workflow's command typed before its command could be registered.
    const typed = getSessionState(ctx).workflowsOn ? /^\/([\w-]+)(?:\s+([\s\S]*))?$/u.exec(event.text.trim()) : undefined;
    const message = typed && (await workflowCommandMessage(typed[1]!, typed[2]?.trim() || undefined, activePrimaryCwd(ctx)).catch(() => undefined));
    if (message) return { action: "transform" as const, text: message };
    return { action: "continue" as const };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    sync(ctx);
    // Safety net for turns that bypass `input` (slash commands, background task
    // notifications, programmatic sends): wait for the in-flight/disk-cached capture
    // so Turn 1 starts with Claude Code's real definitions and keeps the prompt cache.
    if (state.on && ctx.model) {
      if (await applyClaudeCodeTools(ctx.model, ctx).catch(() => false)) sync(ctx);
    }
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
    if (!state.on) return;
    const primaryCwd = activePrimaryCwd(ctx);
    const workflows = getSessionState(ctx).workflowsOn ? await savedWorkflowList(primaryCwd).catch(() => undefined) : undefined;
    if (workflows) options.sections.claude_workflows = workflows;
    if (ctx.model && readsBroadly(resolvedModelId(ctx.model)) && settingOn(LEAN_OUTPUT_ENV, true)) {
      options.sections.claude_output_size = LEAN_OUTPUT_SECTION;
    }
    const sessionOpts = getSessionOptions(ctx);

    // Output style (/output-style)
    if (sessionOpts.outputStyle && sessionOpts.outputStyle.toLowerCase() !== "default") {
      const stylePrompt = await resolveOutputStylePrompt(sessionOpts.outputStyle, primaryCwd);
      if (stylePrompt) options.sections.claude_output_style = stylePrompt;
    }

    // One-time, email-free git status snapshot (cached per session so prompt cache stays warm).
    if (settingOn(GIT_STATUS_ENV, true)) {
      gitStatusSnapshot ??= captureGitStatusSnapshot(primaryCwd);
      const gitStatus = await gitStatusSnapshot;
      if (gitStatus) options.sections.claude_git_status = gitStatus;
    }

    if (!settingOn(CLAUDE_MD_ENV, true)) return;
    // Auto-memory is strictly opt-in (PI_CLAUDE_CODE_AUTO_MEMORY=1): when off, neither
    // MEMORY.md nor # Memory instructions are loaded.
    const autoMemoryOn = settingOn(AUTO_MEMORY_ENV, false);
    const extra = await launchInstructionFiles({
      cwd: primaryCwd,
      alreadyLoaded: options.contextFiles.map((file) => file.path),
      autoMemory: autoMemoryOn,
    });
    if (extra.length) options.contextFiles = orderContextFiles(primaryCwd, options.contextFiles, extra);
    if (autoMemoryOn) {
      options.sections.claude_memory = autoMemoryPromptSection(await projectMemoryDir(primaryCwd));
    }
  });

  // Claude Code's tools are only for claude-code models; stop a stray call elsewhere,
  // and optionally run Claude Code's .claude/settings*.json PreToolUse hooks (PI_CLAUDE_CODE_HOOKS=1).
  pi.on("tool_call", async (event, ctx) => {
    if (!state.on && isKnownClaudeCodeToolName(event.toolName)) {
      return { block: true, reason: `This tool is only available with ${PROVIDER_ID} models.` };
    }
    const planned = state.on ? await guardPlanMode(event.toolName, event.input as Record<string, unknown>, ctx) : undefined;
    if (planned) return planned;
    if (state.on && settingOn(HOOKS_ENV, false)) {
      const hookResult = await runClaudeToolHooks({
        event: "PreToolUse",
        toolName: event.toolName,
        toolInput: event.input as Record<string, unknown>,
        toolUseId: event.toolCallId,
        sessionId: ctx.sessionManager?.getSessionId?.() ?? "",
        cwd: activePrimaryCwd(ctx),
        model: ctx.model?.id,
        signal: ctx.signal,
      });
      if (hookResult.updatedInput) Object.assign(event.input as Record<string, unknown>, hookResult.updatedInput);
      if (hookResult.additionalContext.length) {
        emitSteerMessage("claude-code-hook", `<system-reminder>\n${hookResult.additionalContext.join("\n\n")}\n</system-reminder>`);
      }
      if (hookResult.blocked) {
        return { block: true, reason: hookResult.reason ?? "Blocked by PreToolUse hook" };
      }
    }
    return undefined;
  });

  // Claude Code loads a subfolder's CLAUDE.md and matching path-scoped rules once
  // Claude reads, writes or edits a file there, and runs optional PostToolUse hooks.
  pi.on("tool_result", async (event, ctx) => {
    if (!state.on) return undefined;
    const primaryCwd = activePrimaryCwd(ctx);

    if (settingOn(HOOKS_ENV, false)) {
      const textResponse = event.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      const hookResult = await runClaudeToolHooks({
        event: "PostToolUse",
        toolName: event.toolName,
        toolInput: event.input,
        toolUseId: event.toolCallId,
        toolResponse: textResponse,
        sessionId: ctx.sessionManager?.getSessionId?.() ?? "",
        cwd: primaryCwd,
        model: ctx.model?.id,
        signal: ctx.signal,
      });
      const notes = [
        ...(hookResult.blocked && hookResult.reason ? [`PostToolUse hook feedback: ${hookResult.reason}`] : []),
        ...hookResult.additionalContext,
      ];
      if (notes.length) {
        emitSteerMessage("claude-code-hook", `<system-reminder>\n${notes.join("\n\n")}\n</system-reminder>`);
      }
    }

    if (event.isError || !settingOn(CLAUDE_MD_ENV, true)) return undefined;
    if (!["Read", "Edit", "Write", "NotebookEdit"].includes(event.toolName)) return undefined;
    const filePath = event.input.file_path ?? event.input.notebook_path;
    if (typeof filePath !== "string") return undefined;
    const [subfolderFiles, ruleFiles] = await Promise.all([
      subfolderInstructionFiles(primaryCwd, filePath, loadedFolders),
      pathScopedRuleFiles(primaryCwd, filePath, loadedRules),
    ]);
    const files = [...subfolderFiles, ...ruleFiles];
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
