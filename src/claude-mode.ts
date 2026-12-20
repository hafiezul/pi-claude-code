import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { formatSkillsForPrompt, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { replacesSystemPrompt } from "./claude-cli.ts";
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
  ADVISOR_PROMPT_SECTION,
  ADVISOR_UNSUPPORTED_NOTE,
  advisorSupported,
  takeAdvisorNotice,
  appendAnthropicBetas,
  clearSessionOptions,
  FAST_MODE_BETA,
  getSessionOptions,
  hydrateSessionOptions,
  resolveOutputStylePrompt,
} from "./claude-session-options.ts";
import {
  applyClaudeCodePrompt,
  applyClaudeCodeTranscript,
  captureClaudeCodePrompt,
  claudeCodeModelId,
  type ClaudeCodePrompt,
} from "./claude-prompt.ts";
import {
  CLAUDE_CODE_CORE_PROFILE_EXTRA_TOOLS,
  CLAUDE_CODE_DEFERRED_TOOL_NAMES,
  CLAUDE_CODE_DIRECT_EXTRA_TOOLS,
  CLAUDE_CODE_TOOL_NAMES,
  isKnownClaudeCodeToolName,
  PI_TO_CLAUDE_TOOL,
} from "./claude-tools/names.ts";
import { SUBAGENT_DIRECT_TOOLS_ENV, SUBAGENT_TOOLS_ENV } from "./claude-tools/agents.ts";
import { activePrimaryCwd, disposeSessionState, emitSteerMessage, getSessionState } from "./claude-tools/state.ts";
import { registerClaudeCodeTools, type DeferredExposureMode } from "./claude-tools/tools.ts";
import { claudeCodeToolsMode, settingOn } from "./env.ts";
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
 * Claude models are this extension's own provider and any model with `claude`
 * in its id, whatever the provider or API (Anthropic Messages, Amazon Bedrock,
 * OpenRouter, GitHub Copilot, a company gateway, ...). For direct Claude models
 * (and for codemode script declarations on all Claude models), the extension
 * reads Claude Code's system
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
export const AUTO_MEMORY_ENV = "PI_CLAUDE_CODE_AUTO_MEMORY";
export const GIT_STATUS_ENV = "PI_CLAUDE_CODE_GIT_STATUS";
export const DEFER_TOOLS_ENV = "PI_CLAUDE_CODE_DEFER_TOOLS";
export const EFFORT_TOOL_ENV = "PI_CLAUDE_CODE_EFFORT_TOOL";
export const EFFORT_TOOL_NAME = "change_reasoning";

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
            ...(defer ? [] : CLAUDE_CODE_DEFERRED_TOOL_NAMES),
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

/** Whether Claude Code mode applies to a model: this extension's provider, or any Claude model on any provider/API. */
export function isClaudeModel(model: Pick<Model<Api>, "provider" | "api" | "id"> | undefined): boolean {
  if (!model) return false;
  return model.provider === PROVIDER_ID || /claude/iu.test(model.id);
}

/** A Claude model reached through another Pi provider, so the extension supplies Claude Code's prompt. */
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

    const effortMessages =
      !!model &&
      (model.provider === PROVIDER_ID
        ? supportsEffortMessages(model.id)
        : (model.compat as { supportsMidConvoEffort?: boolean } | undefined)?.supportsMidConvoEffort === true);

    // Update deferred tools' exposure BEFORE calling setActiveTools so newly direct tools can be activated.
    const nextDeferredMode: DeferredExposureMode = !want
      ? "hidden"
      : profile === "core" && !needsDirectForExplicit
        ? "hidden"
        : deferTools
          ? "deferred"
          : "direct";
    registrar.setDeferredMode(nextDeferredMode, want ? (directTools ?? []) : []);

    const next = planActiveTools(active, state, want, {
      effortTool: effortTool && effortMessages,
      deferTools,
      profile,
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
        pi.setActiveTools(active);
      }
    }
    // Start reading Claude Code's prompt & tool definitions now, so the first turn doesn't wait for it.
    // On this extension's provider they let Pi send its full tool list, so tools added later
    // (tool_search, MCP servers) keep the prompt cache (see stream.ts).
    if (want && model) claudeCodePrompt(model, ctx.cwd).catch(() => undefined);
  };

  pi.on("session_start", (_event, ctx) => {
    disposeSessionState(ctx);
    hydrateSessionOptions(ctx);
    loadedFolders = new Set();
    loadedRules = new Set();
    gitStatusSnapshot = undefined;
    prompts = new Map();
    sync(ctx);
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
    // On the claude-code provider, capture best-effort: declarations then carry Claude Code's
    // definitions, and later tool additions keep the prompt cache.
    await claudeCodePrompt(ctx.model, ctx.cwd).catch(() => undefined);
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
    const updated = applyClaudeCodePrompt(request, prompt, { system: !replacesSystemPrompt(process.env) });
    const sessionOpts = getSessionOptions(ctx);
    if (sessionOpts.fastMode) updated.speed = "fast";
    // No advisor here: it runs only with this extension's provider (see advisorSupported).
    return updated;
  });

  // Claude Code's system prompt and tool definitions for Claude models on non-Anthropic-Messages
  // APIs (Amazon Bedrock Converse, OpenRouter OpenAI Completions, Radius Pi Messages, ...).
  pi.on("context_with_system", async (event, ctx) => {
    const model = ctx.model;
    if (!state.on || !isDirectClaudeModel(model) || model.api === "anthropic-messages") return undefined;
    const prompt = await claudeCodePrompt(model, ctx.cwd);
    return {
      messages: applyClaudeCodeTranscript(event.messages, prompt, { system: !replacesSystemPrompt(process.env) }),
    };
  });

  // Add the /fast beta header on direct Anthropic Messages Claude models.
  pi.on("before_provider_headers", (event, ctx) => {
    const model = ctx.model;
    if (!state.on || !isDirectClaudeModel(model) || model.api !== "anthropic-messages") return;
    if (getSessionOptions(ctx).fastMode) appendAnthropicBetas(event.headers, [FAST_MODE_BETA]);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    sync(ctx);
    // Safety net for turns that bypass `input` (slash commands, background task
    // notifications, programmatic sends): wait for the in-flight/disk-cached capture
    // so Turn 1 starts with Claude Code's real definitions and keeps the prompt cache.
    if (state.on && ctx.model) {
      await claudeCodePrompt(ctx.model, ctx.cwd).catch(() => undefined);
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
    const sessionOpts = getSessionOptions(ctx);

    // Output style (/output-style)
    if (sessionOpts.outputStyle && sessionOpts.outputStyle.toLowerCase() !== "default") {
      const stylePrompt = await resolveOutputStylePrompt(sessionOpts.outputStyle, primaryCwd);
      if (stylePrompt) options.sections.claude_output_style = stylePrompt;
    }

    // Advisor guidance. Pi records a section that changes mid-session as a system message at
    // that turn, and with captured tool definitions the advisor tool is added or removed there
    // too (prepareNativeTranscript), so toggling /advisor keeps the cached prefix before it.
    if (sessionOpts.advisorModel && advisorSupported(ctx.model)) {
      options.sections.claude_advisor = ADVISOR_PROMPT_SECTION;
    } else if (sessionOpts.advisorModel && ctx.hasUI && takeAdvisorNotice(ctx)) {
      // Set from PI_CLAUDE_CODE_ADVISOR or an earlier /advisor: say once why it does nothing here.
      ctx.ui.notify(ADVISOR_UNSUPPORTED_NOTE, "warning");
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

  // Claude Code's tools are only for Claude Code models; stop a stray call elsewhere,
  // and optionally run Claude Code's .claude/settings*.json PreToolUse hooks (PI_CLAUDE_CODE_HOOKS=1).
  pi.on("tool_call", async (event, ctx) => {
    if (!state.on && isKnownClaudeCodeToolName(event.toolName)) {
      return { block: true, reason: "This tool is only available with Claude models." };
    }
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
