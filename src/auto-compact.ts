import { mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Provider } from "@earendil-works/pi-ai";
import { getAgentDir, SettingsManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { claudeConfigDir, managedPolicyPath } from "./claude-md.ts";
import { PROVIDER_ID, resolvedModelId, type API_ID, type ClaudeCodeModel } from "./model-catalog.ts";

/**
 * Claude Code's auto-compact window: how full the context gets before it is summarized
 * (https://code.claude.com/docs/en/model-config#set-the-auto-compact-window). Pi does the
 * compacting; this decides when, from the same places as Claude Code, and adds /autocompact.
 */
export const AUTO_COMPACT_WINDOW_ENV = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";

/** Claude Code's `auto` on current models with a native 1M context. */
const AUTO_WINDOW = 400_000;
const MIN_WINDOW = 100_000;
/** Pi's default `compaction.reserveTokens`. */
const DEFAULT_RESERVE = 16_384;

type Window = number | "auto";
type SizedModel = Pick<ClaudeCodeModel, "id" | "baseUrl" | "contextWindow">;

/** A token count as Claude Code reads it: `200000`, `200k` or `1M`. */
function tokenCount(value: string): number | undefined {
  const [, digits, unit] = /^(\d+(?:\.\d+)?)([km]?)$/iu.exec(value.trim()) ?? [];
  const tokens = Math.round(Number(digits) * ({ k: 1_000, m: 1_000_000 }[unit?.toLowerCase() ?? ""] ?? 1));
  return tokens > 0 ? tokens : undefined;
}

/** What /autocompact accepts; there a bare number up to 1000 means thousands. */
export function parseWindow(value: string): Window | undefined {
  const text = value.trim().toLowerCase();
  if (text === "auto") return "auto";
  const tokens = tokenCount(/^\d+$/u.test(text) && Number(text) >= 100 && Number(text) <= 1_000 ? `${text}k` : text);
  return tokens !== undefined && tokens >= MIN_WINDOW ? tokens : undefined;
}

const formatTokens = (tokens: number): string => (tokens >= 1_000_000 ? `${tokens / 1_000_000}m` : `${tokens / 1_000}k`);

/** One name for a model's spellings, as Claude Code matches them: dated and `[1m]` ones too. */
const settingsKey = (id: string): string => id.toLowerCase().replace(/\[1m\]$/u, "").replace(/-\d{8}$/u, "");

const userSettingsFile = (): string => join(claudeConfigDir(), "settings.json");

/** Claude Code's settings files, the one that wins first. */
function settingsFiles(cwd: string): string[] {
  return [
    join(dirname(managedPolicyPath()), "managed-settings.json"),
    join(cwd, ".claude", "settings.local.json"),
    join(cwd, ".claude", "settings.json"),
    userSettingsFile(),
  ];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The window in Claude Code's settings. Within one file, a model's own entry wins. */
function savedWindow(model: SizedModel, files: readonly unknown[]): Window | undefined {
  const key = settingsKey(resolvedModelId(model));
  const valid = (value: unknown): value is Window => value === "auto" || (typeof value === "number" && value >= MIN_WINDOW);
  for (const settings of files) {
    if (!isObject(settings)) continue;
    const entries = isObject(settings.modelSettings) ? Object.entries(settings.modelSettings) : [];
    const entry = entries.find(([name]) => settingsKey(name) === key)?.[1];
    const own = isObject(entry) ? entry.autoCompactWindow : undefined;
    if (valid(own)) return own;
    if (valid(settings.autoCompactWindow)) return settings.autoCompactWindow;
  }
  return undefined;
}

function readSettings(cwd: string): unknown[] {
  return settingsFiles(cwd).map((path) => {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as unknown;
    } catch {
      // No such file, or not JSON.
      return undefined;
    }
  });
}

/** Where the window comes from, and what it is before the model's own limit. */
function chosenWindow(
  model: SizedModel,
  files: readonly unknown[],
  env: Record<string, string | undefined>,
): { window: Window; from?: string } {
  const variable = tokenCount(env[AUTO_COMPACT_WINDOW_ENV] ?? "");
  if (variable) return { window: Math.max(MIN_WINDOW, variable), from: AUTO_COMPACT_WINDOW_ENV };
  const saved = savedWindow(model, files);
  return saved === undefined || saved === "auto" ? { window: "auto" } : { window: saved, from: "settings" };
}

/** A window in tokens. The 4.6 models use all of their 1M context on `auto`, in Claude Code too. */
function windowTokens(model: SizedModel, window: Window): number {
  const auto = /-4-6$/u.test(resolvedModelId(model)) ? model.contextWindow : AUTO_WINDOW;
  return Math.min(model.contextWindow, window === "auto" ? auto : window);
}

/**
 * The context window to give Pi for a model. Pi compacts at the window minus the
 * `reserveTokens` in its settings, and has no other way for an extension to set the point. A
 * larger reserve than Pi's own is added back: it was set against the model's real window,
 * and taken from this one it could leave no room at all, so that every turn compacts.
 */
export function autoCompactWindow(
  model: SizedModel,
  reserveTokens: number = DEFAULT_RESERVE,
  env: Record<string, string | undefined> = process.env,
  files: readonly unknown[] = [],
): number {
  const window = windowTokens(model, chosenWindow(model, files, env).window);
  return Math.min(model.contextWindow, window + Math.max(0, reserveTokens - DEFAULT_RESERVE));
}

/** Pi's settings, read here because the extension API has none yet while Pi loads its models. */
function piSettings(): SettingsManager | undefined {
  try {
    return SettingsManager.create(process.cwd(), getAgentDir());
  } catch {
    return undefined;
  }
}

/** The models' real windows, by id. */
const realWindows = new Map<string, number>();
/** The window before it was made smaller for Pi. */
export const realContextWindow = (model: Pick<ClaudeCodeModel, "id" | "contextWindow">): number =>
  realWindows.get(model.id) ?? model.contextWindow;

let mapped = new WeakMap<readonly object[], ClaudeCodeModel[]>();

/**
 * The models as Pi is shown them, compacting at Claude Code's window. Mapped once per list,
 * since Pi reads it on hot paths; /autocompact starts over.
 */
export function compactingEarlier(models: readonly ClaudeCodeModel[]): ClaudeCodeModel[] {
  let list = mapped.get(models);
  if (!list) {
    const pi = piSettings();
    const files = readSettings(process.cwd());
    list = models.map((model) => {
      realWindows.set(model.id, model.contextWindow);
      let reserve: number | undefined;
      try {
        reserve = pi?.getCompactionReserveTokens(model);
      } catch {
        // Pi reports an invalid value itself.
      }
      return { ...model, contextWindow: autoCompactWindow(model, reserve, process.env, files) };
    });
    mapped.set(models, list);
  }
  return list;
}

/** Save a model's window for the user, as Claude Code does. Returns false when that can't be done safely. */
function saveWindow(model: SizedModel, window: Window): boolean {
  const path = userSettingsFile();
  try {
    let settings: unknown = {};
    try {
      settings = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      // A file that is there but can't be read keeps what it holds.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    if (!isObject(settings)) return false;
    const { modelSettings = {} } = settings;
    if (!isObject(modelSettings)) return false;
    const id = settingsKey(resolvedModelId(model));
    const name = Object.keys(modelSettings).find((key) => settingsKey(key) === id) ?? id;
    const entry = isObject(modelSettings[name]) ? modelSettings[name] : {};
    const next = { ...settings, modelSettings: { ...modelSettings, [name]: { ...entry, autoCompactWindow: window } } };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

const ABOUT =
  "Auto-compact summarizes the conversation as the context nears this size, or your model's maximum context window if that is smaller.\n" +
  "The auto setting picks a window tuned for your model and is strongly recommended for the best cost and performance.";
const SIZES = ["auto", "200k", "300k", "500k", "750k", "1m"];

/** `claude-opus-5-6` as Claude Code names it: Opus 5.6. */
function displayName(model: SizedModel & { name: string }): string {
  const [, line, major, minor] = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/u.exec(resolvedModelId(model)) ?? [];
  return line ? `${line[0]!.toUpperCase()}${line.slice(1)} ${major}${minor ? `.${minor}` : ""}` : model.name;
}

function answer(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" = "info"): void {
  if (ctx.mode === "print") writeSync(1, `${text}\n`);
  else ctx.ui.notify(text, level);
}

/** Claude Code's /autocompact, with its wording and its place to save (checked against 2.1.355). */
export function registerAutoCompact(pi: ExtensionAPI, provider: Provider<typeof API_ID>): void {
  pi.registerCommand("autocompact", {
    description: "Set how full the context gets before the conversation is summarized: auto, or a size such as 500k",
    getArgumentCompletions: (prefix) => {
      const items = SIZES.filter((size) => size.startsWith(prefix.trim().toLowerCase()));
      return items.length ? items.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      if (ctx.model?.provider !== PROVIDER_ID) {
        ctx.ui.notify(`/autocompact needs a ${PROVIDER_ID} model; for others, see Pi's compaction settings.`, "warning");
        return;
      }
      const model = { ...ctx.model, contextWindow: realContextWindow(ctx.model) };
      const label = `Auto-compact window for ${displayName(model)}`;
      const current = () => chosenWindow(model, readSettings(process.cwd()), process.env);
      const { window, from } = current();
      let wanted = args.trim();
      if (!wanted) {
        const size = `${formatTokens(windowTokens(model, window))} tokens`;
        const off = pi.getSettings().compaction?.enabled === false ? "\nAuto-compact is off (compaction.enabled in Pi's settings)" : "";
        const status = `${label}: ${window === "auto" ? `auto (${size})` : `${size} (from ${from})`}${off}`;
        // The variable can't be overridden here, so there is nothing to choose.
        const choice = ctx.hasUI && from !== AUTO_COMPACT_WINDOW_ENV ? await ctx.ui.select(`${status}\n${ABOUT}`, SIZES) : undefined;
        if (!choice) {
          if (!ctx.hasUI || from === AUTO_COMPACT_WINDOW_ENV) answer(ctx, `${status}\n${ABOUT}`);
          return;
        }
        wanted = choice;
      }
      const next = parseWindow(wanted);
      if (next === undefined) {
        answer(ctx, `Couldn't parse '${wanted}'. Expected 'auto' or at least 100k tokens (e.g. 500k, 200000, or 200 as shorthand)`, "warning");
        return;
      }
      if (from === AUTO_COMPACT_WINDOW_ENV) {
        answer(ctx, `${AUTO_COMPACT_WINDOW_ENV} is set and takes precedence. Unset it to change this setting.`, "warning");
        return;
      }
      if (!saveWindow(model, next)) {
        answer(ctx, `Couldn't save the auto-compact window: ${userSettingsFile()} couldn't be updated.`, "warning");
        return;
      }
      // Pi reads the models again, also the one this session is using.
      mapped = new WeakMap();
      pi.registerProvider(provider);
      const capped = next !== "auto" && next > model.contextWindow ? ` (capped to model limit of ${formatTokens(model.contextWindow)})` : "";
      const active = windowTokens(model, current().window);
      const overridden = active === windowTokens(model, next) ? "" : `, but a higher-priority override is active (${formatTokens(active)} tokens)`;
      answer(ctx, `${label} set to ${next === "auto" ? "auto" : `${formatTokens(next)} tokens`}${capped}${overridden}`, overridden ? "warning" : "info");
    },
  });
}
