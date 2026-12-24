import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { formatSkillsForPrompt, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ancestorFolders, claudeConfigDir } from "./claude-md.ts";
import type { CapturedClaudeCodeTools } from "./claude-prompt.ts";
import {
  CLAUDE_CODE_CORE_PROFILE_EXTRA_TOOLS,
  CLAUDE_CODE_DEFERRED_TOOL_NAMES,
  LEAN_DEFERRED_SECTION,
  CLAUDE_CODE_DIRECT_EXTRA_TOOLS,
  CLAUDE_CODE_INTERACTIVE_TOOL_NAMES,
  CLAUDE_CODE_TOOL_NAMES,
  isKnownClaudeCodeToolName,
  PI_TO_CLAUDE_TOOL,
} from "./claude-tools/names.ts";
import { restoreSessionPlace } from "./claude-tools/session-place.ts";
import { isSubagent } from "./claude-tools/subagent-env.ts";
import { activePrimaryCwd, bindSessionRuntime, disposeSessionState, getSessionState, getSubagentConfig } from "./claude-tools/state.ts";
import { registerClaudeCodeTools, type DeferredExposureMode } from "./claude-tools/tools.ts";
import { claudeCodeToolsMode, settingOn } from "./env.ts";
import { PROVIDER_ID, resolvedModelId, supportsNativeToolChanges } from "./model-catalog.ts";
import { loadModule } from "./load-module.ts";

const SUBAGENT_TOOLS_ENV = "PI_CLAUDE_CODE_SUBAGENT_TOOLS";
const SUBAGENT_DIRECT_TOOLS_ENV = "PI_CLAUDE_CODE_DIRECT_TOOLS";
const ADVISOR_ENV = "PI_CLAUDE_CODE_ADVISOR";
const ADVISOR_REMOVED =
  "The advisor was removed: Claude Code has deprecated it and turns it off on January 5, 2027. Choose a stronger model with /model instead.";

/**
 * Claude Code mode: while a model from this extension's `claude-code` provider (the
 * user's Claude Code subscription) is selected, Pi's core tools are swapped for
 * Claude Code's full built-in tool set (Read, Edit, Write, Bash, Glob, Grep,
 * Skill, Agent, NotebookEdit, WebFetch, WebSearch, Task*, Monitor, Cron*,
 * ScheduleWakeup, EnterWorktree/ExitWorktree, SendMessage, ListAgents, Workflow,
 * PushNotification, ReportFindings), Claude Code's extra instruction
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
 * - PI_CLAUDE_CODE_TOOLS=full sends Glob, Grep, Skill and Claude Code's own prompt too; =0 turns the whole mode off;
 * - PI_CLAUDE_CODE_CLAUDE_MD=0 skips the extra instruction files;
 * - PI_CLAUDE_CODE_DEFER_TOOLS=0 activates deferred Claude Code tools directly even when codemode/tool_search is active;
 * - PI_CLAUDE_CODE_LEAN_OUTPUT=0 leaves out the note that keeps tool output small;
 * The system prompt setting, PI_CLAUDE_CODE_SYSTEM_PROMPT, is read in claude-cli.ts.
 */

export const MODE_ENV = "PI_CLAUDE_CODE_TOOLS";
export const CLAUDE_MD_ENV = "PI_CLAUDE_CODE_CLAUDE_MD";
export const GIT_STATUS_ENV = "PI_CLAUDE_CODE_GIT_STATUS";
export const DEFER_TOOLS_ENV = "PI_CLAUDE_CODE_DEFER_TOOLS";
export const LEAN_OUTPUT_ENV = "PI_CLAUDE_CODE_LEAN_OUTPUT";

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

/** The same without `Grep`, which the lean profile doesn't declare. */
export const LEAN_PROFILE_OUTPUT_SECTION = LEAN_OUTPUT_SECTION.replace("(Grep, or grep -n)", "(rg -n, or grep -n)");

const readsBroadly = (modelId: string): boolean => /claude-(?:opus|sonnet)-5[-.]6(?!\d)/u.test(modelId);

/** Pi's tools hidden without a 1:1 counterpart (Claude Code lists directories with Bash/Glob). */
const HIDDEN_PI_TOOLS = ["ls"];

export interface ModeState {
  on: boolean;
  /** Pi tools the mode took out, restored when it ends. */
  removed: string[];
  /** Whether Claude Code mode auto-activated Pi's built-in `tool_search` to defer infrequent tools. */
  autoToolSearch?: boolean;
}

function unique(names: string[]): string[] {
  return [...new Set(names)];
}

function sameTools(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((name) => right.includes(name));
}

export interface PlanActiveToolsOptions {
  platform?: NodeJS.Platform;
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
   * Tool profile: `lean` exposes `Read`, `Edit`, `Write` and `Bash` and defers
   * all others when codemode/tool_search is active; `full` (default here)
   * exposes all usable Claude Code tools (with
   * infrequent tools deferred when codemode/tool_search is active); `core`
   * exposes only the Core 6 (`Read`, `Edit`, `Write`, `Bash`, `Glob`, `Grep`)
   * plus `Skill`.
   */
  profile?: "lean" | "full" | "core";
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
  /** Whether Pi's built-in `tool_search` is registered and can be auto-activated to defer infrequent tools. */
  canAutoToolSearch?: boolean;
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
  const ours: string[] = [...CLAUDE_CODE_TOOL_NAMES];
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
    const autoActivateToolSearch =
      !coreOnly &&
      includeExtras &&
      options.deferTools !== false &&
      !!options.canAutoToolSearch &&
      !active.includes("codemode") &&
      !active.includes("tool_search");
    if (autoActivateToolSearch) state.autoToolSearch = true;
    const canDefer = active.includes("codemode") || active.includes("tool_search") || autoActivateToolSearch;
    const defer = options.deferTools ?? canDefer;

    const extras: string[] = includeExtras
      ? coreOnly
        ? ["Glob", "Grep", ...CLAUDE_CODE_CORE_PROFILE_EXTRA_TOOLS]
        : [
            ...(options.profile === "lean" && defer ? [] : ["Glob", "Grep", ...CLAUDE_CODE_DIRECT_EXTRA_TOOLS]),
            ...(autoActivateToolSearch ? ["tool_search"] : []),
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
    const kept = active.filter((name) => !replaced.includes(name));
    return unique([...kept, ...added, ...extras, ...forcedDirect]);
  }
  // Off. When turning off an active mode, restore the exact Pi tools it took out;
  // otherwise undo a persisted selection that still holds Claude Code's tools.
  const restored = state.on
    ? state.removed
    : Object.entries(PI_TO_CLAUDE_TOOL)
        .filter(([, claudeName]) => active.includes(claudeName))
        .map(([piName]) => piName);
  const dropToolSearch = state.autoToolSearch === true;
  state.on = false;
  state.removed = [];
  state.autoToolSearch = false;
  return unique([...active.filter((name) => !ours.includes(name) && !(dropToolSearch && name === "tool_search")), ...restored]);
}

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

export function registerClaudeCodeMode(pi: ExtensionAPI, modeOptions: { subagent?: boolean } = {}): void {
  const toolsMode = claudeCodeToolsMode(process.env, MODE_ENV);
  const modeEnabled = toolsMode !== "off";
  const profile = toolsMode === "off" ? "full" : toolsMode;
  const lean = profile === "lean";
  // Registered even with the mode off: a session that used them must still be able
  // to switch back to Pi's tools, which needs the names to be known tools.
  const registrar = registerClaudeCodeTools(pi, { bindGlobal: !modeOptions.subagent, lean });

  const state: ModeState = { on: false, removed: [] };
  let loadedFolders = new Set<string>();
  let loadedRules = new Set<string>();
  let gitStatusSnapshot: Promise<string | undefined> | undefined;
  let launchInstructionsCache: { key: string; promise: Promise<Array<{ path: string; content: string }>> } | undefined;
  let optionsHydrated = false;
  let ultrathinkRestore: string | undefined;

  // Claude Code's tool definitions by Claude Code model id: they differ between models.
  let definitions = new Map<string, Promise<CapturedClaudeCodeTools>>();
  let wantedDefinitions: string | undefined;
  /** Returns whether the list of offered tools changed with them. */
  const applyClaudeCodeTools = async (model: Model<Api>, ctx: ExtensionContext): Promise<boolean> => {
    const { cwd } = ctx;
    const { claudeCodeModelId, claudeCodeTools } = await loadModule(() => import("./claude-prompt.ts"));
    const id = claudeCodeModelId(resolvedModelId(model));
    wantedDefinitions = id;
    let captured = definitions.get(id);
    if (!captured) {
      captured = claudeCodeTools({ model: id, cwd, lean });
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
    const subagent = getSubagentConfig(ctx);
    const forkSnapshot = subagent?.fork ? subagent.forkSnapshot : undefined;
    const workflows = forkSnapshot?.workflowsOn ?? ("Workflow" in tools);
    const session = getSessionState(ctx);
    if (workflows && !session.workflowsOn && !isSubagent(ctx)) {
      const { offerWorkflowCommands } = await loadModule(() => import("./claude-tools/workflow.ts"));
      await offerWorkflowCommands(pi, ctx).catch(() => undefined);
    }
    session.workflowsOn = workflows;
    return registrar.setWorkflows(workflows);
  };

  const wanted = (ctx: ExtensionContext) => modeEnabled && isClaudeModel(ctx.model);
  const sync = (ctx: ExtensionContext) => {
    bindSessionRuntime(ctx, pi);
    const active = pi.getActiveTools();
    const model = ctx.model;
    const want = wanted(ctx);
    const subagent = getSubagentConfig(ctx);
    const forkSnapshot = subagent?.fork ? subagent.forkSnapshot : undefined;
    const explicitTools =
      subagent?.explicitTools ??
      process.env[SUBAGENT_TOOLS_ENV]
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const directTools =
      subagent?.directTools ??
      process.env[SUBAGENT_DIRECT_TOOLS_ENV]
        ?.split(",")
        .map((s) => s.trim())
        .filter(isKnownClaudeCodeToolName);
    const deferSetting = settingOn(DEFER_TOOLS_ENV, true);
    const hasToolSearchRegistered =
      typeof pi.getAllTools === "function" && pi.getAllTools().some((tool) => tool.name === "tool_search");
    const canAutoToolSearch =
      want &&
      profile !== "core" &&
      deferSetting &&
      hasToolSearchRegistered &&
      !active.includes("codemode") &&
      !active.includes("tool_search") &&
      !explicitTools?.length &&
      !!model &&
      supportsNativeToolChanges(resolvedModelId(model));
    const canDefer = active.includes("codemode") || active.includes("tool_search") || canAutoToolSearch;
    const needsDirectForExplicit = !!explicitTools?.some((name) =>
      (CLAUDE_CODE_DEFERRED_TOOL_NAMES as readonly string[]).includes(name),
    );
    const deferTools = deferSetting && canDefer && !needsDirectForExplicit;

    // Update deferred tools' exposure BEFORE calling setActiveTools so newly direct tools can be activated.
    const nextDeferredMode: DeferredExposureMode = !want
      ? "hidden"
      : profile === "core" && !needsDirectForExplicit
        ? "hidden"
        : deferTools
          ? "deferred"
          : "direct";
    registrar.setDeferredMode(nextDeferredMode, want ? (directTools ?? []) : []);
    // Forks keep the parent's interactive tool declaration parity so Turn 1 hits the
    // parent's prompt cache; execution is blocked in `tool_call` below.
    const interactive = forkSnapshot
      ? want && forkSnapshot.interactive
      : want && profile !== "core" && ctx.hasUI === true && !isSubagent(ctx);
    registrar.setInteractive(interactive);
    if (forkSnapshot?.workflowsOn !== undefined) {
      registrar.setWorkflows(want && forkSnapshot.workflowsOn);
    }

    const next = planActiveTools(active, state, want, {
      deferTools,
      profile,
      interactive,
      workflows: registrar.offersWorkflows,
      canAutoToolSearch,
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

  // Subagent-only hooks are wired only when their env vars are present; background wait
  // loads lazily only when a Claude Code turn is settling with active background work.
  if (process.env.PI_CLAUDE_CODE_SUBAGENT_INBOX) {
    void loadModule(() => import("./claude-tools/subagent-inbox.ts")).then(({ registerSubagentInbox }) => registerSubagentInbox(pi));
  }
  if (process.env.PI_CLAUDE_CODE_STRUCTURED_OUTPUT_SCHEMA) {
    void loadModule(() => import("./claude-tools/structured-output.ts")).then(({ registerStructuredOutput }) => registerStructuredOutput(pi));
  }
  let backgroundWaitReady: Promise<void> | undefined;
  const ensureBackgroundWait = () => {
    backgroundWaitReady ??= loadModule(() => import("./claude-tools/background.ts")).then(({ registerBackgroundWait }) =>
      registerBackgroundWait(pi, () => state.on),
    );
    return backgroundWaitReady;
  };
  const hydrateOptionsLazy = async (ctx: ExtensionContext) => {
    const { hydrateSessionOptions } = await loadModule(() => import("./claude-session-options.ts"));
    hydrateSessionOptions(ctx);
  };
  // Compaction may have taken the loop's instructions out of the conversation.
  pi.on("session_compact", (_event, ctx) => {
    const session = getSessionState(ctx);
    session.autonomousLoopSent = undefined;
    // And what it said about ultracode.
    session.workflowReferenceSent = false;
    session.ultracodeTold = undefined;
  });

  pi.on("session_start", (_event, ctx) => {
    disposeSessionState(ctx, { preserveSubagentConfig: true });
    bindSessionRuntime(ctx, pi);
    restoreSessionPlace(ctx);
    optionsHydrated = false;
    loadedFolders = new Set();
    loadedRules = new Set();
    gitStatusSnapshot = undefined;
    launchInstructionsCache = undefined;
    definitions = new Map();
    if (wanted(ctx)) {
      optionsHydrated = true;
      void hydrateOptionsLazy(ctx);
      ensureBackgroundWait();
    }
    sync(ctx);
    noticeRemovedAdvisor(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    restoreSessionPlace(ctx);
    // Switching branches via /tree may land before earlier subfolder/rule reminders.
    optionsHydrated = false;
    loadedFolders = new Set();
    loadedRules = new Set();
    gitStatusSnapshot = undefined;
    launchInstructionsCache = undefined;
    if (wanted(ctx)) {
      optionsHydrated = true;
      void hydrateOptionsLazy(ctx);
    }
  });
  pi.on("session_shutdown", (_event, ctx) => {
    disposeSessionState(ctx);
    if (optionsHydrated) {
      void loadModule(() => import("./claude-session-options.ts")).then(({ clearSessionOptions }) => clearSessionOptions(ctx));
    }
  });
  pi.on("model_select", (_event, ctx) => {
    if (wanted(ctx)) {
      if (!optionsHydrated) {
        optionsHydrated = true;
        void hydrateOptionsLazy(ctx);
      }
      ensureBackgroundWait();
    }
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
    if (typed) {
      const { workflowCommandMessage } = await loadModule(() => import("./claude-tools/workflow.ts"));
      const message = await workflowCommandMessage(typed[1]!, typed[2]?.trim() || undefined, activePrimaryCwd(ctx)).catch(() => undefined);
      if (message) return { action: "transform" as const, text: message };
    }
    return { action: "continue" as const };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    bindSessionRuntime(ctx, pi);
    if (wanted(ctx)) {
      await ensureBackgroundWait();
      if (!optionsHydrated) {
        optionsHydrated = true;
        await hydrateOptionsLazy(ctx);
      }
    }
    sync(ctx);
    const options = event.systemPromptOptions;
    if (!state.on) return;
    const session = getSessionState(ctx);
    // Keep Pi's loaded skills available for the Skill tool.
    session.skills = [...options.skills];
    // Codemode lists the namespace itself.
    const activeTools = pi.getActiveTools();
    if (lean && activeTools.includes("tool_search") && !activeTools.includes("codemode")) {
      options.sections.claude_deferred_tools = LEAN_DEFERRED_SECTION;
    }
    const subagent = getSubagentConfig(ctx);
    const forkSnapshot = subagent?.fork ? subagent.forkSnapshot : undefined;
    const primaryCwd = activePrimaryCwd(ctx);

    if (forkSnapshot) {
      const toolsChanged = ctx.model ? await applyClaudeCodeTools(ctx.model, ctx).catch(() => false) : false;
      if (toolsChanged) sync(ctx);
      if (forkSnapshot.skillsSection !== undefined) {
        options.sections.skills = forkSnapshot.skillsSection;
      } else if (options.skills.length && !options.sections.skills) {
        const readHidden = options.hiddenTools?.includes("Read") || codemodeHidesTools(pi, pi.getActiveTools());
        const skills = skillsSection(options.skills, readHidden);
        if (skills) options.sections.skills = skills;
      }
      if (forkSnapshot.workflows !== undefined) options.sections.claude_workflows = forkSnapshot.workflows;
      if (forkSnapshot.outputSize !== undefined) options.sections.claude_output_size = forkSnapshot.outputSize;
      if (forkSnapshot.outputStyle !== undefined) options.sections.claude_output_style = forkSnapshot.outputStyle;
      if (forkSnapshot.gitStatus !== undefined) options.sections.claude_git_status = forkSnapshot.gitStatus;
      if (forkSnapshot.contextFiles.length) options.contextFiles = [...forkSnapshot.contextFiles];
      // Preserve any additional frozen custom sections from parent's lastRequest when cwd matches.
      if (forkSnapshot.cwd === primaryCwd && forkSnapshot.systemSections) {
        for (const [key, value] of Object.entries(forkSnapshot.systemSections)) {
          if (key.startsWith("claude_") && options.sections[key] === undefined) {
            options.sections[key] = value;
          }
        }
      }
      return;
    }

    // Pi lists skills only when its own read or bash tool is selected. Keep them,
    // pointing at Read, which can load a skill's file.
    if (options.skills.length && !options.sections.skills) {
      const readHidden = options.hiddenTools?.includes("Read") || codemodeHidesTools(pi, pi.getActiveTools());
      const skills = skillsSection(options.skills, readHidden);
      if (skills) options.sections.skills = skills;
    }
    const { getSessionOptions, resolveOutputStylePrompt } = await loadModule(() => import("./claude-session-options.ts"));
    const sessionOpts = getSessionOptions(ctx);
    if (subagent?.omitProjectContext) options.contextFiles = [];
    const wantGitStatus = !subagent?.omitProjectContext && settingOn(GIT_STATUS_ENV, true);
    const wantClaudeMd = !subagent?.omitProjectContext && settingOn(CLAUDE_MD_ENV, true);
    const alreadyLoaded = options.contextFiles.map((file) => file.path);
    const launchKey = wantClaudeMd ? `${primaryCwd}\0${alreadyLoaded.join("\0")}` : "";

    // Kick off independent async work in parallel instead of a serial Turn-1 waterfall.
    const hasSharedGitStatus = subagent?.gitStatusSnapshot !== undefined;
    const mdMod = (wantGitStatus && !hasSharedGitStatus) || wantClaudeMd ? await loadModule(() => import("./claude-md.ts")) : undefined;
    const toolsTask = ctx.model ? applyClaudeCodeTools(ctx.model, ctx).catch(() => false) : Promise.resolve(false);
    const styleTask =
      sessionOpts.outputStyle && sessionOpts.outputStyle.toLowerCase() !== "default"
        ? resolveOutputStylePrompt(sessionOpts.outputStyle, primaryCwd)
        : Promise.resolve(undefined);
    if (wantGitStatus) {
      if (hasSharedGitStatus) {
        gitStatusSnapshot ??= Promise.resolve(subagent.gitStatusSnapshot);
      } else if (mdMod) {
        gitStatusSnapshot ??= mdMod.captureGitStatusSnapshot(primaryCwd);
      }
    }
    const gitTask = wantGitStatus && gitStatusSnapshot ? gitStatusSnapshot : Promise.resolve(undefined);
    let extraTask: Promise<Array<{ path: string; content: string }>>;
    if (!wantClaudeMd || !mdMod) {
      extraTask = Promise.resolve([]);
    } else if (launchInstructionsCache?.key === launchKey) {
      extraTask = launchInstructionsCache.promise;
    } else {
      extraTask = mdMod.launchInstructionFiles({ cwd: primaryCwd, alreadyLoaded });
      launchInstructionsCache = { key: launchKey, promise: extraTask };
    }

    const [toolsChanged, stylePrompt, gitStatus, extra] = await Promise.all([toolsTask, styleTask, gitTask, extraTask]);
    if (toolsChanged) sync(ctx);

    let workflows: string | undefined;
    if (session.workflowsOn) {
      const { savedWorkflowList } = await loadModule(() => import("./claude-tools/workflow.ts"));
      workflows = await savedWorkflowList(primaryCwd).catch(() => undefined);
    }
    if (workflows) options.sections.claude_workflows = workflows;
    const outputSize =
      ctx.model && readsBroadly(resolvedModelId(ctx.model)) && settingOn(LEAN_OUTPUT_ENV, true)
        ? lean
          ? LEAN_PROFILE_OUTPUT_SECTION
          : LEAN_OUTPUT_SECTION
        : undefined;
    if (outputSize) options.sections.claude_output_size = outputSize;
    if (stylePrompt) options.sections.claude_output_style = stylePrompt;
    if (gitStatus) options.sections.claude_git_status = gitStatus;
    if (extra.length) options.contextFiles = orderContextFiles(primaryCwd, options.contextFiles, extra);

    if (!isSubagent(ctx)) {
      session.frozenPromptSnapshot = {
        cwd: primaryCwd,
        ...(gitStatus !== undefined ? { gitStatus } : {}),
        contextFiles: [...options.contextFiles],
        ...(workflows !== undefined ? { workflows } : {}),
        ...(stylePrompt !== undefined ? { outputStyle: stylePrompt } : {}),
        ...(outputSize !== undefined ? { outputSize } : {}),
        ...(options.sections.skills !== undefined ? { skillsSection: options.sections.skills } : {}),
        interactive: profile !== "core" && ctx.hasUI === true,
        ...(session.workflowsOn !== undefined ? { workflowsOn: session.workflowsOn } : {}),
        declaredTools: [...pi.getActiveTools()],
      };
    }
  });

  // Claude Code's tools are only for claude-code models; stop a stray call elsewhere.
  // Also block interactive tools in subagents (forks keep them declared for cache-prefix parity).
  pi.on("tool_call", async (event, ctx) => {
    if (getSubagentConfig(ctx)?.refusedTools?.includes(event.toolName)) {
      return { block: true, reason: `<tool_use_error>${event.toolName} is not available to this agent.</tool_use_error>` };
    }
    if (!state.on && isKnownClaudeCodeToolName(event.toolName)) {
      return { block: true, reason: `This tool is only available with ${PROVIDER_ID} models.` };
    }
    if (
      state.on &&
      isSubagent(ctx) &&
      (CLAUDE_CODE_INTERACTIVE_TOOL_NAMES as readonly string[]).includes(event.toolName)
    ) {
      return { block: true, reason: `<tool_use_error>${event.toolName} is not available in subagents.</tool_use_error>` };
    }
    if (state.on && getSessionState(ctx).planMode?.active) {
      const { guardPlanMode } = await loadModule(() => import("./claude-tools/plan.ts"));
      const planned = await guardPlanMode(event.toolName, event.input as Record<string, unknown>, ctx);
      if (planned) return planned;
    }
    return undefined;
  });

  // Claude Code loads a subfolder's CLAUDE.md and matching path-scoped rules once
  // Claude reads, writes or edits a file there.
  pi.on("tool_result", async (event, ctx) => {
    if (!state.on) return undefined;
    const primaryCwd = activePrimaryCwd(ctx);

    if (event.isError || !settingOn(CLAUDE_MD_ENV, true)) return undefined;
    if (!["Read", "Edit", "Write", "NotebookEdit"].includes(event.toolName)) return undefined;
    const filePath = event.input.file_path ?? event.input.notebook_path;
    if (typeof filePath !== "string") return undefined;
    const { pathScopedRuleFiles, subfolderInstructionFiles, subfolderInstructionText } = await loadModule(() => import("./claude-md.ts"));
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
