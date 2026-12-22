/**
 * A local model of Anthropic's prompt cache, for benchmarks. It follows the documented rules
 * (https://platform.claude.com/docs/en/build-with-claude/prompt-caching):
 *
 * - the prefix runs over tools, then system, then messages, and must match exactly;
 * - entries are written only at `cache_control` breakpoints, at most four per request;
 * - each breakpoint looks back over 20 positions, where a run of tool calls or of tool
 *   results counts as one;
 * - an entry lives for its TTL (5 minutes or 1 hour) and each use renews it.
 *
 * Deferred tools are not part of the prefix. Neither is Claude Code's billing header: real
 * sessions read a shared prefix behind headers that differ. Token counts are estimated from
 * the text's length, so compare them with each other, not with a bill.
 */
import { createHash } from "node:crypto";

const LOOKBACK = 20;
const MAX_BREAKPOINTS = 4;
/** Characters per token, fitted to what Anthropic reported for a real first request (Haiku 5.5). */
const CHARS_PER_TOKEN = Number(process.env.CHARS_PER_TOKEN ?? 2.9);

/** Price relative to an uncached input token. */
export const PRICE = { read: 0.1, write5m: 1.25, write1h: 2, uncached: 1 };

export interface CacheUsage {
  read: number;
  write5m: number;
  write1h: number;
  uncached: number;
  breakpoints: number;
}

interface Position {
  hash: string;
  tokens: number;
  /** Position number for the lookback window. */
  slot: number;
  ttlMs?: number;
}

type Json = Record<string, any>;

function positions(body: Json): Position[] {
  const output: Position[] = [];
  const hash = createHash("sha256").update(JSON.stringify([body.model, body.speed ?? null]));
  let chars = 0;
  let slot = 0;
  let previousKind = "";
  const add = (value: Json, kind: string) => {
    const { cache_control: marker, ...rest } = value;
    const text = JSON.stringify(rest);
    hash.update(kind).update(text);
    // Base64 image data isn't billed by length; count a typical screenshot instead.
    chars += value.type === "image" ? 1_500 * CHARS_PER_TOKEN : text.length;
    if (!((kind === "tool_use" || kind === "tool_result") && kind === previousKind)) slot += 1;
    previousKind = kind;
    output.push({
      hash: hash.copy().digest("hex"),
      tokens: Math.round(chars / CHARS_PER_TOKEN),
      slot,
      ...(marker ? { ttlMs: (marker.ttl === "1h" ? 60 : 5) * 60_000 } : {}),
    });
  };
  for (const tool of body.tools ?? []) if (!tool.defer_loading) add(tool, "tool");
  for (const block of body.system ?? []) if (!block.text?.startsWith("x-anthropic-billing-header:")) add(block, "system");
  for (const message of body.messages ?? []) {
    const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    hash.update(JSON.stringify([message.role, message.output_config ?? null]));
    for (const block of content) {
      // A marker inside a tool result counts for the whole block.
      const nested = Array.isArray(block.content) ? block.content.findLast((child: Json) => child.cache_control) : undefined;
      add(nested && !block.cache_control ? { ...block, cache_control: nested.cache_control } : block, block.type);
    }
  }
  return output;
}

export class PromptCache {
  private readonly entries = new Map<string, { expires: number; ttlMs: number }>();

  /** What Anthropic would report for this request at `now` (milliseconds), and remember it. */
  request(body: Json, now: number): CacheUsage {
    const list = positions(body);
    const marked = list.flatMap((position, index) => (position.ttlMs ? [index] : []));
    if (marked.length > MAX_BREAKPOINTS) throw new Error(`${marked.length} cache breakpoints; Anthropic allows ${MAX_BREAKPOINTS}`);

    let hit = -1;
    for (const breakpoint of marked.toReversed()) {
      const oldest = list[breakpoint]!.slot - LOOKBACK;
      for (let index = breakpoint; index >= 0 && list[index]!.slot > oldest; index--) {
        const entry = this.entries.get(list[index]!.hash);
        if (entry && entry.expires > now) {
          hit = index;
          break;
        }
      }
      if (hit >= 0) break;
    }

    const usage: CacheUsage = { read: hit < 0 ? 0 : list[hit]!.tokens, write5m: 0, write1h: 0, uncached: 0, breakpoints: marked.length };
    let written = usage.read;
    for (const index of marked) {
      const { hash, tokens, ttlMs } = list[index]!;
      if (index > hit) {
        usage[ttlMs === 3_600_000 ? "write1h" : "write5m"] += tokens - written;
        written = tokens;
        this.entries.set(hash, { expires: now + ttlMs!, ttlMs: ttlMs! });
      }
    }
    // Every entry inside the prefix that was read is in use, so its lifetime starts again.
    for (let index = 0; index <= hit; index++) {
      const entry = this.entries.get(list[index]!.hash);
      if (entry && entry.expires > now) entry.expires = now + entry.ttlMs;
    }
    usage.uncached = (list.at(-1)?.tokens ?? 0) - written;
    return usage;
  }
}

/** A request's input in uncached input tokens. */
export function weighted(usage: CacheUsage): number {
  return usage.read * PRICE.read + usage.write5m * PRICE.write5m + usage.write1h * PRICE.write1h + usage.uncached * PRICE.uncached;
}
