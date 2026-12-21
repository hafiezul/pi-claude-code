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

export type CacheControl = { type: "ephemeral"; ttl?: "1h" };

/** The `cache_control` marker for a retention: none for "none", 5 minutes for "short", 1 hour for "long". */
export function cacheControlFor(retention: CacheRetention): CacheControl | undefined {
  if (retention === "none") return undefined;
  return retention === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}
