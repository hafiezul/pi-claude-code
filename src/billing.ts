/**
 * Guards against requests silently moving from Claude plan limits to
 * pay-as-you-go usage credits (formerly "extra usage").
 */

import type { IncomingHttpHeaders } from "node:http";
import { envFlagEnabled } from "./env.ts";

export const ALLOW_USAGE_CREDITS_ENV = "PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS";

/** Claude Code's `rate_limit_event.rate_limit_info`, as far as this extension relies on it. */
export interface RateLimitInfo {
  status?: string;
  rateLimitType?: string;
  resetsAt?: number;
  isUsingOverage?: boolean;
  overageStatus?: string;
  overageDisabledReason?: string;
  [key: string]: unknown;
}

// Anthropic rejects or reroutes requests it classifies as third-party app
// usage with these messages. Every message we produce contains "billing" so
// Pi's retry classifier treats it as a non-retryable account error.
const USAGE_CREDITS_REJECTION =
  /third-party apps now draw from your extra usage|out of extra usage|draws? from your usage credits/iu;

export function usageCreditsAllowed(env: Record<string, string | undefined>): boolean {
  return envFlagEnabled(env[ALLOW_USAGE_CREDITS_ENV]);
}

export function usageCreditsChargeError(info: RateLimitInfo): Error {
  return new Error(
    "Claude Code billing: this request was charged to Claude usage credits instead of your plan limits " +
      `(rate limit status ${info.status ?? "unknown"}${info.rateLimitType ? `, ${info.rateLimitType}` : ""}). ` +
      "Pi stopped so further requests are not charged. To stay on plan limits only, turn off usage credits at " +
      `claude.ai/settings/usage. To allow usage credits, set ${ALLOW_USAGE_CREDITS_ENV}=1.`,
  );
}

/** Rewrite an Anthropic usage-credit rejection into an actionable, non-retryable error. */
export function describeUsageCreditsRejection(message: string): string | undefined {
  if (!USAGE_CREDITS_REJECTION.test(message)) return undefined;
  return (
    "Claude Code billing: Anthropic did not accept this request on your Claude plan limits and wants to charge " +
    "it to usage credits. This happens when your plan limit is used up, or when Anthropic classifies the " +
    "request as third-party app usage. Pi will not retry it. Original error: " +
    message
  );
}

// The longest plan window is a week. A time further away is not in seconds, or not a plan limit's.
const MAX_RESET_WAIT_MS = 31 * 24 * 60 * 60_000;

/** Pi's own retries are over within a minute, so they can't outlast a longer wait. */
const MAX_RETRIED_WAIT_MS = 60_000;

const PLAN_LIMIT_NAMES = new Map([
  ["five_hour", "5-hour"],
  ["seven_day", "weekly"],
  ["seven_day_opus", "weekly Opus"],
  ["seven_day_sonnet", "weekly Sonnet"],
]);

export interface PlanLimit {
  /** What users call the limit, if it is one we know. */
  name?: string;
  resetsAt: number;
}

/**
 * The plan limit that rejected a request with status 429, or undefined when the time it
 * resets is unknown or past, or when waiting would not help.
 *
 * It reads Anthropic's headers, not Claude Code's `rate_limit_event`: Claude Code 2.1.358
 * reports every 429 as "rejected", also when the headers say the plan limit allowed it.
 */
export function rejectingPlanLimit(
  headers: IncomingHttpHeaders,
  upstreamError: string,
  now = Date.now(),
): PlanLimit | undefined {
  const header = (name: string) => String(headers[`anthropic-ratelimit-unified-${name}`] ?? "");
  const limit = header("representative-claim");
  // Without a status, a 429 that names the limit was still rejected by it.
  if (header("status") !== "rejected" && (header("status") || !limit)) return undefined;
  if (limit === "overage") return undefined; // the limit on usage credits, not the plan's
  if (/usage.credit|extra usage|billing/iu.test(upstreamError)) return undefined;
  const resetsAt = Number(header("reset")) * 1000; // Unix time in seconds
  if (!(resetsAt > now && resetsAt <= now + MAX_RESET_WAIT_MS)) return undefined;
  return { name: PLAN_LIMIT_NAMES.get(limit), resetsAt };
}

/** Tells the user when they can go on, in local time. The fixed format and the offset let scripts read it too. */
export function resetSentence({ resetsAt }: PlanLimit): string {
  return `Your limit resets at ${localMinute(resetsAt)}.`;
}

export function resetsWithinRetries({ resetsAt }: PlanLimit, now = Date.now()): boolean {
  return resetsAt - now <= MAX_RETRIED_WAIT_MS;
}

/**
 * A plan limit that Pi must not retry. Pi's retry classifier goes by words such as "429" and
 * "rate limit", so the message has none; `upstream` keeps what they said, for debugging.
 */
export class PlanLimitError extends Error {
  constructor(
    limit: PlanLimit,
    readonly upstream: { status: number; requestId?: string; error: string },
  ) {
    super(`Claude usage limit reached${limit.name ? ` (${limit.name})` : ""}. ${resetSentence(limit)}`);
  }
}

/** `YYYY-MM-DD HH:mm ±HH:mm` in the local time zone, rounded up to a whole minute so it is never too early. */
function localMinute(time: number): string {
  const date = new Date(Math.ceil(time / 60_000) * 60_000);
  const offset = -date.getTimezoneOffset();
  const local = new Date(date.getTime() + offset * 60_000).toISOString();
  const zone = new Date(Math.abs(offset) * 60_000).toISOString();
  return `${local.slice(0, 10)} ${local.slice(11, 16)} ${offset < 0 ? "-" : "+"}${zone.slice(11, 16)}`;
}
