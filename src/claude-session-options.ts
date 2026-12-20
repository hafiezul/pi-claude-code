import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  parseFrontmatter,
  stripFrontmatter,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { workerSettings } from "./claude-cli.ts";
import { claudeConfigDir } from "./claude-md.ts";
import { captureClaudeCodeRequest } from "./claude-prompt.ts";
import { activePrimaryCwd } from "./claude-tools/state.ts";
import { envFlagEnabled } from "./env.ts";
import { PROVIDER_ID, resolveAdvisorModelId, supportsFastMode } from "./model-catalog.ts";
import { claudeCodeEnv } from "./provider.ts";

/** Anthropic beta header enabling fast mode (`speed: "fast"`). Verified against Claude Code 2.1.352. */
export const FAST_MODE_BETA = "fast-mode-2026-02-01";
/** Anthropic beta header enabling the server-side `advisor_20260301` tool. Verified against Claude Code 2.1.352. */
export const ADVISOR_TOOL_BETA = "advisor-tool-2026-03-01";

export const FAST_MODE_ENV = "PI_CLAUDE_CODE_FAST_MODE";
export const ADVISOR_ENV = "PI_CLAUDE_CODE_ADVISOR";
export const OUTPUT_STYLE_ENV = "PI_CLAUDE_CODE_OUTPUT_STYLE";
export const SESSION_OPTIONS_ENTRY_TYPE = "claude-code-options";

export const ADVISOR_ALIASES = ["fable", "opus", "sonnet"] as const;
export type AdvisorAlias = (typeof ADVISOR_ALIASES)[number];

export const BUILTIN_OUTPUT_STYLES = ["default", "Concise", "Explanatory", "Learning", "Proactive"] as const;

export interface ClaudeSessionOptions {
  fastMode: boolean;
  advisorModel?: AdvisorAlias;
  /**
   * The advisor last turned on in this session, kept after `/advisor off`: the tool stays
   * declared once used, so the reference that removes it and the cached prefix hold.
   */
  lastAdvisorModel?: AdvisorAlias;
  outputStyle: string;
}

export interface AdvisorServerTool {
  type: "advisor_20260301";
  name: "advisor";
  model: string;
  defer_loading: true;
}

/** Exact `# Advisor Tool` guidance from Claude Code 2.1.352. */
export const ADVISOR_PROMPT_SECTION = [
  "# Advisor Tool",
  "You have access to an `advisor` tool backed by a stronger reviewer model. It takes NO parameters -- when you call advisor(), your entire conversation history is automatically forwarded. They see the task, every tool call you've made, every result you've seen.",
  "Call advisor BEFORE substantive work -- before writing, before committing to an interpretation, before building on an assumption. If the task requires orientation first (finding files, fetching a source, seeing what's there), do that, then call advisor. Orientation is not substantive work. Writing, editing, and declaring an answer are.",
  "Also call advisor:",
  "- When you believe the task is complete. BEFORE this call, make your deliverable durable: write the file, save the result, commit the change. The advisor call takes time; if the session ends during it, a durable result persists and an unwritten one doesn't.",
  "On tasks longer than a few steps, call advisor at least once before committing to an approach and once before declaring done. On short reactive tasks where the next action is dictated by tool output you just read, you don't need to keep calling -- the advisor adds most of its value on the first call, before the approach crystallizes.",
  `If you've already retrieved data pointing one way and the advisor points another: don't silently switch. Surface the conflict in one more advisor call -- "I found X, you suggest Y, which constraint breaks the tie?" The advisor saw your evidence but may have underweighted it; a reconcile call is cheaper than committing to the wrong branch.`,
].join("\n");

const FALLBACK_STYLE_PROMPTS: Record<string, string> = {
  Concise:
    "# Output Style: Concise\nKeep responses short and direct while doing the work thoroughly. Lead with the result, cut narration, answer simple questions in 1-3 sentences, and never trade correctness for brevity.",
  Explanatory:
    "# Output Style: Explanatory\nProvide clear, educational explanations and brief codebase-specific insights about implementation choices alongside completing the task.",
  Learning:
    "# Output Style: Learning\nCollaborate with the user to help them learn the codebase: share educational insights and invite short human contributions on meaningful design decisions while handling routine work yourself.",
  Proactive:
    "# Output Style: Proactive\nWork proactively and autonomously: execute immediately with reasonable assumptions, minimize routine interruptions, prefer action over planning, and still confirm before destructive or external actions.",
};

function parseAdvisorAlias(value: string | undefined): AdvisorAlias | undefined {
  const lower = value?.trim().toLowerCase();
  if (lower === "fable" || lower === "opus" || lower === "sonnet") return lower;
  return undefined;
}

function defaultOptions(env: Record<string, string | undefined> = process.env): ClaudeSessionOptions {
  const advisorModel = parseAdvisorAlias(env[ADVISOR_ENV]);
  return {
    fastMode: envFlagEnabled(env[FAST_MODE_ENV]),
    advisorModel,
    lastAdvisorModel: advisorModel,
    outputStyle: env[OUTPUT_STYLE_ENV]?.trim() || "default",
  };
}

const DEFAULT_SESSION_KEY = "__default__";
const optionsBySession = new Map<string, ClaudeSessionOptions>();
let activeSessionKey = DEFAULT_SESSION_KEY;

function sessionKey(ctx?: Partial<ExtensionContext> | string): string {
  if (typeof ctx === "string") return ctx || DEFAULT_SESSION_KEY;
  try {
    return ctx?.sessionManager?.getSessionId?.() || DEFAULT_SESSION_KEY;
  } catch {
    return DEFAULT_SESSION_KEY;
  }
}

/** Read current fast-mode, advisor, and output-style options for a session. */
export function getSessionOptions(ctx?: Partial<ExtensionContext> | string): ClaudeSessionOptions {
  const key = ctx === undefined ? activeSessionKey : sessionKey(ctx);
  let opts = optionsBySession.get(key);
  if (!opts) {
    opts = defaultOptions();
    optionsBySession.set(key, opts);
  }
  return opts;
}

/** Update session options (in memory and, when `pi` is given, persisted in the session branch). */
export function updateSessionOptions(
  ctx: Partial<ExtensionContext> | string,
  patch: Partial<ClaudeSessionOptions>,
  pi?: ExtensionAPI,
): ClaudeSessionOptions {
  const key = sessionKey(ctx);
  activeSessionKey = key;
  const current = optionsBySession.get(key) ?? defaultOptions();
  const advisorModel = "advisorModel" in patch ? patch.advisorModel : current.advisorModel;
  const next: ClaudeSessionOptions = {
    fastMode: patch.fastMode ?? current.fastMode,
    advisorModel,
    lastAdvisorModel: advisorModel ?? current.lastAdvisorModel,
    outputStyle: patch.outputStyle ?? current.outputStyle,
  };
  optionsBySession.set(key, next);
  try {
    pi?.appendEntry<ClaudeSessionOptions>(SESSION_OPTIONS_ENTRY_TYPE, next);
  } catch {
    // Ignore outside a persisted session.
  }
  return next;
}

/** Hydrate persisted options from the active session branch (on session_start / session_tree). */
export function hydrateSessionOptions(ctx: Partial<ExtensionContext>): ClaudeSessionOptions {
  const key = sessionKey(ctx);
  activeSessionKey = key;
  const base = defaultOptions();
  try {
    const branch = ctx.sessionManager?.getBranch?.();
    if (Array.isArray(branch)) {
      for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i] as { type?: string; customType?: string; data?: Partial<ClaudeSessionOptions> };
        if (entry?.type === "custom" && entry.customType === SESSION_OPTIONS_ENTRY_TYPE && entry.data) {
          const advisorModel = parseAdvisorAlias(entry.data.advisorModel);
          const hydrated: ClaudeSessionOptions = {
            fastMode: typeof entry.data.fastMode === "boolean" ? entry.data.fastMode : base.fastMode,
            advisorModel,
            lastAdvisorModel: advisorModel ?? parseAdvisorAlias(entry.data.lastAdvisorModel),
            outputStyle: typeof entry.data.outputStyle === "string" && entry.data.outputStyle.trim()
              ? entry.data.outputStyle.trim()
              : base.outputStyle,
          };
          optionsBySession.set(key, hydrated);
          return hydrated;
        }
      }
    }
  } catch {
    // Ignore mock sessionManagers without getBranch.
  }
  optionsBySession.set(key, base);
  return base;
}

export function clearSessionOptions(ctx?: Partial<ExtensionContext> | string): void {
  if (ctx === undefined) {
    optionsBySession.clear();
    advisorNotices.clear();
    activeSessionKey = DEFAULT_SESSION_KEY;
    return;
  }
  const key = sessionKey(ctx);
  optionsBySession.delete(key);
  for (const notice of advisorNotices) if (notice.startsWith(`${key}\n`)) advisorNotices.delete(notice);
}

/**
 * Whether the advisor applies to this model. Only this extension's provider sends it:
 * Claude Code reaches Anthropic's API, which runs the advisor tool. Claude models on
 * other providers go through Pi's own Anthropic client to whatever endpoint the
 * provider uses, and an endpoint that doesn't support the tool rejects the whole
 * request, so the advisor stays off for them. That includes Pi's own Anthropic
 * provider, on purpose: the extension keeps no list of providers to vouch for, and
 * there the tool used to go without the reference that loads it, so it never ran.
 */
export function advisorSupported(model: { provider?: string } | undefined): boolean {
  return model?.provider === PROVIDER_ID;
}

/** Whether fast mode (`speed: "fast"` + Anthropic beta header) applies to this model's API. */
export function fastModeSupported(model: { provider?: string; api?: string } | undefined): boolean {
  return !!model && (model.provider === PROVIDER_ID || model.api === "anthropic-messages");
}

/** Why fast mode cannot run on non-Anthropic-Messages APIs (Bedrock Converse, OpenAI Completions, ...). */
export const FAST_MODE_UNSUPPORTED_NOTE =
  "Fast mode is only supported on the claude-code provider and Anthropic Messages API models.";

/** Why the advisor stays off for a model, for the user. */
export const ADVISOR_UNSUPPORTED_NOTE = `The advisor runs only with ${PROVIDER_ID} models, so it stays off while this model is selected.`;

const advisorNotices = new Set<string>();

/**
 * Whether the user still needs telling, in this session, that the advisor stays off for
 * this model's provider. Records the telling, so `/advisor` and the turn that follows
 * don't both say it.
 */
export function takeAdvisorNotice(ctx: Partial<ExtensionContext>): boolean {
  const notice = `${sessionKey(ctx)}\n${ctx.model?.provider ?? ""}`;
  if (advisorNotices.has(notice)) return false;
  advisorNotices.add(notice);
  return true;
}

/** Build Anthropic's native `advisor_20260301` server tool declaration. */
export function buildAdvisorServerTool(alias: AdvisorAlias): AdvisorServerTool {
  return {
    type: "advisor_20260301",
    name: "advisor",
    model: resolveAdvisorModelId(alias),
    defer_loading: true,
  };
}

/** Append Anthropic beta flags to a mutable headers object without duplicates. */
export function appendAnthropicBetas(
  headers: Record<string, string | string[] | null | undefined>,
  betas: readonly string[],
): void {
  if (!betas.length) return;
  const existingKey = Object.keys(headers).find((k) => k.toLowerCase() === "anthropic-beta") ?? "anthropic-beta";
  const raw = headers[existingKey];
  const current = Array.isArray(raw) ? raw.join(",") : typeof raw === "string" ? raw : "";
  const merged = [
    ...new Set([
      ...current
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean),
      ...betas,
    ]),
  ];
  headers[existingKey] = merged.join(",");
}

// ---------------------------------------------------------------- Output styles

export interface OutputStyleInfo {
  name: string;
  description?: string;
  source: "builtin" | "project" | "user";
  filePath?: string;
}

async function customStylesInDir(dir: string, source: "project" | "user"): Promise<OutputStyleInfo[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const styles: OutputStyleInfo[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
    const filePath = join(dir, entry.name);
    const raw = await readFile(filePath, "utf8").catch(() => undefined);
    if (raw === undefined) continue;
    const { frontmatter } = parseFrontmatter<{ name?: string; description?: string }>(raw);
    const fallbackName = basename(entry.name, ".md");
    styles.push({
      name: typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : fallbackName,
      ...(typeof frontmatter.description === "string" && frontmatter.description.trim()
        ? { description: frontmatter.description.trim() }
        : {}),
      source,
      filePath,
    });
  }
  return styles;
}

/** List built-in Claude Code output styles plus custom `.claude/output-styles/*.md` files. */
export async function listOutputStyles(
  cwd: string,
  configDir: string = claudeConfigDir(),
): Promise<OutputStyleInfo[]> {
  const [projectStyles, userStyles] = await Promise.all([
    customStylesInDir(join(cwd, ".claude", "output-styles"), "project"),
    customStylesInDir(join(configDir, "output-styles"), "user"),
  ]);
  const seen = new Set<string>();
  const all: OutputStyleInfo[] = [];
  const push = (style: OutputStyleInfo) => {
    const key = style.name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    all.push(style);
  };
  for (const name of BUILTIN_OUTPUT_STYLES) push({ name, source: "builtin" });
  for (const style of projectStyles) push(style);
  for (const style of userStyles) push(style);
  return all;
}

const capturedBuiltinStyles = new Map<string, Promise<string | undefined>>();

function extractOutputStyleBlock(payload: unknown, styleName: string): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const messages = (payload as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return undefined;
  const heading = `# Output Style: ${styleName}`;
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || (msg as { role?: unknown }).role !== "system") continue;
    const content = (msg as { content?: unknown }).content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : ""))
              .join("\n")
          : "";
    const start = text.indexOf(heading);
    if (start < 0) continue;
    const slice = text.slice(start);
    const nextSection = slice.search(/\n\n(?:You are powered by|Available agent types|The following skills|Today's date is )/u);
    return (nextSection >= 0 ? slice.slice(0, nextSection) : slice).trim();
  }
  return undefined;
}

async function captureBuiltinStylePrompt(
  styleName: string,
  cwd: string,
  env?: Record<string, string | undefined>,
): Promise<string | undefined> {
  const key = styleName.toLowerCase();
  let pending = capturedBuiltinStyles.get(key);
  if (!pending) {
    pending = captureClaudeCodeRequest({
      cwd,
      env: env ?? claudeCodeEnv(),
      what: `Claude Code's "${styleName}" output style`,
      prompt: "Reply with OK.",
      settings: { ...workerSettings({}, ["Read", "Edit", "Write", "Bash"]), outputStyle: styleName },
      parse: (payload) => {
        const block = extractOutputStyleBlock(payload, styleName);
        if (!block) throw new Error(`No output style block for "${styleName}"`);
        return block;
      },
      timeoutMs: 25_000,
    }).catch(() => undefined);
    capturedBuiltinStyles.set(key, pending);
  }
  return pending;
}

/**
 * Resolve the system-prompt text for an output style name:
 * - `default` -> `undefined`;
 * - custom `.claude/output-styles/*.md` -> file body without frontmatter;
 * - built-in (`Concise`, `Explanatory`, `Learning`, `Proactive`) -> captured
 *   from local Claude Code (cached), with concise fallback if unavailable.
 */
export async function resolveOutputStylePrompt(
  name: string | undefined,
  cwd: string,
  options: { configDir?: string; captureBuiltin?: boolean; env?: Record<string, string | undefined> } = {},
): Promise<string | undefined> {
  const clean = name?.trim();
  if (!clean || clean.toLowerCase() === "default") return undefined;

  const configDir = options.configDir ?? claudeConfigDir();
  const styles = await listOutputStyles(cwd, configDir);
  const custom = styles.find((s) => s.source !== "builtin" && s.name.toLowerCase() === clean.toLowerCase());
  if (custom?.filePath && (await stat(custom.filePath).catch(() => undefined))) {
    const raw = await readFile(custom.filePath, "utf8");
    const body = stripFrontmatter(raw).trim();
    return body ? `# Output Style: ${custom.name}\n${body}` : undefined;
  }

  const builtin = BUILTIN_OUTPUT_STYLES.find((s) => s !== "default" && s.toLowerCase() === clean.toLowerCase());
  if (!builtin) return undefined;

  if (options.captureBuiltin !== false) {
    const captured = await captureBuiltinStylePrompt(builtin, cwd, options.env);
    if (captured) return captured;
  }
  return FALLBACK_STYLE_PROMPTS[builtin];
}

// ---------------------------------------------------------------- Slash commands

export function registerClaudeSessionCommands(
  pi: ExtensionAPI,
  modeOn: (ctx: ExtensionCommandContext) => boolean,
): void {
  pi.registerCommand("fast", {
    description: "Toggle Claude Code fast mode (speed: fast) for this session",
    getArgumentCompletions: (prefix) => {
      const items = ["on", "off"]
        .filter((v) => v.startsWith(prefix.trim().toLowerCase()))
        .map((v) => ({ value: v, label: v }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      if (!modeOn(ctx)) {
        ctx.ui.notify("/fast needs Claude Code mode: select a Claude model.", "warning");
        return;
      }
      const current = getSessionOptions(ctx);
      const arg = args.trim().toLowerCase();
      let nextFast: boolean;
      if (!arg) nextFast = !current.fastMode;
      else if (arg === "on" || arg === "1" || arg === "true") nextFast = true;
      else if (arg === "off" || arg === "0" || arg === "false") nextFast = false;
      else {
        ctx.ui.notify("Usage: /fast [on|off]", "warning");
        return;
      }

      if (nextFast && !fastModeSupported(ctx.model)) {
        ctx.ui.notify(FAST_MODE_UNSUPPORTED_NOTE, "warning");
        return;
      }
      if (nextFast && ctx.model?.provider === PROVIDER_ID && !supportsFastMode(ctx.model.id)) {
        ctx.ui.notify(
          `Model ${ctx.model.id} does not advertise fast mode (available on Opus 5.5, Fable 5.2, Mythos 5.2).`,
          "warning",
        );
        return;
      }
      updateSessionOptions(ctx, { fastMode: nextFast }, pi);
      ctx.ui.notify(`Fast mode ${nextFast ? "enabled (speed: fast)" : "disabled"} for this session.`, "info");
    },
  });

  pi.registerCommand("advisor", {
    description: "Let Claude consult a stronger advisor model mid-turn (/advisor [fable|opus|sonnet|off])",
    getArgumentCompletions: (prefix) => {
      const items = [...ADVISOR_ALIASES, "off"]
        .filter((v) => v.startsWith(prefix.trim().toLowerCase()))
        .map((v) => ({ value: v, label: v }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      if (!modeOn(ctx)) {
        ctx.ui.notify("/advisor needs Claude Code mode: select a Claude model.", "warning");
        return;
      }
      const arg = args.trim().toLowerCase();
      const current = getSessionOptions(ctx);
      if (!arg) {
        const status = current.advisorModel
          ? `${current.advisorModel} (${resolveAdvisorModelId(current.advisorModel)})`
          : "off";
        const note = current.advisorModel && !advisorSupported(ctx.model) ? ` ${ADVISOR_UNSUPPORTED_NOTE}` : "";
        ctx.ui.notify(`Advisor is currently ${status}.${note} Usage: /advisor [fable|opus|sonnet|off]`, "info");
        return;
      }
      if (arg === "off" || arg === "none" || arg === "disable") {
        updateSessionOptions(ctx, { advisorModel: undefined }, pi);
        ctx.ui.notify("Advisor disabled for this session.", "info");
        return;
      }
      const alias = parseAdvisorAlias(arg);
      if (!alias) {
        ctx.ui.notify(`Unknown advisor "${arg}". Choose one of: ${ADVISOR_ALIASES.join(", ")}, off`, "warning");
        return;
      }
      updateSessionOptions(ctx, { advisorModel: alias }, pi);
      const set = `Advisor set to ${alias} (${resolveAdvisorModelId(alias)}) for this session.`;
      if (advisorSupported(ctx.model)) ctx.ui.notify(set, "info");
      else {
        takeAdvisorNotice(ctx);
        ctx.ui.notify(`${set} ${ADVISOR_UNSUPPORTED_NOTE}`, "warning");
      }
    },
  });

  pi.registerCommand("output-style", {
    description: "List Claude Code output styles or switch to one (/output-style [style])",
    getArgumentCompletions: (prefix) => {
      const p = prefix.trim().toLowerCase();
      const items = BUILTIN_OUTPUT_STYLES.filter((s) => s.toLowerCase().startsWith(p)).map((s) => ({
        value: s,
        label: s,
      }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      if (!modeOn(ctx)) {
        ctx.ui.notify("/output-style needs Claude Code mode: select a Claude model.", "warning");
        return;
      }
      const cwd = activePrimaryCwd(ctx);
      const styles = await listOutputStyles(cwd);
      const current = getSessionOptions(ctx);
      const arg = args.trim();
      if (!arg) {
        const lines = styles.map((s) => {
          const mark = s.name.toLowerCase() === current.outputStyle.toLowerCase() ? "*" : " ";
          const suffix = s.description ? ` — ${s.description}` : s.source !== "builtin" ? ` (${s.source})` : "";
          return `${mark} ${s.name}${suffix}`;
        });
        ctx.ui.notify(`Output styles (active: ${current.outputStyle}):\n${lines.join("\n")}`, "info");
        return;
      }
      const match = styles.find((s) => s.name.toLowerCase() === arg.toLowerCase());
      if (!match) {
        ctx.ui.notify(
          `Unknown output style "${arg}". Available: ${styles.map((s) => s.name).join(", ")}`,
          "warning",
        );
        return;
      }
      updateSessionOptions(ctx, { outputStyle: match.name }, pi);
      ctx.ui.notify(`Output style set to "${match.name}" for this session.`, "info");
    },
  });
}
