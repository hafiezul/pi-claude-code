import { mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  parseFrontmatter,
  stripFrontmatter,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { workerSettings } from "./claude-cli.ts";
import { ALLOW_USAGE_CREDITS_ENV, usageCreditsAllowed } from "./billing.ts";
import { usesApiKeyLogin } from "./cache-retention.ts";
import { claudeConfigDir } from "./claude-md.ts";
import { captureClaudeCodeRequest } from "./claude-prompt.ts";
import { activePrimaryCwd } from "./claude-tools/state.ts";
import { claudeCodeEnv, envFlagEnabled } from "./env.ts";
import { PROVIDER_ID, resolvedModelId, supportsFastMode } from "./model-catalog.ts";

/** Anthropic beta header enabling fast mode (`speed: "fast"`). Verified against Claude Code 2.1.352. */
export const FAST_MODE_BETA = "fast-mode-2026-02-01";

export const FAST_MODE_ENV = "PI_CLAUDE_CODE_FAST_MODE";
export const OUTPUT_STYLE_ENV = "PI_CLAUDE_CODE_OUTPUT_STYLE";
export const SESSION_OPTIONS_ENTRY_TYPE = "claude-code-options";

/** Turned the advisor on before it was removed. Setting it now only shows {@link ADVISOR_REMOVED}. */
export const ADVISOR_ENV = "PI_CLAUDE_CODE_ADVISOR";
/** Shown for `/advisor`, and once when `PI_CLAUDE_CODE_ADVISOR` is still set. */
export const ADVISOR_REMOVED =
  "The advisor was removed: Claude Code has deprecated it and turns it off on January 5, 2027. Choose a stronger model with /model instead.";

/** Claude Code's own styles, in the order and with the words `/output-style` lists them (2.1.355). */
const BUILTIN_STYLE_DESCRIPTIONS = {
  default: undefined,
  Proactive: "Claude executes immediately, minimizes interruptions, and prefers action over planning",
  Concise: "Claude responds tersely, leading with results and skipping preamble and narration",
  Explanatory: "Claude explains its implementation choices and codebase patterns",
  Learning: "Claude pauses and asks you to write small pieces of code for hands-on practice",
} as const;

export const BUILTIN_OUTPUT_STYLES = Object.keys(BUILTIN_STYLE_DESCRIPTIONS) as Array<keyof typeof BUILTIN_STYLE_DESCRIPTIONS>;

export interface ClaudeSessionOptions {
  fastMode: boolean;
  outputStyle: string;
}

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

function localSettingsFile(cwd: string): string {
  return join(cwd, ".claude", "settings.local.json");
}

/** `outputStyle` from Claude Code's settings files, where /output-style saves it; the most specific file wins. */
function savedOutputStyle(cwd: string): string | undefined {
  for (const path of [localSettingsFile(cwd), join(cwd, ".claude", "settings.json"), join(claudeConfigDir(), "settings.json")]) {
    try {
      const style: unknown = JSON.parse(readFileSync(path, "utf8"))?.outputStyle;
      if (typeof style === "string" && style.trim()) return style.trim();
    } catch {
      // No such file, or not JSON.
    }
  }
  return undefined;
}

/** Save the style for the project, as Claude Code does. Returns false when that can't be done safely. */
function saveOutputStyle(cwd: string, outputStyle: string): boolean {
  const path = localSettingsFile(cwd);
  try {
    let settings: unknown = {};
    try {
      settings = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      // A file that is there but can't be read keeps what it holds.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) return false;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ ...settings, outputStyle }, null, 2)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

function defaultOptions(cwd?: string, env: Record<string, string | undefined> = process.env): ClaudeSessionOptions {
  return {
    fastMode: envFlagEnabled(env[FAST_MODE_ENV]),
    outputStyle: env[OUTPUT_STYLE_ENV]?.trim() || (cwd ? savedOutputStyle(cwd) : undefined) || "default",
  };
}

/** Prices per million tokens in fast mode (https://code.claude.com/docs/en/fast-mode). */
const FAST_MODE_PRICES: Array<[RegExp, string]> = [
  [/opus-5-5/u, "$8/$40"],
  [/fable-5-2/u, "$16/$80"],
  [/opus-5(?!-\d)/u, "$10/$50"],
];
/** The model Claude Code moves to when fast mode is turned on with one that lacks it. */
const FAST_MODE_MODEL = "claude-opus-5-5";

/**
 * Whether fast requests may be sent. On a plan every one of them is paid with usage credits,
 * which this extension otherwise stops only once a turn has been charged.
 */
export function fastModePaid(env: Record<string, string | undefined> = claudeCodeEnv()): boolean {
  return usageCreditsAllowed(env) || usesApiKeyLogin();
}

/** Tell the user a command's result: `pi -p` prints it, as `claude -p` does. */
function answer(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" = "info"): void {
  if (ctx.mode === "print") writeSync(1, `${text}\n`);
  else ctx.ui.notify(text, level);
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

/** Read current fast-mode and output-style options for a session. */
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
  const next: ClaudeSessionOptions = {
    fastMode: patch.fastMode ?? current.fastMode,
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
  const base = defaultOptions(ctx.cwd);
  try {
    const branch = ctx.sessionManager?.getBranch?.();
    if (Array.isArray(branch)) {
      for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i] as { type?: string; customType?: string; data?: Partial<ClaudeSessionOptions> };
        if (entry?.type === "custom" && entry.customType === SESSION_OPTIONS_ENTRY_TYPE && entry.data) {
          const hydrated: ClaudeSessionOptions = {
            fastMode: typeof entry.data.fastMode === "boolean" ? entry.data.fastMode : base.fastMode,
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
    activeSessionKey = DEFAULT_SESSION_KEY;
    return;
  }
  optionsBySession.delete(sessionKey(ctx));
}

/** Whether fast mode (`speed: "fast"` + Anthropic beta header) applies: only `claude-code` models. */
export function fastModeSupported(model: { provider?: string } | undefined): boolean {
  return model?.provider === PROVIDER_ID;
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
  for (const name of BUILTIN_OUTPUT_STYLES) {
    const description = BUILTIN_STYLE_DESCRIPTIONS[name];
    push({ name, source: "builtin", ...(description ? { description } : {}) });
  }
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
        ctx.ui.notify(`/fast needs Claude Code mode: select a ${PROVIDER_ID} model.`, "warning");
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

      if (!nextFast) {
        updateSessionOptions(ctx, { fastMode: false }, pi);
        answer(ctx, "Fast mode OFF (this session only)");
        return;
      }
      if (!fastModePaid()) {
        answer(
          ctx,
          `Fast mode unavailable: on a Claude plan it draws from usage credits, which this extension only allows with ${ALLOW_USAGE_CREDITS_ENV}=1.`,
          "warning",
        );
        return;
      }
      let model = ctx.model;
      if (!model || !fastModeSupported(model) || !supportsFastMode(model.id)) {
        const other = ctx.modelRegistry?.getAvailable().find((entry) => entry.provider === PROVIDER_ID && resolvedModelId(entry) === FAST_MODE_MODEL);
        if (!other || !(await pi.setModel(other))) {
          answer(ctx, `Fast mode unavailable: ${model?.id ?? "no model"} does not have it (Opus 5.5 and Fable 5.2 do).`, "warning");
          return;
        }
        model = other;
      }
      updateSessionOptions(ctx, { fastMode: true }, pi);
      const id = resolvedModelId(model);
      const price = FAST_MODE_PRICES.find(([pattern]) => pattern.test(id))?.[1];
      const switched = model === ctx.model ? "" : ` · model set to ${model.name}`;
      answer(ctx, `↯ Fast mode ON${switched}${price ? ` · ${price} per Mtok` : ""} (this session only)${usesApiKeyLogin() ? "" : " · draws from usage credits"}`);
    },
  });

  pi.registerCommand("advisor", {
    description: "Removed: choose a stronger model with /model instead",
    handler: async (_args, ctx) => ctx.ui.notify(ADVISOR_REMOVED, "warning"),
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
        ctx.ui.notify(`/output-style needs Claude Code mode: select a ${PROVIDER_ID} model.`, "warning");
        return;
      }
      const cwd = activePrimaryCwd(ctx);
      const styles = await listOutputStyles(cwd);
      const current = getSessionOptions(ctx);
      const arg = args.trim();
      if (!arg) {
        const lines = styles.map((style) => {
          const mark = style.name.toLowerCase() === current.outputStyle.toLowerCase() ? " (current)" : "";
          return `- ${style.name}${mark}${style.description ? `: ${style.description}` : ""}`;
        });
        answer(ctx, `Output style: ${current.outputStyle}\n\nAvailable styles:\n${lines.join("\n")}\n\nUsage: /output-style <style>`);
        return;
      }
      const match = styles.find((s) => s.name.toLowerCase() === arg.toLowerCase());
      if (!match) {
        answer(ctx, `Unknown output style "${arg}". Available styles: ${styles.map((s) => s.name).join(", ")}`, "warning");
        return;
      }
      updateSessionOptions(ctx, { outputStyle: match.name }, pi);
      const saved = saveOutputStyle(cwd, match.name);
      answer(ctx, `Output style set to ${match.name}${saved ? "" : " for this session (.claude/settings.local.json couldn't be updated)"}`);
    },
  });
}
