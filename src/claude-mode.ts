import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { formatSkillsForPrompt, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ancestorFolders, claudeConfigDir, launchInstructionFiles, subfolderInstructionFiles, subfolderInstructionText } from "./claude-md.ts";
import { CLAUDE_CODE_TOOL_NAMES, type ClaudeCodeToolName } from "./claude-tools/names.ts";
import { registerClaudeCodeTools } from "./claude-tools/tools.ts";
import { envFlagEnabled } from "./env.ts";
import { PROVIDER_ID, supportsEffortMessages } from "./model-catalog.ts";

/**
 * Claude Code mode: while a Claude Code model is selected, Pi's core tools are
 * swapped for Claude Code's own (Read, Edit, Write, Bash), Claude Code's extra
 * instruction files are loaded, and `ultrathink` raises effort for one turn.
 * Switching to another model restores Pi's tools.
 *
 * Settings (environment variables):
 * - PI_CLAUDE_CODE_TOOLS=0 turns the whole mode off;
 * - PI_CLAUDE_CODE_CLAUDE_MD=0 skips the extra instruction files;
 * - PI_CLAUDE_CODE_EFFORT_TOOL=1 adds a change_reasoning tool (off by default:
 *   Claude Code has no such tool).
 * The system prompt setting, PI_CLAUDE_CODE_SYSTEM_PROMPT, is read in claude-cli.ts.
 */

export const MODE_ENV = "PI_CLAUDE_CODE_TOOLS";
export const CLAUDE_MD_ENV = "PI_CLAUDE_CODE_CLAUDE_MD";
export const EFFORT_TOOL_ENV = "PI_CLAUDE_CODE_EFFORT_TOOL";
export const EFFORT_TOOL_NAME = "change_reasoning";

/** Pi's tools that Claude Code mode replaces, and their Claude Code counterparts. */
const REPLACEMENTS: Record<string, ClaudeCodeToolName> = { read: "Read", edit: "Edit", write: "Write", bash: "Bash" };
/**
 * Pi's tools hidden without a counterpart. Claude Code's default tool set on macOS,
 * Linux and WSL has no Glob or Grep (it searches with Bash), so Pi's find and grep
 * stay available only on Windows.
 */
function hiddenTools(platform: NodeJS.Platform): string[] {
  return platform === "win32" ? ["ls"] : ["ls", "grep", "find"];
}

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

/**
 * The active tool list for a mode change. Pure, for tests: given the current
 * active tools, returns the next list and updates `state`.
 */
export function planActiveTools(
  active: string[],
  state: ModeState,
  want: boolean,
  options: {
    platform?: NodeJS.Platform;
    effortTool?: boolean;
    /**
     * Keep Pi's tools active next to Claude Code's. For codemode's `only` mode, which
     * hides Pi's tools from Claude but still lets scripts call them.
     */
    keepPiTools?: boolean;
  } = {},
): string[] {
  const hidden = hiddenTools(options.platform ?? process.platform);
  const ours: string[] = [...CLAUDE_CODE_TOOL_NAMES, EFFORT_TOOL_NAME];
  if (want) {
    // Pi's tools that are, or were, replaced: also the ones an earlier keepPiTools run kept.
    const restored = state.on ? state.removed : [];
    const piTools = unique([...restored, ...active.filter((name) => name in REPLACEMENTS || hidden.includes(name))]);
    const replaced = options.keepPiTools ? [] : piTools;
    state.removed = replaced;
    state.on = true;
    const added = piTools.filter((name) => name in REPLACEMENTS).map((name) => REPLACEMENTS[name]!);
    const effort = options.effortTool ? [EFFORT_TOOL_NAME] : [];
    const kept = [...active, ...(options.keepPiTools ? restored : [])].filter(
      (name) => !replaced.includes(name) && (name !== EFFORT_TOOL_NAME || options.effortTool),
    );
    return unique([...kept, ...added, ...effort]);
  }
  // Off. Also undo a persisted selection that still holds Claude Code's tools.
  const restored = [
    ...(state.on ? state.removed : []),
    ...Object.entries(REPLACEMENTS)
      .filter(([, claudeName]) => active.includes(claudeName))
      .map(([piName]) => piName),
  ];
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
  // Where a file sits in Claude Code's order: its folder's index, or -1 for global files.
  // Undefined for a file imported from elsewhere, which stays with the file importing it.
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
  // `extraFiles` lists each import right after the file importing it.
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

/** Pi's skills list, telling Claude to load a skill's file with Read. */
export function skillsSection(skills: Parameters<typeof formatSkillsForPrompt>[0]): string {
  return formatSkillsForPrompt(skills, "read").replace("Use the read tool", "Use the Read tool").trim();
}

function isInsideFolder(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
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
  let exposure: "direct" | "model-only" = "direct";
  registerClaudeCodeTools(pi, exposure);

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

  const wanted = (ctx: ExtensionContext) => modeEnabled && ctx.model?.provider === PROVIDER_ID;
  const sync = (ctx: ExtensionContext) => {
    // Codemode's `only` mode hides active `direct` tools. Claude Code's tools then become
    // `model-only`, so Claude still sees them, and Pi's tools stay active for scripts.
    const codemodeOnly = wanted(ctx) && codemodeHidesTools(pi, pi.getActiveTools());
    const nextExposure = codemodeOnly ? "model-only" : "direct";
    if (nextExposure !== exposure) {
      exposure = nextExposure;
      registerClaudeCodeTools(pi, exposure);
    }
    const active = pi.getActiveTools();
    const allowEffortTool = effortTool && !!ctx.model && supportsEffortMessages(ctx.model.id);
    const next = planActiveTools(active, state, wanted(ctx), { effortTool: allowEffortTool, keepPiTools: codemodeOnly });
    if (!sameTools(next, active)) pi.setActiveTools(next);
  };

  pi.on("session_start", (_event, ctx) => {
    loadedFolders = new Set();
    sync(ctx);
  });
  pi.on("model_select", (_event, ctx) => sync(ctx));

  pi.on("before_agent_start", async (event, ctx) => {
    sync(ctx);
    const options = event.systemPromptOptions;
    // Pi lists skills only when its own read or bash tool is declared. Keep them,
    // pointing at Read, which can load a skill's file.
    if (state.on && options.skills.length && !options.sections.skills) {
      const skills = skillsSection(options.skills);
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
    if (!state.on && (CLAUDE_CODE_TOOL_NAMES as readonly string[]).includes(event.toolName)) {
      return { block: true, reason: "This tool is only available with Claude Code models." };
    }
    return undefined;
  });

  // Claude Code loads a subfolder's CLAUDE.md once Claude reads, writes or edits a file there.
  pi.on("tool_result", async (event, ctx) => {
    if (!state.on || event.isError || !settingOn(CLAUDE_MD_ENV, true)) return undefined;
    if (!["Read", "Edit", "Write"].includes(event.toolName)) return undefined;
    const filePath = event.input.file_path;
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
