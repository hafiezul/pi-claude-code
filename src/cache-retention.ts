import type { CacheRetention } from "@earendil-works/pi-ai";
import { envFlagEnabled } from "./env.ts";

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
 * Cache lifetimes in seconds for Pi's model catalog, which Pi's cache warming goes by. Its
 * "short" also stands for "not set", so it has to be the lifetime such a request really gets:
 * with 300 seconds Pi would keep refreshing an entry that lives for an hour.
 */
export function promptCacheLifetimes(env: Record<string, string | undefined> = process.env): { short: number; long: number } {
  const fiveMinutes =
    env[CACHE_RETENTION_ENV] === "short" || envFlagEnabled(env[FORCE_5M_ENV]) || env[MAIN_CACHE_TTL_ENV]?.trim() === "5m";
  return { short: fiveMinutes ? 300 : 3_600, long: 3_600 };
}
