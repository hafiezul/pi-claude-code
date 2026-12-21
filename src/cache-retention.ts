import type { CacheRetention } from "@earendil-works/pi-ai";

export type { CacheRetention };

/** Pi's environment setting for prompt cache retention; only `long` changes the default. */
export const CACHE_RETENTION_ENV = "PI_CACHE_RETENTION";

/**
 * Resolve the prompt cache retention as Pi's built-in `anthropic-messages` provider does:
 * an explicit option wins, then `PI_CACHE_RETENTION` from the provider-scoped env, then
 * from `process.env`. `long` there means "long"; anything else means "short".
 */
export function resolveCacheRetention(
  cacheRetention: CacheRetention | undefined,
  env?: Record<string, string | undefined>,
): CacheRetention {
  if (cacheRetention) return cacheRetention;
  const value = env?.[CACHE_RETENTION_ENV] || process.env[CACHE_RETENTION_ENV];
  return value === "long" ? "long" : "short";
}

/**
 * The retention the relay puts on the wire. Claude Code always marks its requests for
 * caching, and the relay never turns caching off on subscription traffic: an uncached
 * request costs Anthropic full compute for every token of the prefix again. So "none"
 * is sent as "short" (5 minutes), with the same breakpoints and the same four-marker
 * limit; it still runs on a one-shot Claude Code process (see stream.ts).
 */
export function relayCacheRetention(retention: CacheRetention): Exclude<CacheRetention, "none"> {
  return retention === "long" ? "long" : "short";
}

export type CacheControl = { type: "ephemeral"; ttl?: "1h" };

/**
 * The `cache_control` marker for a retention: none for "none", 5 minutes for "short",
 * 1 hour for "long". Wire requests map their retention through `relayCacheRetention` first.
 */
export function cacheControlFor(retention: Exclude<CacheRetention, "none">): CacheControl;
export function cacheControlFor(retention: CacheRetention): CacheControl | undefined;
export function cacheControlFor(retention: CacheRetention): CacheControl | undefined {
  if (retention === "none") return undefined;
  return retention === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}
