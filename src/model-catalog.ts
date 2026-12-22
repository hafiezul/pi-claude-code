import type { Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { promptCacheLifetimes } from "./cache-retention.ts";

export const PROVIDER_ID = "claude-code";
export const API_ID = "claude-code-stream-json";

export type ClaudeCodeModel = Model<typeof API_ID>;

export interface DiscoveredClaudeModel {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: Array<"low" | "medium" | "high" | "xhigh" | "max">;
  supportsAdaptiveThinking?: boolean;
  supportsThinkingOff?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
}

// Pi exposes providers/all to extensions, but not individual generated model files.
const BUILTIN_ANTHROPIC_MODELS: Record<string, Model<"anthropic-messages">> = Object.fromEntries(
  getBuiltinModels("anthropic").map((model) => [model.id, model]),
);
const BASE_URL = "process://claude-code";
const NATIVE_ROUTE_BY_ID = new Map<string, string>();
const NATIVE_TOOL_CHANGES_BY_ID = new Map<string, boolean>();
const EFFORT_MESSAGES_BY_ID = new Map<string, boolean>();
const ADAPTIVE_THINKING_BY_ID = new Map<string, boolean>();
const DISABLED_THINKING_BY_ID = new Map<string, boolean>();
const FAST_MODE_BY_ID = new Map<string, boolean>();

/** What the models of the fallback catalog have in common. */
const CURRENT_MODEL = {
  supportsEffort: true,
  supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  supportsAdaptiveThinking: true,
  supportsAutoMode: true,
} satisfies Partial<DiscoveredClaudeModel>;

/**
 * The models before discovery has run. Each family's newest comes first: an alias such as a
 * subagent's `opus` takes the first match. Checked against Claude Code 2.1.355.
 */
const FALLBACK_DISCOVERY: DiscoveredClaudeModel[] = [
  {
    ...CURRENT_MODEL,
    value: "default",
    resolvedModel: "claude-opus-5-6",
    displayName: "Default (recommended)",
    description: "Opus 5.6 · For complex work and everyday tasks",
  },
  {
    ...CURRENT_MODEL,
    value: "opus",
    resolvedModel: "claude-opus-5-6",
    displayName: "Opus 5.6",
    description: "For complex work and everyday tasks",
  },
  {
    ...CURRENT_MODEL,
    value: "claude-opus-5-5",
    resolvedModel: "claude-opus-5-5",
    displayName: "Opus 5.5",
    description: "For complex work and everyday tasks",
    supportsFastMode: true,
  },
  {
    ...CURRENT_MODEL,
    value: "fable",
    resolvedModel: "claude-fable-5-2",
    displayName: "Fable 5.2",
    description: "For your toughest challenges",
    supportsFastMode: true,
  },
  {
    ...CURRENT_MODEL,
    value: "sonnet",
    resolvedModel: "claude-sonnet-5-6",
    displayName: "Sonnet 5.6",
    description: "Most efficient for simpler tasks",
  },
  {
    ...CURRENT_MODEL,
    value: "haiku",
    resolvedModel: "claude-haiku-5-5",
    displayName: "Haiku 5.5",
    description: "Fastest for quick answers",
  },
];

const ALIASES: Record<string, string> = {
  sonnet: "claude-sonnet-5-6",
  haiku: "claude-haiku-5-5",
  "claude-haiku-4-5": "claude-haiku-4-5-20251001",
  opus: "claude-opus-5-6",
  fable: "claude-fable-5-2",
};

function withoutContextSuffix(model: string): string {
  return model.replace(/\[1m\]$/u, "");
}

/**
 * Pi's entry for a model. While Pi doesn't know a new release yet, the closest older one of
 * the same line stands in (`claude-opus-5-5` for `claude-opus-5-6`): without its flags, Pi's
 * thinking level would not reach the model.
 */
function builtinModel(id: string): Model<"anthropic-messages"> | undefined {
  const exact = BUILTIN_ANTHROPIC_MODELS[id];
  if (exact) return exact;
  const [, line, major, minor] = /^(claude-[a-z]+-(\d+))-(\d{1,2})$/u.exec(id) ?? [];
  for (let older = Number(minor) - 1; older >= 0; older--) {
    const sibling = BUILTIN_ANTHROPIC_MODELS[older ? `${line}-${older}` : line!];
    if (sibling) return { ...sibling, id, name: sibling.name.replace(/[\d.]+$/u, `${major}.${minor}`) };
  }
  return undefined;
}

/**
 * The name to start Claude Code with: always a full model id, never an alias. What an alias
 * means changes with Claude Code's version, and `default` also with its feature flags, which
 * are off in workers but on in discovery: a worker would run another model than Pi shows.
 */
function discoveredRoute(info: DiscoveredClaudeModel): string {
  const name = info.resolvedModel || ALIASES[withoutContextSuffix(info.value)] || info.value;
  return info.value.endsWith("[1m]") ? `${withoutContextSuffix(name)}[1m]` : name;
}

function canonicalModelId(info: DiscoveredClaudeModel): string {
  if (info.value === "default") return "default";
  return withoutContextSuffix(info.resolvedModel || ALIASES[withoutContextSuffix(info.value)] || info.value);
}

/** `default` names its model here, so that it outlives the process in Pi's saved catalog (see `modelRoute`). */
function modelBaseUrl(info: DiscoveredClaudeModel): string {
  return info.value === "default" ? `${BASE_URL}/${discoveredRoute(info)}` : BASE_URL;
}

function fallbackModel(info: DiscoveredClaudeModel, id: string): ClaudeCodeModel {
  const supported = info.supportedEffortLevels;
  const thinkingLevelMap = supported?.length
    ? ({
        ...(info.supportsThinkingOff === false ? { off: null, minimal: null } : {}),
        ...Object.fromEntries(supported.map((level) => [level, level])),
      } as ClaudeCodeModel["thinkingLevelMap"])
    : undefined;
  return {
    id,
    name: `${info.displayName} (Claude Code)`,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: modelBaseUrl(info),
    reasoning: info.supportsAdaptiveThinking === true || info.supportsEffort === true,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCache: promptCacheLifetimes(),
    contextWindow: /\b1M context\b/iu.test(info.description) ? 1_000_000 : 200_000,
    maxTokens: 64_000,
  };
}

function fromBuiltin(info: DiscoveredClaudeModel, id: string, builtin: Model<"anthropic-messages">): ClaudeCodeModel {
  const {
    api: _api,
    provider: _provider,
    baseUrl: _baseUrl,
    compat: _compat,
    ...metadata
  } = builtin;
  return {
    ...metadata,
    id,
    name: id === "default" ? `Default (${builtin.name})` : builtin.name,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: modelBaseUrl(info),
    promptCache: promptCacheLifetimes(),
  };
}

/** Convert a Claude Code catalog row into Pi's built-in Anthropic naming and pricing. */
export function modelFromDiscovery(info: DiscoveredClaudeModel): ClaudeCodeModel {
  const id = canonicalModelId(info);
  const builtinId = id === "default" ? withoutContextSuffix(info.resolvedModel || "") : id;
  const builtin = builtinModel(builtinId);
  NATIVE_ROUTE_BY_ID.set(id, discoveredRoute(info));
  NATIVE_TOOL_CHANGES_BY_ID.set(id, builtin?.compat?.supportsMidConvoToolChanges === true);
  EFFORT_MESSAGES_BY_ID.set(id, builtin?.compat?.supportsMidConvoEffort === true);
  ADAPTIVE_THINKING_BY_ID.set(id, info.supportsAdaptiveThinking === true);
  FAST_MODE_BY_ID.set(id, info.supportsFastMode === true);
  DISABLED_THINKING_BY_ID.set(
    id,
    // Honor Claude Code's explicit `supportsThinkingOff` when reported (2.1.352+).
    // Otherwise Pi marks models that reject `thinking.type: disabled` with `off: null`,
    // and unknown adaptive models are assumed unable to disable thinking.
    typeof info.supportsThinkingOff === "boolean"
      ? info.supportsThinkingOff
      : builtin
        ? builtin.thinkingLevelMap?.off !== null
        : info.supportsAdaptiveThinking !== true,
  );
  return builtin ? fromBuiltin(info, id, builtin) : fallbackModel(info, id);
}

export const CLAUDE_CODE_MODELS: ClaudeCodeModel[] = FALLBACK_DISCOVERY.map((info) => modelFromDiscovery(info));

export function nativeModel(model: string): string {
  const direct = NATIVE_ROUTE_BY_ID.get(model);
  if (direct) return direct;
  if (model === "default") return model;
  const canonical = canonicalRoute(model);
  return model.endsWith("[1m]") ? `${canonical}[1m]` : canonical;
}

/**
 * The name to start Claude Code with for one of Pi's models. `pi -p`, which subagents use,
 * takes the models from Pi's saved catalog without running discovery, so `default` brings
 * along what it stood for.
 */
export function modelRoute(model: { id: string; baseUrl?: string }): string {
  const saved = model.id === "default" ? model.baseUrl?.split(`${BASE_URL}/`)[1] : undefined;
  return saved || nativeModel(model.id);
}

/** The full id of the model that runs, also for `default`. */
export function resolvedModelId(model: { id: string; baseUrl?: string }): string {
  return withoutContextSuffix(modelRoute(model));
}

function canonicalRoute(model: string): string {
  const withoutSuffix = withoutContextSuffix(model);
  return ALIASES[withoutSuffix] ?? withoutSuffix;
}

/**
 * Whether this model has adaptive thinking: as Claude Code reports it or, without discovery,
 * as Pi's catalog does. Unknown models are assumed to support it.
 */
export function supportsAdaptiveThinking(model: string): boolean {
  const canonical = canonicalRoute(model);
  const known = ADAPTIVE_THINKING_BY_ID.get(model) ?? ADAPTIVE_THINKING_BY_ID.get(canonical);
  if (known !== undefined) return known;
  const builtin = builtinModel(canonical);
  return builtin ? builtin.compat?.forceAdaptiveThinking === true : true;
}

/** Whether the API accepts `thinking: { type: "disabled" }` for this model. */
export function supportsDisabledThinking(model: string): boolean {
  const canonical = canonicalRoute(model);
  const known = DISABLED_THINKING_BY_ID.get(model) ?? DISABLED_THINKING_BY_ID.get(canonical);
  if (known !== undefined) return known;
  const builtin = builtinModel(canonical);
  return builtin ? builtin.thinkingLevelMap?.off !== null : !supportsAdaptiveThinking(model);
}

/** Whether Anthropic currently accepts native mid-conversation tool blocks for this route. */
export function supportsNativeToolChanges(model: string): boolean {
  const canonical = canonicalRoute(model);
  return (
    NATIVE_TOOL_CHANGES_BY_ID.get(model) ??
    NATIVE_TOOL_CHANGES_BY_ID.get(canonical) ??
    builtinModel(canonical)?.compat?.supportsMidConvoToolChanges === true
  );
}

/** Whether Anthropic accepts per-message effort (`role: "system"` + `output_config`) for this route. */
export function supportsEffortMessages(model: string): boolean {
  const canonical = canonicalRoute(model);
  return (
    EFFORT_MESSAGES_BY_ID.get(model) ??
    EFFORT_MESSAGES_BY_ID.get(canonical) ??
    builtinModel(canonical)?.compat?.supportsMidConvoEffort === true
  );
}

/** Whether Claude Code reports fast mode (`speed: "fast"`) support for this model. */
export function supportsFastMode(model: string): boolean {
  const canonical = canonicalRoute(model);
  return FAST_MODE_BY_ID.get(model) ?? FAST_MODE_BY_ID.get(canonical) ?? false;
}

export function modelForDiscoveredRoute(route: string, label?: string): ClaudeCodeModel | undefined {
  const canonical = withoutContextSuffix(ALIASES[withoutContextSuffix(route)] ?? route);
  const known = CLAUDE_CODE_MODELS.find((model) => model.id === canonical);
  return known ? { ...known, name: label ? `${label} (Claude Code)` : known.name } : undefined;
}
