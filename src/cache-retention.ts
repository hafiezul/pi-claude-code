import type { CacheRetention } from "@earendil-works/pi-ai";
import { claudeCodeEnv, envFlagEnabled } from "./env.ts";

export type { CacheRetention };

/** Pi's environment setting for prompt cache retention. */
export const CACHE_RETENTION_ENV = "PI_CACHE_RETENTION";

/** Claude Code's own settings for its cache lifetime. It reads them itself; see `subagentCacheTtl`. */
export const MAIN_CACHE_TTL_ENV = "CLAUDE_CODE_PROMPT_CACHE_TTL";
export const SUBAGENT_CACHE_TTL_ENV = "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL";
const FORCE_5M_ENV = "FORCE_PROMPT_CACHING_5M";
const ENABLE_1H_ENV = "ENABLE_PROMPT_CACHING_1H";

/**
 * The prompt cache retention someone asked for: a request's own option, then
 * `PI_CACHE_RETENTION` from the provider-scoped env, then from `process.env`. Undefined when
 * nobody did, and then Claude Code decides as it does on its own: one hour for a
 * conversation within the plan's limits, five minutes for one charged to usage credits
 * (https://code.claude.com/docs/en/prompt-caching#which-ttl-each-request-gets).
 */
export function resolveCacheRetention(
  cacheRetention: CacheRetention | undefined,
  env?: Record<string, string | undefined>,
): CacheRetention | undefined {
  if (cacheRetention) return cacheRetention;
  const value = env?.[CACHE_RETENTION_ENV] || process.env[CACHE_RETENTION_ENV];
  return value === "long" || value === "short" ? value : undefined;
}

export type CacheControl = { type: "ephemeral"; ttl?: "1h" };

/** The `cache_control` marker for a retention: 1 hour for "long", else 5 minutes. */
export function cacheControlFor(retention: CacheRetention | undefined): CacheControl {
  return retention === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}

interface MarkedRequest {
  system?: unknown;
  messages?: Array<{ content?: unknown }>;
}

/** The lifetime Claude Code gave its own markers in this request. Pi's tools aren't its own. */
function nativeCacheControl(request: MarkedRequest): CacheControl {
  const contents = [request.system, ...(request.messages ?? []).map((message) => message.content)];
  for (const content of contents) {
    if (!Array.isArray(content)) continue;
    const marker = content.find((block) => block?.cache_control)?.cache_control as { ttl?: unknown } | undefined;
    if (marker) return cacheControlFor(marker.ttl === "1h" ? "long" : "short");
  }
  return cacheControlFor("short");
}

/**
 * The marker the relay puts on the wire: the retention someone asked for, else Claude Code's
 * own. Claude Code always marks its requests for caching, and the relay never turns that off
 * on subscription traffic: an uncached request costs Anthropic full compute for every token
 * of the prefix again. So "none" is sent as 5 minutes, with the same breakpoints and the same
 * four-marker limit; it still runs on a one-shot Claude Code process (see stream.ts).
 */
export function relayCacheControl(retention: CacheRetention | undefined, request: MarkedRequest): CacheControl {
  return retention ? cacheControlFor(retention) : nativeCacheControl(request);
}

/**
 * How the login pays, as last seen. Claude Code asks for one hour only while a subscription
 * pays from its plan. Until something says otherwise, that is the case: this provider is
 * made for it.
 */
const billing = { apiKey: false, usageCredits: false };

/** Whether Claude Code is logged in with an API key, so that no plan or usage credits are involved. */
export function usesApiKeyLogin(): boolean {
  return billing.apiKey;
}

/** Record how the login pays: from `claude auth status` and from each response's rate limits. */
export function rememberBilling(seen: Partial<typeof billing>): void {
  Object.assign(billing, seen);
}

/** The lifetime the user chose for conversations with Claude Code's variables, in its order. */
function chosenCacheTtl(env: Record<string, string | undefined>): "5m" | "1h" | undefined {
  if (envFlagEnabled(env[FORCE_5M_ENV])) return "5m";
  const chosen = env[MAIN_CACHE_TTL_ENV]?.trim();
  if (chosen === "5m" || chosen === "1h") return chosen;
  return envFlagEnabled(env[ENABLE_1H_ENV]) ? "1h" : undefined;
}

/**
 * The retention to send a request with: the one someone asked for, five minutes while the
 * account draws on usage credits, or undefined for Claude Code's own choice. Claude Code
 * makes the same choice on credits, but learns about them from its own responses, and here
 * every tool call is followed by a new process: each would write the cache for an hour, at
 * 2x the input price instead of 1.25x. A lifetime the user chose holds on credits too.
 */
export function requestRetention(
  cacheRetention: CacheRetention | undefined,
  env?: Record<string, string | undefined>,
): CacheRetention | undefined {
  const asked = resolveCacheRetention(cacheRetention, env);
  if (asked) return asked;
  return billing.usageCredits && !chosenCacheTtl({ ...process.env, ...env }) ? "short" : undefined;
}

/**
 * The lifetime to start a subagent's Claude Code with. A subagent is a process of its own
 * here, so Claude Code takes it for a conversation; in Claude Code itself subagents get five
 * minutes, unless the user chose otherwise with these same variables.
 */
export function subagentCacheTtl(env: Record<string, string | undefined> = process.env): "5m" | "1h" {
  const chosen = env[SUBAGENT_CACHE_TTL_ENV]?.trim();
  if (chosen === "5m" || chosen === "1h") return chosen;
  return envFlagEnabled(env[ENABLE_1H_ENV]) ? "1h" : "5m";
}

/**
 * Cache lifetimes in seconds, which Pi's cache warming goes by. Its "short" also stands for
 * "not set", so it has to be the lifetime such a request really gets: with 300 seconds Pi
 * would keep refreshing an entry that lives for an hour, and with 3,600 it would let one
 * expire that lives for five minutes.
 */
export function promptCacheLifetimes(env: Record<string, string | undefined> = claudeCodeEnv()): { short: number; long: number } {
  const planPays = !billing.apiKey && !billing.usageCredits;
  const ttl =
    resolveCacheRetention(undefined, env) === "short" ? "5m" : (chosenCacheTtl(env) ?? (planPays ? "1h" : "5m"));
  return { short: ttl === "5m" ? 300 : 3_600, long: 3_600 };
}

/**
 * The `promptCache` of every model of this provider. Pi reads it at each request, and it is
 * worked out then: the login, usage credits and provider-scoped settings can change or
 * become known after the catalog was built. A copy in Pi's saved catalog is a plain value
 * from another process, so the provider puts this one back (see `createClaudeCodeProvider`).
 */
export const PROMPT_CACHE: { readonly short: number; readonly long: number } = {
  get short() {
    return promptCacheLifetimes().short;
  },
  long: 3_600,
};
