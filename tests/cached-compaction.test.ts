import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { SessionManager, type SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { compactingEarlier } from "../src/auto-compact.ts";
import { CACHED_COMPACTION_ENV, IDLE_MIN_TOKENS_ENV, cachedSummary, registerCachedCompaction, summaryInstructions, whyNotCached } from "../src/cached-compaction.ts";
import { forgetRequest, lastRequest, refreshRequest, rememberRequest } from "../src/last-request.ts";
import { CLAUDE_CODE_MODELS } from "../src/model-catalog.ts";

const model = compactingEarlier(CLAUDE_CODE_MODELS).find(({ id }) => id === "claude-opus-5-6")!;
const usage = { input: 2, output: 5, cacheRead: 90_000, cacheWrite: 300, totalTokens: 90_307, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.05 } };
let clock = 1_000;
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: clock++ });
const assistant = (content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage => {
  const timestamp = clock++;
  return { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, usage, stopReason: "stop", responseId: `msg_${timestamp}`, timestamp, ...extra };
};
const say = (text: string, extra?: Partial<AssistantMessage>) => assistant([{ type: "text", text }], extra);

/** A session of a few turns whose last request was answered, and the event Pi sends to compact it. */
function session(t: TestContext) {
  const manager = SessionManager.inMemory();
  const sessionId = manager.getSessionId();
  t.after(() => forgetRequest(sessionId));
  const add = (message: Message) => manager.appendMessage(message as never);
  const prompt = { role: "system", content: "system prompt", timestamp: 0 } as Message;
  const read = assistant([{ type: "toolCall", id: "t1", name: "read", arguments: { path: "/src/a.ts" } }], { stopReason: "toolUse" });
  const sent: Message[] = [
    user("fix the bug"),
    read,
    { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "x".repeat(400) }], isError: false, timestamp: clock++ },
    say(`found it. ${"y".repeat(400)}`),
    user("now write the tests"),
  ];
  for (const message of sent) add(message);
  const answer = say("the tests are written");
  add(answer);
  const context = { messages: [prompt, ...sent] } as never;
  const options = { sessionId, reasoning: "high" as const, timeoutMs: 1_234 };
  rememberRequest({ model, context, options, answer, cachedAt: Date.now() });
  const event = (extra: Partial<SessionBeforeCompactEvent> = {}): SessionBeforeCompactEvent => {
    const branchEntries = manager.getBranch();
    // What Pi works out before it asks: here it keeps the last two messages.
    const preparation = {
      firstKeptEntryId: branchEntries.at(-2)!.id,
      messagesToSummarize: [user("fix the bug ".repeat(2_000))] as never[],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 90_307,
      fileOps: { read: new Set(["/src/a.ts"]), written: new Set<string>(), edited: new Set<string>() },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    };
    return { type: "session_before_compact", preparation, branchEntries, reason: "threshold", willRetry: false, signal: new AbortController().signal, ...extra };
  };
  return { manager, sessionId, sent: [prompt, ...sent], answer, options, event, add };
}

/** Stands in for a request: records it and answers. */
function replies(answer: AssistantMessage) {
  const calls: Array<{ messages: Message[]; options: Record<string, unknown> }> = [];
  const stream = ((_model: unknown, context: { messages: Message[] }, options: Record<string, unknown>) => {
    calls.push({ messages: context.messages, options });
    return { result: async () => answer };
  }) as never;
  return { calls, stream };
}

test("asks for the summary at the end of the last request, unchanged up to there", async (t) => {
  const { sessionId, sent, answer, options, event, add } = session(t);
  add({ ...user("!ls"), content: [{ type: "text", text: "look" }, { type: "image", data: "AAAA", mimeType: "image/png" }] } as Message);
  const { calls, stream } = replies(say("## Goal\nFix the bug"));
  const signal = new AbortController().signal;
  const compact = event({ customInstructions: "the tests", signal });
  const result = await cachedSummary(compact, lastRequest(sessionId)!, stream);
  assert.ok(typeof result === "object", String(result));

  const [{ messages, options: used }] = calls as [(typeof calls)[0]];
  assert.deepEqual(messages.slice(0, sent.length), sent);
  assert.deepEqual(messages[sent.length], answer);
  assert.deepEqual((messages[sent.length + 1]!.content as unknown[])[1], { type: "text", text: "[image]" });
  const instructions = (messages.at(-1)!.content as Array<{ text: string }>)[0]!.text;
  assert.match(instructions, /don't call any tool/u);
  assert.match(instructions, /Additional focus: the tests$/u);
  // Reads the live prefix on a one-shot process, with 5m write TTL for the summary tail and lowered effort.
  assert.deepEqual(used, { ...options, reasoning: "medium", cacheRetention: "short", signal, maxRetries: 0, disableContinuation: true });

  assert.equal(result.summary, "## Goal\nFix the bug\n\n<read-files>\n/src/a.ts\n</read-files>");
  assert.deepEqual(result.details, { readFiles: ["/src/a.ts"], modifiedFiles: [] });
  assert.equal(result.firstKeptEntryId, compact.preparation.firstKeptEntryId);
  assert.equal(result.tokensBefore, compact.preparation.tokensBefore);
  assert.equal(result.usage, usage);
});

test("says where the part that Pi keeps begins", async (t) => {
  const { sessionId, event } = session(t);
  const { calls, stream } = replies(say("summary"));
  const compact = event();
  await cachedSummary(compact, lastRequest(sessionId)!, stream);
  const asked = () => (calls.at(-1)!.messages.at(-1)!.content as Array<{ text: string }>)[0]!.text;
  assert.match(asked(), /It begins with the user message "now write the tests"\./u);
  // In the middle of a turn.
  for (const [entry, begins] of [[1, /with your read call \{"path":"\/src\/a\.ts"\}\./u], [3, /with your reply "found it\. y{190}…"\./u]] as const) {
    compact.preparation.firstKeptEntryId = compact.branchEntries[entry]!.id;
    await cachedSummary(compact, lastRequest(sessionId)!, stream);
    assert.match(asked(), begins);
  }
  assert.doesNotMatch(summaryInstructions(undefined, "  "), /most recent part|Additional focus/u);
});

test("leaves the summary to Pi when Claude's answer can't be one", async (t) => {
  const { sessionId, event } = session(t);
  const reason = (answer: AssistantMessage) => cachedSummary(event(), lastRequest(sessionId)!, replies(answer).stream);
  assert.equal(await reason(assistant([{ type: "text", text: "First" }, { type: "toolCall", id: "t2", name: "Read", arguments: {} }], { stopReason: "toolUse" })), "the request ended with toolUse");
  assert.equal(await reason(assistant([{ type: "toolCall", id: "t2", name: "Read", arguments: {} }])), "Claude called a tool");
  assert.equal(await reason(assistant([{ type: "thinking", thinking: "hm", thinkingSignature: "s" }])), "Claude returned no text");
  assert.equal(await reason(say("half a summ", { stopReason: "length" })), "the request ended with length");
  assert.equal(await reason(say("", { stopReason: "error", errorMessage: "529 overloaded" })), "the request ended with error: 529 overloaded");
});

test("leaves the summary to Pi when the cache can't be read", (t) => {
  const { sessionId, event, options } = session(t);
  const last = lastRequest(sessionId)!;
  const why = (extra: Partial<SessionBeforeCompactEvent> = {}, request: typeof last | undefined = last, current: unknown = model, later = 0) =>
    whyNotCached(event(extra), current as never, request, last.cachedAt + later);
  assert.equal(why(), undefined);
  assert.equal(why({ reason: "manual" }), undefined);
  assert.equal(why({ reason: "overflow" }), "the conversation is too long");
  assert.equal(whyNotCached(event(), model, undefined), "no request of this session to repeat");
  assert.equal(why({}, last, { ...model, id: "claude-opus-5-5" }), "the model changed");
  assert.equal(why({}, last, { ...model, provider: "anthropic" }), "the model changed");
  assert.equal(why({}, { ...last, answer: { ...last.answer, usage: { ...usage, cacheRead: 0, cacheWrite: 0 } } }), "the last request wasn't cached");

  const { preparation } = event();
  // 90,307 tokens from the cache cost as much as writing some 3,600.
  assert.equal(why({ preparation: { ...preparation, messagesToSummarize: [user("fix the bug ".repeat(500))] } }), "there is little to summarize");
  assert.equal(why({ preparation: { ...preparation, messagesToSummarize: [], turnPrefixMessages: preparation.messagesToSummarize } }), undefined);

  const long = { ...preparation, messagesToSummarize: [user("fix the bug ".repeat(20_000))] };
  assert.equal(why({ preparation: { ...long, tokensBefore: 450_000 } }), undefined, "the model's own window counts, not the one Pi compacts at");
  assert.equal(why({ preparation: { ...long, tokensBefore: 995_000 } }), "no room for a summary");

  const minute = 60_000;
  const restore = process.env.CLAUDE_CODE_PROMPT_CACHE_TTL;
  t.after(() => (restore === undefined ? delete process.env.CLAUDE_CODE_PROMPT_CACHE_TTL : (process.env.CLAUDE_CODE_PROMPT_CACHE_TTL = restore)));
  process.env.CLAUDE_CODE_PROMPT_CACHE_TTL = "1h";
  assert.equal(why({}, last, model, 58 * minute), undefined);
  assert.equal(why({}, last, model, 60 * minute), "the cache has probably expired");
  process.env.CLAUDE_CODE_PROMPT_CACHE_TTL = "5m";
  assert.equal(why({}, last, model, 3 * minute), undefined);
  assert.equal(why({}, last, model, 5 * minute), "the cache has probably expired");
  assert.equal(why({}, { ...last, options: { ...options, cacheRetention: "long" } }, model, 30 * minute), undefined);
  // Pi's cache warming read the entry since.
  refreshRequest(sessionId, last.cachedAt + 4 * minute);
  assert.equal(whyNotCached(event(), model, lastRequest(sessionId), last.cachedAt + 3 * minute), undefined);
});

test("doesn't repeat a request that the branch no longer continues", async (t) => {
  const { manager, sessionId, answer, event, add } = session(t);
  const last = lastRequest(sessionId)!;
  const changed = "the conversation changed since the last request";
  const { calls, stream } = replies(say("summary"));
  // As after /tree: another branch, without the last answer.
  const onBranch = event();
  const at = onBranch.branchEntries.findIndex((entry) => entry.type === "message" && entry.message === answer);
  assert.equal(await cachedSummary({ ...onBranch, branchEntries: onBranch.branchEntries.slice(0, at) }, last, stream), changed);
  // And after a compaction, whose summary took the place of what was sent.
  manager.appendCompaction("earlier", onBranch.preparation.firstKeptEntryId, 100);
  add(user("next"));
  assert.equal(await cachedSummary({ ...onBranch, branchEntries: manager.getBranch() }, last, stream), changed);
  assert.equal(calls.length, 0);
});

test("keeps the file lists of an earlier summary, also for Pi's own", async (t) => {
  const { manager, sessionId, event, add } = session(t);
  manager.appendCompaction("earlier", event().preparation.firstKeptEntryId, 100, { readFiles: ["/src/old.ts"], modifiedFiles: ["/src/changed.ts"] }, true);
  add(user("next"));
  add(say("done with the next thing"));
  add(user("and more"));
  add(say("done"));
  let handler: ((event: SessionBeforeCompactEvent, ctx: unknown) => Promise<unknown>) | undefined;
  registerCachedCompaction({ on: (name: string, fn: typeof handler) => name === "session_before_compact" && (handler = fn) } as never);
  const compact = event();
  // The last request is from before that compaction, so Pi summarizes itself.
  assert.equal(await handler!(compact, { model, sessionManager: { getSessionId: () => sessionId } }), undefined);
  assert.ok(compact.preparation.fileOps.read.has("/src/old.ts"));
  assert.ok(compact.preparation.fileOps.edited.has("/src/changed.ts"));
});

test("compacts a long conversation left idle in the terminal, only from the cache", async (t) => {
  const { sessionId, event } = session(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  t.after(() => delete process.env[IDLE_MIN_TOKENS_ENV]);
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  let compaction: { enabled: boolean } | undefined;
  registerCachedCompaction({ on: (name: string, fn: never) => handlers.set(name, fn), getSettings: () => ({ compaction }) } as never);
  /** How many compactions start when the session is left alone for `minutes`. */
  const leave = (extra: Record<string, unknown> = {}, minutes = 54) => {
    const started: Array<{ onError: (error: Error) => void }> = [];
    refreshRequest(sessionId, Date.now());
    const ctx = {
      mode: "tui", model, cwd: tmpdir(), sessionManager: { getSessionId: () => sessionId }, isIdle: () => true,
      getContextUsage: () => ({ tokens: 200_000 }), compact: (options: (typeof started)[number]) => started.push(options), ...extra,
    };
    handlers.get("agent_settled")!({}, ctx);
    t.mock.timers.tick(minutes * 60_000);
    return { started, ctx };
  };
  assert.equal(leave({}, 53).started.length, 0);
  assert.equal(leave({ mode: "rpc" }).started.length, 0);
  assert.equal(leave({ isIdle: () => false }).started.length, 0);
  assert.equal(leave({ model: { ...model, id: "claude-opus-5-5" } }).started.length, 0);
  assert.equal(leave({ getContextUsage: () => ({ tokens: 199_999 }) }).started.length, 0);
  compaction = { enabled: false };
  assert.equal(leave().started.length, 0);
  compaction = undefined;
  process.env[IDLE_MIN_TOKENS_ENV] = "150000";
  assert.equal(leave({ getContextUsage: () => ({ tokens: 150_000 }) }).started.length, 1);
  const cwd = mkdtempSync(join(tmpdir(), "pi-claude-code-idle-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, ".claude"));
  writeFileSync(join(cwd, ".claude", "settings.json"), '{"idleCompaction": false}');
  assert.equal(leave({ cwd }).started.length, 0);

  // If the cache can't be read after all, nothing is summarized. Asked for, Pi would do it, and
  // it still does when its own prompt costs less.
  const { started, ctx } = leave();
  assert.equal(started.length, 1);
  const short = event();
  short.preparation.messagesToSummarize = [user("short") as never];
  assert.equal(await handlers.get("session_before_compact")!(short, ctx), undefined);
  assert.deepEqual(await handlers.get("session_before_compact")!(event({ reason: "overflow" }), ctx), { cancel: true });
  started[0]!.onError(new Error("Compaction cancelled"));
  assert.equal(await handlers.get("session_before_compact")!(event({ reason: "overflow" }), ctx), undefined);
});

test("stays out of other providers' compactions, when turned off, and when cancelled", async (t) => {
  const { sessionId, event } = session(t);
  t.after(() => delete process.env[CACHED_COMPACTION_ENV]);
  const handlers = new Map<string, (event: SessionBeforeCompactEvent, ctx: unknown) => Promise<unknown>>();
  registerCachedCompaction({ on: (name: string, fn: never) => handlers.set(name, fn) } as never);
  const run = (compact: SessionBeforeCompactEvent, current: unknown = model) =>
    handlers.get("session_before_compact")!(compact, { model: current, sessionManager: { getSessionId: () => sessionId } });
  assert.equal(await run(event(), { ...model, provider: "anthropic" }), undefined);
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await run(event({ signal: aborted.signal, reason: "overflow" })), { cancel: true });
  process.env[CACHED_COMPACTION_ENV] = "0";
  assert.equal(await run(event()), undefined);
  handlers.get("session_shutdown")!({} as never, { sessionManager: { getSessionId: () => sessionId } });
  assert.equal(lastRequest(sessionId), undefined);
});
