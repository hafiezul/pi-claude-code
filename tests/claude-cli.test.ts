import assert from "node:assert/strict";
import * as http from "node:http";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  cachedClaudeProcessCount,
  captureProcess,
  closeClaudeProcesses,
  discoverClaudeModels,
  getClaudeStatus,
  addMissingClaudeTools,
  rewriteInitialRequest,
  runClaudeRequest,
  withoutReplayedThinking,
} from "../src/claude-cli.ts";
import type { CacheRetention } from "../src/cache-retention.ts";
import { rememberBilling } from "../src/cache-retention.ts";
import type { NativeFrame } from "../src/native-types.ts";
import { createClaudeCodeProvider } from "../src/provider.ts";
import { prepareFrames } from "../src/transcript.ts";

import { PromptCache } from "../bench/prompt-cache.ts";

type Block = Record<string, unknown>;
type WireMessage = { role: string; content: unknown };

const text = (value: string): Block => ({ type: "text", text: value });
const memory = "<system-reminder>[MEMORY.md contents]</system-reminder>";
const account = "<system-reminder># userEmail\nuser@example.com</system-reminder>";

/** Canonical frames for the non-system messages of a wire request without reminders. */
function framesFor(messages: WireMessage[]): NativeFrame[] {
  return messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      type: message.role as "user" | "assistant",
      message: { role: message.role as "user" | "assistant", content: structuredClone(message.content) as unknown[] },
    }));
}

function rewrite(
  wire: WireMessage[],
  frames: NativeFrame[],
  initialSystemMessages?: unknown[],
  injections?: Parameters<typeof rewriteInitialRequest>[3],
): WireMessage[] {
  const body = Buffer.from(JSON.stringify({ messages: wire }));
  return (JSON.parse(rewriteInitialRequest(body, frames, initialSystemMessages, injections).toString("utf8")) as {
    messages: WireMessage[];
  }).messages;
}

const withoutMarkers = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, child) => (key === "cache_control" ? undefined : child)));

/** Every `cache_control` key anywhere in a request. */
const countMarkers = (value: unknown): number =>
  Array.isArray(value)
    ? value.reduce((sum: number, child) => sum + countMarkers(child), 0)
    : value && typeof value === "object"
      ? Object.entries(value).reduce(
          (sum: number, [key, child]) => sum + (key === "cache_control" ? 1 : countMarkers(child)),
          0,
        )
      : 0;

/** Indexes of the messages whose content carries a marker. */
const markedMessages = (messages: WireMessage[]): number[] =>
  messages.flatMap((message, index) => (countMarkers(message.content) > 0 ? [index] : []));

const lastBlockMarker = (message: WireMessage | undefined): unknown => (message?.content as Block[]).at(-1)?.cache_control;

test("captures output that arrives after the process exited", { skip: process.platform === "win32" }, async () => {
  // A login check whose output was still unread counted as logged out.
  const env = { PATH: process.env.PATH! };
  const late = await captureProcess("/bin/sh", ["-c", "(sleep 0.2; echo late) & exit 0"], env);
  assert.deepEqual(late, { code: 0, stdout: "late\n", stderr: "" });
  // Something it left running holds the pipes open.
  const started = Date.now();
  const held = await captureProcess("/bin/sh", ["-c", "echo now; sleep 8 & exit 0"], env);
  assert.equal(held.stdout, "now\n");
  assert.ok(Date.now() - started < 5_000);
});

test("sends the first request without a snapshot as the next one repeats it", () => {
  // After compaction, or when a session moves over from another provider.
  const history = [
    { role: "user", content: [text("summary")] },
    { role: "assistant", content: [text("kept reply")] },
    { role: "user", content: [text("question")] },
  ];
  const wire = (messages: WireMessage[]): WireMessage[] => [
    messages[0]!,
    { role: "system", content: [text("environment")] },
    ...messages.slice(1),
    { role: "system", content: [text("date")] },
  ];
  const first = rewrite(wire(history), framesFor(history));
  const snapshot = [
    { role: "system", content: [text("environment")] },
    { role: "system", content: [text("date")] },
  ];
  const longer = [...history, { role: "assistant", content: [text("answer")] }, { role: "user", content: [text("more")] }];
  const second = rewrite(wire(longer), framesFor(longer), snapshot);
  assert.deepEqual(withoutMarkers(second.slice(0, first.length)), withoutMarkers(first));
  assert.deepEqual(first.map((message) => message.role), ["user", "system", "system", "assistant", "user"]);
});

test("stabilizes Claude Code's native replay reminders and cache breakpoint", () => {
  const initialSystemMessages = [
    {
      role: "system",
      content: [
        {
          type: "text",
          text: "environment reminder\ndate reminder",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
    },
  ];
  const canonical = [
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [text("first reply")] },
    { role: "user", content: [text("follow up")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "old result" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "current result" }] },
  ];
  const current = [
    { role: "user", content: [text("changed reminder"), text("inspect")] },
    { role: "system", content: "environment reminder" },
    { role: "assistant", content: [text("first reply")] },
    { role: "user", content: [text(account), text("follow up")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "old result" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: `current result\n${account}` }] },
    {
      role: "system",
      content: [{ type: "text", text: "date reminder", cache_control: { type: "ephemeral", ttl: "1h" } }],
    },
  ];

  const rewritten = rewrite(current, framesFor(canonical), initialSystemMessages);
  assert.equal(rewritten.length, 8);
  assert.equal(((rewritten[1]?.content as Block[])[0]?.text as string), "environment reminder\ndate reminder");
  assert.equal((rewritten[1]?.content as Block[])[0]?.cache_control, undefined);
  assert.deepEqual(
    withoutMarkers(rewritten.filter((message) => message.role !== "system")),
    withoutMarkers(canonical),
  );
  assert.deepEqual((rewritten[5]?.content as Block[]).at(-1)?.cache_control, { type: "ephemeral", ttl: "1h" });
  assert.deepEqual((rewritten.at(-1)?.content as Block[]).at(-1)?.cache_control, { type: "ephemeral", ttl: "1h" });
});

test("keeps the prefix stable when the date reminder sits mid-history", () => {
  const environment = { role: "system", content: "environment reminder\nToday's date is 2026-11-08." };
  const date = { role: "system", content: "Today's date is 2026-11-08." };
  const inspect = { role: "user", content: [text("inspect")] };
  const call = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] };
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "result" }] };
  const reply = { role: "assistant", content: [text("done")] };
  const thanks = { role: "user", content: [text("thanks")] };
  const ok = { role: "assistant", content: [text("ok")] };
  const next = { role: "user", content: [text("next")] };

  // Claude Code appended the date after the tool result, and the process kept it there.
  const first = rewrite(
    [inspect, environment, call, result, date, reply, thanks],
    framesFor([inspect, call, result, reply, thanks]),
    [environment],
  );
  // A later fresh replay of the same history has no date at that position.
  const second = rewrite(
    [inspect, environment, call, result, reply, thanks, ok, next],
    framesFor([inspect, call, result, reply, thanks, ok, next]),
    [environment],
  );

  assert.deepEqual(withoutMarkers(second.slice(0, first.length)), withoutMarkers(first));
});

test("strips reminders when the first user message carries none (issue #27)", () => {
  const canonical = [
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [text("first reply")] },
    { role: "user", content: [text("follow up")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "result" }] },
  ];
  const wire = [
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [text("first reply")] },
    { role: "user", content: [text(memory), text(account), text("follow up")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `result\n${memory}${account}` }] },
  ];
  // No captured system messages: stripping must not depend on them.
  assert.deepEqual(rewrite(wire, framesFor(canonical)), canonical);
  assert.deepEqual(
    withoutMarkers(
      rewrite(wire, framesFor(canonical), [{ role: "system", content: "environment reminder" }]).filter(
        (message) => message.role !== "system",
      ),
    ),
    canonical,
  );
});

test("accepts a string first user message from a slash-like prompt", () => {
  const prompt = "/tmp/photo.jpg what is this?";
  const canonical = [
    { role: "user", content: [text(prompt)] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "result" }] },
  ];
  const wire = [{ role: "user", content: prompt }, ...canonical.slice(1)];
  assert.deepEqual(withoutMarkers(rewrite(wire, framesFor(canonical))), canonical);
});

test("strips reminder tails from tool results whatever their separator or subset", () => {
  const canonicalResult = { type: "tool_result", tool_use_id: "t1", content: "result" };
  const frames = framesFor([
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [canonicalResult] },
  ]);
  for (const tail of [
    `\n${memory}\n${account}`,
    `\n\n${memory}\n\n${account}`,
    `\n\n${account}`,
    `\n${account}`,
    account,
  ]) {
    const rewritten = rewrite(
      [
        { role: "user", content: [text("inspect")] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `result${tail}` }] },
      ],
      frames,
    );
    assert.deepEqual((rewritten[2]?.content as Block[])[0]?.content, "result", JSON.stringify(tail));
  }
});

test("strips reminder blocks from text-array tool results and keeps Claude Code's images", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "original" } };
  const resized = { type: "image", source: { type: "base64", media_type: "image/png", data: "resized" } };
  const note = text("[Image: original 4000x4000, displayed at 2000x2000. Multiply coordinates by 2.00 to map to original image.]");
  const frames = framesFor([
    { role: "user", content: [text("look"), image] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [text("result"), image] }] },
  ]);
  const rewritten = rewrite(
    [
      { role: "user", content: [text(memory), text("look"), resized, note] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: [text("result"), image, text(`\n${account}`)] },
          text(memory),
        ],
      },
    ],
    frames,
  );
  assert.deepEqual(rewritten[0]?.content, [text("look"), resized, note]);
  assert.deepEqual(rewritten[2]?.content, [
    { type: "tool_result", tool_use_id: "t1", content: [text("result"), image] },
  ]);
});

// Claude Code 2.1.355 ends a text block with a newline when it puts another after it, and adds its
// own image notes at the end of a user message. A reminder in the note's block and a Claude Code
// note ahead of Pi's were not seen on the wire; they are covered in case a version sends them.
test("keeps image notes from Pi and from Claude Code once each, in order", () => {
  const image = (data: string): Block => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
  const note = (from: string, to: string) =>
    text(`[Image: original ${from}, displayed at ${to}. Multiply coordinates by 2.00 to map to original image.]`);
  const newline = (block: Block) => text(`${block.text}\n`);
  const small = image("small");
  const large = image("large");
  const resized = image("resized");
  const pi = note("780x4000", "390x2000");
  const piLarge = note("6000x6000", "3000x3000");
  const native = note("3000x3000", "1500x1500");

  const cases: Array<{ name: string; canonical: Block[]; wire: Block[]; expected?: Block[] }> = [
    { name: "Pi's note", canonical: [text("result"), small, pi], wire: [text("result"), small, pi] },
    {
      name: "Pi's note, then a reminder",
      canonical: [text("result"), small, pi],
      wire: [text("result"), small, newline(pi), text(account)],
    },
    {
      name: "Pi's note with a reminder in the same block",
      canonical: [text("result"), small, pi],
      wire: [text("result"), small, text(`${pi.text}\n\n${account}`)],
    },
    {
      name: "Pi's note, then Claude Code's",
      canonical: [text("look"), large, piLarge],
      wire: [text(memory), text("look"), resized, newline(piLarge), native],
      expected: [text("look"), resized, piLarge, native],
    },
    {
      name: "Claude Code's note, then Pi's",
      canonical: [text("look"), large, piLarge],
      wire: [text("look"), resized, native, newline(piLarge), text(account)],
      expected: [text("look"), resized, native, piLarge],
    },
    {
      name: "several images with Pi's notes",
      canonical: [small, pi, small, pi, large, piLarge, text("tail")],
      wire: [small, pi, small, pi, large, piLarge, newline(text("tail")), text(account)],
    },
    {
      name: "several images with notes from both",
      canonical: [large, piLarge, large, text("after")],
      wire: [text(memory), resized, piLarge, resized, newline(text("after")), native, native],
      expected: [resized, piLarge, resized, text("after"), native, native],
    },
    {
      name: "Claude Code's note behind a reminder",
      canonical: [text("look"), large],
      wire: [text("look"), resized, text(account), native],
      expected: [text("look"), resized, native],
    },
    {
      name: "Claude Code's note, then a reminder",
      canonical: [text("look"), large],
      wire: [text("look"), resized, newline(native), text(account)],
      expected: [text("look"), resized, native],
    },
    {
      name: "a note the user typed, without an image",
      canonical: [text("what is this?"), pi],
      wire: [text(memory), newline(text("what is this?")), pi],
    },
  ];
  for (const { name, canonical, wire, expected = canonical } of cases) {
    const user = rewrite([{ role: "user", content: wire }], framesFor([{ role: "user", content: canonical }]));
    assert.deepEqual(user[0]?.content, expected, `${name}, in a user message`);

    const turn = (content: Block[]): WireMessage[] => [
      { role: "user", content: [text("inspect")] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content }] },
    ];
    const tool = rewrite(turn(wire), framesFor(turn(canonical)));
    assert.deepEqual(tool, turn(expected), `${name}, in a tool result`);
  }
});

test("keeps replaying a long session after Claude Code removes images to fit its limits", () => {
  // Recorded from Claude Code 2.1.357 with about 70 MB of images.
  const note =
    "[media removed: request limit. You have already seen this, and what you concluded from it still stands. " +
    "It made room for newer images and documents. Re-reading pushes out others and re-sends everything, so don't re-read them all.]";
  const removed = text(note);
  const removedByUser = text(`<system-reminder>\n${note}\n</system-reminder>`);
  const image = (data: string): Block => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });

  const cases: Array<{ name: string; canonical: Block[]; wire: Block[]; expected: Block[] }> = [
    {
      name: "all removed",
      canonical: [text("shot"), image("1"), text("mid"), image("2"), text("after")],
      wire: [text("shot"), removed, text("mid"), removed, text("after")],
      expected: [text("shot"), removed, text("mid"), removed, text("after")],
    },
    {
      name: "the first removed",
      canonical: [text("shot"), image("1"), image("2"), text("after")],
      wire: [text("shot"), removed, image("2"), text("after"), text(account)],
      expected: [text("shot"), removed, image("2"), text("after")],
    },
    {
      name: "one after a kept one removed",
      canonical: [image("1"), text("mid"), image("2")],
      wire: [image("1"), text("mid"), removed],
      expected: [image("1"), text("mid"), removed],
    },
    {
      name: "only images",
      canonical: [image("1")],
      wire: [text(memory), removedByUser],
      expected: [removedByUser],
    },
    {
      name: "the user's own images",
      canonical: [text("look"), image("1"), text("end")],
      wire: [text("look"), removedByUser, text("end")],
      expected: [text("look"), removedByUser, text("end")],
    },
    {
      name: "removed without a note, as upstream reported for 2.1.325",
      canonical: [image("1"), text("compare these"), image("2")],
      wire: [text(memory), text("compare these"), image("2")],
      expected: [text("compare these"), image("2")],
    },
  ];
  for (const { name, canonical, wire, expected } of cases) {
    const user = rewrite([{ role: "user", content: wire }], framesFor([{ role: "user", content: canonical }]));
    assert.deepEqual(user[0]?.content, expected, `${name}, in a user message`);

    const turn = (content: Block[]): WireMessage[] => [
      { role: "user", content: [text("inspect")] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content }] },
    ];
    assert.deepEqual(rewrite(turn(wire), framesFor(turn(canonical))), turn(expected), `${name}, in a tool result`);
  }

  // Any other block that is missing still fails the turn.
  assert.throws(
    () => rewrite([{ role: "user", content: [removed] }], framesFor([{ role: "user", content: [image("1"), text("lost")] }])),
    /lost a text block/,
  );
});

test("keeps user-authored reminder-like text and ordinary output unchanged", () => {
  const canonical = [
    { role: "user", content: [text("<system-reminder>mine</system-reminder>"), text("inspect")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t1", content: `file says\n${account}`, is_error: false },
        text("<system-reminder>also mine</system-reminder>"),
      ],
    },
  ];
  const wire = structuredClone(canonical);
  (wire[2]!.content as Block[])[0]!.content = `file says\n${account}\n${memory}`;
  assert.deepEqual(rewrite(wire, framesFor(canonical)), canonical);
  assert.deepEqual(rewrite(structuredClone(canonical), framesFor(canonical)), canonical);
});

test("moves a breakpoint on a dropped reminder to the canonical tail", () => {
  const marker = { type: "ephemeral" };
  const rewritten = rewrite(
    [{ role: "user", content: [text("inspect"), { ...text(memory), cache_control: marker }] }],
    framesFor([{ role: "user", content: [text("inspect")] }]),
  );
  assert.deepEqual(rewritten[0]?.content, [{ ...text("inspect"), cache_control: marker }]);
});

test("refuses requests that do not line up with Pi's history", () => {
  const frames = framesFor([
    { role: "user", content: [text("inspect")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "result" }] },
  ]);
  assert.throws(() => rewrite([{ role: "user", content: [text("inspect")] }], frames), /1 user messages where Pi's history has 2/);
  assert.throws(
    () =>
      rewrite(
        [
          { role: "user", content: [text("inspect")] },
          { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "other", content: "result" }] },
        ],
        frames,
      ),
    /lost a tool_result block in user message 1/,
  );
});

test("accepts a request from which Claude Code dropped blank user text", () => {
  // An extension notification, then the empty user message that woke the agent.
  const frames = prepareFrames([
    { role: "user", content: [{ type: "text", text: "process exited" }], timestamp: 1 },
    { role: "user", content: [{ type: "text", text: "" }], timestamp: 1 },
  ]);
  const wire = [{ role: "user", content: [text("process exited")] }];
  assert.deepEqual(rewrite(wire, frames), wire);
});

test("injects native system history at assistant boundaries", () => {
  const body = {
    system: [
      { type: "text", text: "identity", cache_control: { type: "ephemeral", ttl: "1h" } },
      { type: "text", text: "prompt", cache_control: { type: "ephemeral", ttl: "1h" } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "system", content: [{ type: "text", text: "environment" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "second" }] },
      { role: "system", content: [{ type: "text", text: "token reminder" }] },
    ],
  };
  const rewritten = JSON.parse(
    rewriteInitialRequest(Buffer.from(JSON.stringify(body)), framesFor(body.messages), undefined, [
      {
        beforeAssistant: 0,
        content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "mcp__pi__beta" } }],
      },
      {
        beforeAssistant: null,
        content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "mcp__pi__alpha" } }],
      },
    ]).toString("utf8"),
  ) as typeof body;

  // Without a snapshot the trailing reminder already goes beside the environment, where
  // the snapshot taken from this request puts it next time.
  assert.deepEqual(rewritten.messages.map((message) => message.role), [
    "user",
    "system",
    "system",
    "system",
    "assistant",
    "user",
    "system",
  ]);
  assert.equal(
    ((rewritten.messages[3]?.content as Array<Record<string, unknown>>)[0] as Record<string, unknown>).type,
    "tool_addition",
  );
  assert.equal(
    ((rewritten.messages.at(-1)?.content as Array<Record<string, unknown>>)[0] as Record<string, unknown>).type,
    "tool_removal",
  );
  assert.equal((rewritten.system[0] as Record<string, unknown>).cache_control, undefined);
  assert.deepEqual((rewritten.system[1] as Record<string, unknown>).cache_control, { type: "ephemeral", ttl: "1h" });
  assert.deepEqual(
    (rewritten.messages.at(-1)?.content as Array<Record<string, unknown>>).at(-1)?.cache_control,
    { type: "ephemeral", ttl: "1h" },
  );
});

test("keeps one breakpoint in a pre-marked multi-block final message (issue #10)", () => {
  // Shape Claude Code sends for Fable after a tool result: a trailing system
  // message whose first block is already marked.
  const marker = { type: "ephemeral", ttl: "1h" };
  const body = {
    system: [
      { type: "text", text: "billing" },
      { type: "text", text: "identity", cache_control: marker },
      { type: "text", text: "prompt", cache_control: marker },
    ],
    tools: [{ name: "mcp__pi__bash", input_schema: { type: "object" }, cache_control: marker }],
    messages: [
      { role: "user", content: [{ type: "text", text: "run it" }] },
      { role: "system", content: "environment" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__pi__bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "hi" }] },
      {
        role: "system",
        content: [
          { type: "text", text: "date reminder", cache_control: marker },
          { type: "text", text: "parallel tool nudge" },
        ],
      },
    ],
  };
  const rewritten = JSON.parse(
    rewriteInitialRequest(
      Buffer.from(JSON.stringify(body)),
      framesFor(body.messages),
      [{ role: "system", content: [{ type: "text", text: "environment", cache_control: marker }] }],
      [],
    ).toString("utf8"),
  );
  assert.ok(countMarkers(rewritten) <= 4, `found ${countMarkers(rewritten)} cache_control markers`);
  const final = rewritten.messages.at(-1).content as Array<Record<string, unknown>>;
  assert.equal(final[0]?.cache_control, undefined);
  assert.deepEqual(final.at(-1)?.cache_control, { type: "ephemeral", ttl: "1h" });
});

// Claude Code marks its own last message, here the last user message. A Pi system
// update injected after it (a CLAUDE.md edit, a tool change) used to
// leave that marker beside the new tail's: five breakpoints, which Anthropic rejects.
// Claude Code marks its system prompt and last message with a 1-hour TTL on a subscription.
// The relay keeps that unless Pi's retention asks for another.
const nativeMarker = { type: "ephemeral", ttl: "1h" };
const shortMarker = { type: "ephemeral" };
const claudeSystem = () => [
  { type: "text", text: "billing" },
  { type: "text", text: "identity", cache_control: nativeMarker },
  { type: "text", text: "prompt", cache_control: nativeMarker },
];
const piTools = () => [
  { name: "mcp__pi__bash", input_schema: { type: "object" }, cache_control: nativeMarker },
  { name: "mcp__pi__deferred", input_schema: { type: "object" }, defer_loading: true },
];
const environment = () => [{ role: "system", content: [{ type: "text", text: "environment", cache_control: nativeMarker }] }];
const projectUpdate = [{ beforeAssistant: null, content: [{ type: "text", text: "<project_context> updated" }] }];
type RewrittenRequest = { system: Block[]; tools: Block[]; messages: WireMessage[] };
/** Pi's frames carry no markers: by default they are the wire messages without them. */
const rewriteRequest = (
  body: { system?: unknown; tools?: unknown; messages: WireMessage[] },
  initialSystemMessages?: unknown[],
  injections?: Parameters<typeof rewriteInitialRequest>[3],
  canonical = withoutMarkers(body.messages) as WireMessage[],
  cacheRetention?: CacheRetention,
  sessionPrompt?: string,
): RewrittenRequest =>
  JSON.parse(
    rewriteInitialRequest(
      Buffer.from(JSON.stringify(body)),
      framesFor(canonical),
      initialSystemMessages,
      injections,
      undefined,
      undefined,
      false,
      cacheRetention,
      sessionPrompt,
    ).toString("utf8"),
  );

test("keeps four breakpoints when a system update follows a marked user after several queries", () => {
  const rewritten = rewriteRequest(
    {
      system: claudeSystem(),
      tools: piTools(),
      messages: [
        { role: "user", content: [text("first")] },
        { role: "system", content: [text("environment")] },
        { role: "assistant", content: [text("answer")] },
        { role: "user", content: [text("second")] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__pi__bash", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "hi" }, { ...text(memory), cache_control: nativeMarker }] },
      ],
    },
    environment(),
    projectUpdate,
    [
      { role: "user", content: [text("first")] },
      { role: "assistant", content: [text("answer")] },
      { role: "user", content: [text("second")] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__pi__bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "hi" }] },
    ],
  );

  assert.deepEqual(rewritten.messages.map((message) => message.role), ["user", "system", "assistant", "user", "assistant", "user", "system"]);
  assert.equal(countMarkers(rewritten), 4);
  assert.equal(countMarkers(rewritten.tools), 1);
  assert.deepEqual(rewritten.system.map((block) => block.cache_control), [undefined, undefined, nativeMarker]);
  // The previous query boundary and the new tail; not the stale marker on the last user.
  assert.deepEqual(markedMessages(rewritten.messages), [3, 6]);
  assert.deepEqual(lastBlockMarker(rewritten.messages[3]), nativeMarker);
  assert.deepEqual(lastBlockMarker(rewritten.messages[6]), nativeMarker);
});

test("keeps four breakpoints when a system update follows a marked user on the second query", () => {
  const rewritten = rewriteRequest(
    {
      system: claudeSystem(),
      tools: piTools(),
      messages: [
        { role: "user", content: [text("first")] },
        { role: "system", content: [text("environment")] },
        { role: "assistant", content: [text("answer")] },
        { role: "user", content: [text("second"), { ...text(memory), cache_control: nativeMarker }] },
      ],
    },
    environment(),
    projectUpdate,
    [
      { role: "user", content: [text("first")] },
      { role: "assistant", content: [text("answer")] },
      { role: "user", content: [text("second")] },
    ],
  );

  assert.deepEqual(rewritten.messages.map((message) => message.role), ["user", "system", "assistant", "user", "system"]);
  assert.equal(countMarkers(rewritten), 4);
  assert.equal(countMarkers(rewritten.tools), 1);
  assert.equal(countMarkers(rewritten.system), 1);
  // The environment marker stays where earlier requests wrote the cache; the tail moves.
  assert.deepEqual(markedMessages(rewritten.messages), [1, 4]);
  assert.deepEqual(rewritten.messages[1]?.content, [{ ...text("environment"), cache_control: nativeMarker }]);
  assert.deepEqual(rewritten.messages[3]?.content, [text("second")]);
  assert.deepEqual(lastBlockMarker(rewritten.messages[4]), nativeMarker);
});

test("fits a trailing Claude Code system message into the breakpoints Claude Code's system prompt leaves", () => {
  const nudge = () => ({ role: "system", content: [{ ...text("todo nudge"), cache_control: nativeMarker }] });
  const second = [
    { role: "user", content: [text("first")] },
    { role: "system", content: [text("environment")] },
    { role: "assistant", content: [text("answer")] },
    { role: "user", content: [{ ...text("second"), cache_control: nativeMarker }] },
    nudge(),
  ];
  const third = [
    ...second.slice(0, 3),
    { role: "user", content: [text("second")] },
    { role: "assistant", content: [{ ...text("another answer"), cache_control: nativeMarker }] },
    { role: "user", content: [{ ...text("third"), cache_control: nativeMarker }] },
    nudge(),
  ];

  // No native transcript: Claude Code's tools and both system-prompt markers stay.
  const early = rewriteRequest({ system: claudeSystem(), messages: second }, environment());
  assert.equal(countMarkers(early), 4);
  assert.equal(countMarkers(early.system), 2);
  assert.deepEqual(markedMessages(early.messages), [1, 4]);

  const later = rewriteRequest({ system: claudeSystem(), messages: third }, environment());
  assert.equal(countMarkers(later), 4);
  assert.deepEqual(markedMessages(later.messages), [3, 6]);
  assert.deepEqual(lastBlockMarker(later.messages[6]), nativeMarker);

  // A marked tool leaves room only for the tail.
  const tight = rewriteRequest({ system: claudeSystem(), tools: piTools(), messages: third }, environment());
  assert.equal(countMarkers(tight), 4);
  assert.deepEqual(markedMessages(tight.messages), [6]);
});

test("clears stray message markers without touching tool inputs", () => {
  const input = { path: "a", cache_control: "a tool argument" };
  const messages: WireMessage[] = [
    { role: "user", content: [{ ...text("first"), cache_control: nativeMarker }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__pi__bash", input }] },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: [{ ...text("one"), cache_control: nativeMarker }] }],
    },
    { role: "assistant", content: [{ ...text("answer"), cache_control: nativeMarker }] },
    { role: "user", content: [{ ...text("next"), cache_control: nativeMarker }] },
  ];
  // Marked frames too, so markers survive restoreCanonicalUserContent, even in tool results.
  const rewritten = rewriteRequest(
    { system: claudeSystem(), tools: piTools(), messages },
    undefined,
    projectUpdate,
    structuredClone(messages),
  );

  assert.deepEqual(rewritten.messages[1]?.content, [{ type: "tool_use", id: "t1", name: "mcp__pi__bash", input }]);
  assert.equal(countMarkers(rewritten) - 1, 4);
  assert.deepEqual(markedMessages(rewritten.messages), [1, 2, 5]);
  assert.deepEqual(lastBlockMarker(rewritten.messages[2]), nativeMarker);
  assert.deepEqual(lastBlockMarker(rewritten.messages[5]), nativeMarker);
});

test("keeps Claude Code's own message markers where the breakpoints allow", () => {
  // Without a marked tool there is room for a third message marker: the one Claude
  // Code put on its last user stays, so requests that fit go out unchanged.
  const second = rewriteRequest(
    {
      system: claudeSystem(),
      tools: withoutMarkers(piTools()),
      messages: [
        { role: "user", content: [text("first")] },
        { role: "system", content: [text("environment")] },
        { role: "assistant", content: [text("answer")] },
        { role: "user", content: [text("second"), { ...text(memory), cache_control: nativeMarker }] },
      ],
    },
    environment(),
    projectUpdate,
    [
      { role: "user", content: [text("first")] },
      { role: "assistant", content: [text("answer")] },
      { role: "user", content: [text("second")] },
    ],
  );
  assert.equal(countMarkers(second), 4);
  assert.deepEqual(markedMessages(second.messages), [1, 3, 4]);
  assert.deepEqual(lastBlockMarker(second.messages[3]), nativeMarker);

  const several = rewriteRequest(
    {
      system: claudeSystem(),
      tools: withoutMarkers(piTools()),
      messages: [
        { role: "user", content: [text("first")] },
        { role: "system", content: [text("environment")] },
        { role: "assistant", content: [text("answer")] },
        { role: "user", content: [text("second")] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__pi__bash", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "hi" }, { ...text(memory), cache_control: nativeMarker }] },
      ],
    },
    environment(),
    projectUpdate,
    [
      { role: "user", content: [text("first")] },
      { role: "assistant", content: [text("answer")] },
      { role: "user", content: [text("second")] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__pi__bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "hi" }] },
    ],
  );
  assert.equal(countMarkers(several), 4);
  assert.deepEqual(markedMessages(several.messages), [3, 5, 6]);
});

/** Every block-level marker in a request, leaving out tool inputs (a tool's own argument). */
const blockMarkers = (value: unknown): unknown[] =>
  Array.isArray(value)
    ? value.flatMap(blockMarkers)
    : value && typeof value === "object"
      ? Object.entries(value).flatMap(([key, child]) =>
          key === "cache_control" ? [child] : key === "input" ? [] : blockMarkers(child),
        )
      : [];

test("sends every cache marker with Pi's retention and never touches tool inputs", () => {
  const input = { path: "a", cache_control: nativeMarker };
  const toolUse = { type: "tool_use", id: "t1", name: "mcp__pi__bash", input };
  const scenarios: Array<{
    label: string;
    messages: WireMessage[];
    canonical: WireMessage[];
    initial?: unknown[];
    injections?: typeof projectUpdate;
  }> = [
    {
      // Turn 1: no snapshot or injection. Claude Code's own 1-hour markers go through
      // at their places, with Pi's TTL.
      label: "first turn",
      messages: [
        { role: "user", content: [text("first"), { ...text(memory), cache_control: nativeMarker }] },
        { role: "system", content: [{ ...text("environment"), cache_control: nativeMarker }] },
      ],
      canonical: [{ role: "user", content: [text("first")] }],
    },
    {
      // A later turn: the snapshot of the first system message, Pi's injections, and
      // markers in replayed messages and tool results.
      label: "replay",
      messages: [
        { role: "user", content: [text("first"), { ...text(memory), cache_control: nativeMarker }] },
        { role: "system", content: [text("environment")] },
        { role: "assistant", content: [{ ...toolUse }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: [{ ...text("one"), cache_control: nativeMarker }] },
          ],
        },
        { role: "assistant", content: [{ ...text("answer"), cache_control: nativeMarker }] },
        { role: "user", content: [{ ...text("next"), cache_control: nativeMarker }] },
      ],
      canonical: [
        { role: "user", content: [text("first")] },
        { role: "assistant", content: [{ ...toolUse }] },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: [{ ...text("one"), cache_control: nativeMarker }] }],
        },
        { role: "assistant", content: [text("answer")] },
        { role: "user", content: [text("next")] },
      ],
      initial: environment(),
      injections: projectUpdate,
    },
  ];

  for (const scenario of scenarios) {
    const send = (retention?: CacheRetention, system: Block[] = claudeSystem()) =>
      rewriteRequest(
        { system, tools: piTools(), messages: structuredClone(scenario.messages) },
        structuredClone(scenario.initial),
        scenario.injections,
        structuredClone(scenario.canonical),
        retention,
      );
    const native = send();
    const short = send("short");
    const long = send("long");
    const none = send("none");
    const label = scenario.label;

    // Without a retention Claude Code decides: 1 hour within the plan's limits, 5 minutes
    // for a turn charged to usage credits.
    assert.deepEqual(native, long, label);
    const charged = claudeSystem().map((block) => (block.cache_control ? { ...block, cache_control: shortMarker } : block));
    assert.deepEqual(send(undefined, charged), short, label);

    // Every marker on tools, system blocks and messages carries the retention's TTL.
    assert.ok(blockMarkers(short).length > 0, label);
    assert.ok(blockMarkers(short).length <= 4, label);
    assert.deepEqual(new Set(blockMarkers(short).map((marker) => JSON.stringify(marker))), new Set([JSON.stringify(shortMarker)]), label);
    assert.deepEqual(new Set(blockMarkers(long).map((marker) => JSON.stringify(marker))), new Set([JSON.stringify(nativeMarker)]), label);
    assert.equal(countMarkers(short.tools), 1, label);
    // Claude Code's own system markers stay where they are; with the snapshot, the
    // leading system prompt keeps one on its last block.
    assert.deepEqual(
      short.system.map((block) => block.cache_control),
      scenario.initial ? [undefined, undefined, shortMarker] : [undefined, shortMarker, shortMarker],
      label,
    );
    // The tail and the previous query boundary Pi places.
    if (scenario.initial) {
      assert.deepEqual(lastBlockMarker(short.messages.at(-1)), shortMarker, label);
      assert.deepEqual(lastBlockMarker(short.messages[3]), shortMarker, label);
      assert.deepEqual(
        short.messages.flatMap((message, index) => (blockMarkers(message.content).length ? [index] : [])),
        [3, 6],
        label,
      );
    }

    // The retention only changes the TTL, never where the breakpoints are.
    const asLong = JSON.parse(
      JSON.stringify(short, (key, value) => (key === "cache_control" && value?.ttl === undefined ? nativeMarker : value)),
    );
    assert.deepEqual(asLong, long, label);

    // "none" never strips Claude Code's markers on subscription traffic: it is sent as
    // "short", with the same breakpoints and the same four-marker limit.
    assert.deepEqual(none, short, label);
    assert.ok(blockMarkers(none).length > 0 && blockMarkers(none).length <= 4, label);

    // A tool's own `cache_control` argument is left as it was.
    for (const request of [short, long, none]) {
      const uses = request.messages.flatMap((message) =>
        Array.isArray(message.content) ? (message.content as Block[]).filter((block) => block.type === "tool_use") : [],
      );
      for (const use of uses) assert.deepEqual(use.input, input, label);
    }
  }
});

test('cacheRetention "none" keeps Claude Code\'s cache markers on the wire and runs on a one-shot process', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-code-none-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  let relayed: { system: Block[]; tools: Block[]; messages: WireMessage[] } | undefined;
  const upstream = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      relayed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const usage = { input_tokens: 3, output_tokens: 1 };
      const events: Array<[string, unknown]> = [
        ["message_start", { type: "message_start", message: { id: "m1", role: "assistant", content: [], usage } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }],
        ["message_stop", { type: "message_stop" }],
      ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const port = (upstream.address() as { port: number }).port;

  // Like Claude Code, the fake marks its system prompt, tools and last message with a 1-hour TTL.
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "max"}));
  process.exit(0);
}
const marker = {type: "ephemeral", ttl: "1h"};
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type !== "user") continue;
  const content = frame.message.content.map((block, index, all) => (index === all.length - 1 ? {...block, cache_control: marker} : block));
  const response = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
    method: "POST",
    headers: {"content-type": "application/json", "anthropic-beta": "claude-code-20250219"},
    body: JSON.stringify({
      model: "claude-opus-5-5",
      system: [{type: "text", text: "billing"}, {type: "text", text: "identity", cache_control: marker}, {type: "text", text: "prompt", cache_control: marker}],
      tools: [{name: "Read", description: "Read", input_schema: {type: "object"}, cache_control: marker}],
      messages: [{role: "user", content}],
    }),
  });
  await response.text();
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, usage: {input_tokens: 3, output_tokens: 1}}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);
  t.after(() => closeClaudeProcesses());

  // stream.ts leaves out `sessionId` for "none", so the turn runs on a one-shot process.
  const output = await runClaudeRequest({
    model: "claude-opus-5-5",
    cwd: root,
    frames: [{ type: "user", message: { role: "user", content: [text("hi")] } }],
    systemPrompt: "system",
    manifest: [],
    extraBody: { tools: [] },
    env: { PI_CLAUDE_CODE_COMMAND: executable },
    upstreamUrl: `http://127.0.0.1:${port}`,
    timeoutMs: 10_000,
    cacheRetention: "none",
  });
  assert.deepEqual(output.message.content, [{ type: "text", text: "ok" }]);
  assert.equal(cachedClaudeProcessCount(), 0);

  // Every Claude Code marker reached Anthropic, with the 5-minute TTL and within the limit.
  assert.ok(relayed, "the relay forwarded the request");
  assert.deepEqual(relayed.system.map((block) => block.cache_control), [undefined, shortMarker, shortMarker]);
  assert.deepEqual(relayed.tools[0]?.cache_control, shortMarker);
  assert.deepEqual(lastBlockMarker(relayed.messages.at(-1)), shortMarker);
  assert.equal(countMarkers(relayed), 4);
});

test("never sends more than four breakpoints", () => {
  const marked = (block: Block): Block => ({ ...block, cache_control: nativeMarker });
  for (const users of [1, 2, 3, 4]) {
    for (const initial of [undefined, environment()]) {
      for (const injections of [undefined, [], projectUpdate]) {
        for (const trailing of ["marked", "string", "empty", "none"] as const) {
          for (const toolsMarked of [false, true]) {
            const canonical: WireMessage[] = [];
            const wire: WireMessage[] = [];
            for (let index = 0; index < users; index++) {
              if (index > 0) {
                canonical.push({ role: "assistant", content: [text(`answer ${index}`)] });
                wire.push({ role: "assistant", content: [marked(text(`answer ${index}`))] });
              }
              canonical.push({ role: "user", content: [text(`query ${index}`)] });
              // Claude Code's reminder, marked, on every user message.
              wire.push({ role: "user", content: [text(`query ${index}`), marked(text(memory))] });
              if (index === 0) wire.push({ role: "system", content: [marked(text("environment"))] });
            }
            if (trailing === "marked") wire.push({ role: "system", content: [marked(text("todo nudge"))] });
            if (trailing === "empty") wire.push({ role: "system", content: [] });
            if (trailing === "string") wire.push({ role: "system", content: "todo nudge" });
            const tools = toolsMarked ? piTools() : withoutMarkers(piTools());
            const rewritten = rewriteRequest({ system: claudeSystem(), tools, messages: wire }, initial, injections, canonical);
            const label = JSON.stringify({ users, initial: !!initial, injections, trailing, toolsMarked });
            assert.ok(countMarkers(rewritten) <= 4, `${label}: found ${countMarkers(rewritten)} markers`);
            // The last message that can carry a marker keeps one whenever Pi places them.
            if (initial || injections) {
              const tail = rewritten.messages.findLast((message) => countMarkers(message.content) > 0 || (message.content as Block[]).length > 0);
              assert.deepEqual(lastBlockMarker(tail), nativeMarker, label);
            }

            // A split system prompt always has a marker on the part all sessions share, and one
            // before it: on the tools or else on Claude Code's identity line.
            const split = rewriteRequest({ system: claudeSystem(), tools, messages: wire }, initial, injections, canonical, undefined, "mpt");
            assert.ok(countMarkers(split) <= 4, `${label}: found ${countMarkers(split)} markers with a split prompt`);
            assert.deepEqual(
              split.system.slice(0, 3).map((block) => block.cache_control),
              [undefined, toolsMarked ? undefined : nativeMarker, nativeMarker],
              label,
            );
            assert.equal(countMarkers(split.tools), toolsMarked ? 1 : 0, label);
            if (initial || injections) {
              const tail = split.messages.findLast((message) => countMarkers(message.content) > 0 || (message.content as Block[]).length > 0);
              assert.deepEqual(lastBlockMarker(tail), nativeMarker, label);
              // The session's own part has one only while the messages need no second one.
              assert.equal(countMarkers(split.system[3]), markedMessages(split.messages).length > 1 ? 0 : 1, label);
            }
          }
        }
      }
    }
  }
});

test("caches what sessions share of the system prompt apart from the session's own part", () => {
  const session = (cwd: string, injections?: typeof projectUpdate, end = `<cwd>\n${cwd}\n</cwd>`) => {
    const system = [...claudeSystem().slice(0, 2), { ...text(`Claude Code's prompt\n\ntool documentation\n\n${end}`), cache_control: nativeMarker }];
    const messages: WireMessage[] = [{ role: "user", content: [text("hi")] }];
    const sessionPrompt = `<cwd>\n${cwd}\n</cwd>`;
    return { system, rewritten: rewriteRequest({ system, tools: piTools(), messages }, environment(), injections, messages, undefined, sessionPrompt) };
  };
  for (const injections of [undefined, [], projectUpdate]) {
    const one = session("/work/one", injections);
    const two = session("/work/two", injections);
    const joined = (blocks: Block[]) => blocks.map((block) => block.text).join("");
    assert.equal(joined(one.rewritten.system), joined(one.system), "the prompt's text doesn't change");
    // Up to the first system breakpoint, tools included, both sessions send the same.
    const shared = ({ rewritten }: typeof one) => ({ tools: rewritten.tools, system: rewritten.system.slice(0, 3) });
    assert.deepEqual(shared(one), shared(two));
    assert.deepEqual(one.rewritten.system[2], { ...text("Claude Code's prompt\n\ntool documentation\n\n"), cache_control: nativeMarker });
    assert.deepEqual(one.rewritten.system[3], { ...text("<cwd>\n/work/one\n</cwd>"), cache_control: nativeMarker });
    assert.equal(countMarkers(one.rewritten.tools), 1, "the tools can be read on their own");
  }

  // Claude Code added something after Pi's prompt: leave the request as it is.
  const changed = session("/work/one", projectUpdate, "<cwd>\n/work/one\n</cwd>\n\nmore");
  assert.deepEqual(changed.rewritten.system.map((block) => block.cache_control), [undefined, undefined, nativeMarker]);
  assert.equal(countMarkers(changed.rewritten.tools), 1);
});

test("sends a reminder that came with the date as later requests repeat it", () => {
  const date = "Today's date is 2026-12-22.";
  const nudge = "The task tools haven't been used recently.\n";
  const initial = [{ role: "system", content: [text(`# Environment\n\n${date}`)] }];
  const history: WireMessage[] = [
    { role: "user", content: [text("first")] },
    { role: "assistant", content: [text("answer")] },
    { role: "user", content: [text("second")] },
  ];
  const send = (nudged: unknown, rest: WireMessage[] = []) => {
    const canonical = [...history, ...rest];
    const wire = [...structuredClone(history), { role: "system", content: nudged }, ...structuredClone(rest)];
    return withoutMarkers(rewrite(wire, framesFor(canonical), initial)) as WireMessage[];
  };
  const later = send([text(nudge)], [{ role: "assistant", content: [text("answer 2")] }, { role: "user", content: [text("third")] }]);
  assert.deepEqual(later[4], { role: "system", content: [text(nudge)] });
  // Claude Code sends the reminder as a string or as a block.
  for (const nudged of [`${nudge}\n\n${date}`, [text(`${nudge}\n\n${date}`)]]) {
    assert.deepEqual(send(nudged), later.slice(0, 5));
  }
  // Another day is news. It gets a message of its own, which later requests can repeat.
  const tomorrow = "Today's date is 2026-12-23.";
  assert.deepEqual(send([text(`${nudge}\n\n${tomorrow}`)]).slice(4), [
    { role: "system", content: [text(nudge)] },
    { role: "system", content: [text(tomorrow)] },
  ]);
  // Anything else that ends a reminder stays.
  const other = text(`${nudge}\n\nSomething else.`);
  assert.deepEqual(send([other])[4], { role: "system", content: [other] });
});

test("finds parallel results by their call when a process answered them in another order", () => {
  const call = (id: string) => ({ type: "tool_use", id, name: "mcp__pi__read", input: { path: id } });
  const result = (id: string, content: string) => ({ type: "tool_result", tool_use_id: id, content });
  const canonical: WireMessage[] = [
    { role: "user", content: [text("read both")] },
    { role: "assistant", content: [call("a"), call("b")] },
    { role: "user", content: [result("a", "A"), result("b", "B"), text("and now?")] },
  ];
  const wire: WireMessage[] = [
    canonical[0]!,
    { role: "assistant", content: [{ ...call("a"), input: { path: "a", limit: 1 } }, call("b")] },
    { role: "user", content: [result("b", "denied"), result("a", "denied"), text("and now?")] },
  ];
  const sent = JSON.parse(rewriteInitialRequest(Buffer.from(JSON.stringify({ messages: wire })), framesFor(canonical), []).toString("utf8"));
  assert.deepEqual(withoutMarkers(sent.messages), canonical);
});

test("keeps text between parallel calls where Claude wrote it", () => {
  const call = (id: string) => ({ type: "tool_use", id, name: "mcp__pi__read", input: { path: id } });
  const canonical: WireMessage[] = [
    { role: "user", content: [text("read both")] },
    { role: "assistant", content: [call("a"), text("and"), call("b")] },
    { role: "user", content: [text("go on")] },
  ];
  // The process that made the calls puts the text first.
  const wire = [canonical[0]!, { role: "assistant", content: [text("and"), call("a"), call("b")] }, canonical[2]!];
  const sent = JSON.parse(rewriteInitialRequest(Buffer.from(JSON.stringify({ messages: wire })), framesFor(canonical), []).toString("utf8"));
  assert.deepEqual(withoutMarkers(sent.messages), canonical);
});

test("repeats Claude Code's reminders where they were first sent, wherever it puts them later", () => {
  const nudge = (value: string): WireMessage => ({ role: "system", content: [text(value)] });
  const initial = [{ role: "system", content: [text("# Environment")] }];
  const turn = (index: number): WireMessage[] => [
    { role: "assistant", content: [text(`answer ${index}`)] },
    { role: "user", content: [text(`question ${index + 1}`)] },
  ];
  const canonical: WireMessage[] = [{ role: "user", content: [text("question 0")] }, ...turn(0), ...turn(1)];
  const send = (wire: WireMessage[], history: Array<unknown[] | undefined>) => {
    const reminders = { history, added: undefined as unknown[] | undefined };
    const body = Buffer.from(JSON.stringify({ messages: wire }));
    const sent = JSON.parse(
      rewriteInitialRequest(body, framesFor(canonical), initial, undefined, undefined, undefined, true, undefined, undefined, undefined, reminders).toString("utf8"),
    );
    return { messages: withoutMarkers(sent.messages) as WireMessage[], added: reminders.added };
  };
  // The first is where it was; the one at the end is new.
  const warm = send([...canonical.slice(0, 3), nudge("a"), ...canonical.slice(3), nudge("b")], [[], [[text("a")]]]);
  assert.deepEqual(warm.added, [[text("b")]]);
  // A fresh process that counts differently puts them elsewhere.
  canonical.push(...turn(2));
  const history = [[], [[text("a")]], warm.added];
  const fresh = send([canonical[0]!, nudge("a"), ...canonical.slice(1, 5), ...canonical.slice(5)], history);
  assert.deepEqual(fresh.added, []);
  assert.deepEqual(fresh.messages.slice(0, warm.messages.length), warm.messages);
  assert.equal(fresh.messages.length, warm.messages.length + 2);
  // Sessions from before the record keep what Claude Code sends.
  const old = send([canonical[0]!, ...canonical.slice(1, 3), nudge("a"), ...canonical.slice(3)], [undefined, undefined, undefined]);
  assert.deepEqual(old.messages[4], nudge("a"));
});

test("states a new date once, so that warm and fresh processes only add to the last request", () => {
  const date = (day: number) => `Today's date is 2026-11-${day}.`;
  const initial = [{ role: "system", content: `# Environment\n\n${date(25)}` }];
  const system = (value: string): WireMessage => ({ role: "system", content: value });
  // Each request's date as Claude Code states it, and whether a warm process repeats it
  // where it stated it before or a fresh one states it at the end.
  const days: Array<{ day: number; warm?: boolean }> = [
    { day: 25 }, { day: 26 }, { day: 26 }, { day: 26, warm: true }, { day: 26 }, { day: 27 }, { day: 27, warm: true }, { day: 27 },
  ];
  const cache = new PromptCache();
  const canonical: WireMessage[] = [];
  const history: Array<string | undefined> = [];
  let warmWire: WireMessage[] = [];
  let previous: WireMessage[] = [];
  days.forEach(({ day, warm }, turn) => {
    const added: WireMessage[] = [{ role: "user", content: [text(`question ${turn} `.repeat(500))] }];
    if (turn > 0) added.unshift({ role: "assistant", content: [text(`answer ${turn - 1}`)] });
    canonical.push(...added);
    warmWire = warm ? [...warmWire, ...added] : [canonical[0]!, system(`# Environment\n\n${date(day)}`), ...canonical.slice(1), system(date(day))];

    const dates = { history: [...history], added: undefined as string | undefined };
    const body = Buffer.from(JSON.stringify({ messages: warmWire }));
    const sent = JSON.parse(
      rewriteInitialRequest(body, framesFor(canonical), initial, undefined, undefined, undefined, true, undefined, undefined, dates).toString("utf8"),
    ) as { messages: WireMessage[] };
    assert.equal(dates.added, turn === 1 ? date(26) : turn === 5 ? date(27) : undefined, `turn ${turn}`);
    history.push(dates.added);

    // Nothing sent before changes: that would lose the cache and the thinking signed behind it.
    assert.deepEqual(withoutMarkers(sent.messages.slice(0, previous.length)), previous, `turn ${turn}`);
    previous = withoutMarkers(sent.messages) as WireMessage[];
    const usage = cache.request(sent, turn * 60_000);
    assert.equal(usage.uncached, 0);
    if (turn > 0) assert.ok(usage.write5m + usage.write1h < 5_000, `turn ${turn} wrote ${usage.write5m + usage.write1h} tokens`);
  });
  assert.deepEqual(
    previous.filter((message) => message.role === "system").map((message) => message.content),
    [initial[0]!.content, [text(date(26))], [text(date(27))]],
  );
});

test("reads as much from the cache as sessions have in common, and never pays twice in one", () => {
  const long = (name: string) => `${name} `.repeat(2_000);
  const request = (cwd: string, skills: string, messages: WireMessage[]) => {
    const sessionPrompt = `<cwd>\n${cwd}\n</cwd>`;
    const system = [...claudeSystem().slice(0, 2), { ...text(`${long("prompt")}${skills}${long("documentation")}${sessionPrompt}`), cache_control: nativeMarker }];
    const tools = [{ ...piTools()[0], description: long("tool") }];
    return rewriteRequest({ system, tools, messages }, environment(), [], messages, undefined, sessionPrompt);
  };
  const first: WireMessage[] = [{ role: "user", content: [text("hi")] }];
  const cache = new PromptCache();
  const start = cache.request(request("/work/one", "", first), 0);
  assert.equal(start.read, 0);

  // Another folder reads all but its own part.
  const folder = cache.request(request("/work/two", "", first), 1_000);
  assert.ok(folder.read > start.write1h * 0.9, JSON.stringify(folder));

  // Something in the shared part differs: the tools before it are still read.
  const toolTokens = Math.floor(long("tool").length / 2.9);
  const skills = cache.request(request("/work/three", "another skill", first), 2_000);
  assert.ok(skills.read >= toolTokens && skills.read < toolTokens * 1.2, JSON.stringify(skills));

  // Later turns of the session read everything before their new messages.
  const messages = [...first];
  let written = start.write1h;
  for (let turn = 1; turn <= 5; turn++) {
    messages.push({ role: "assistant", content: [text(`answer ${turn}`)] }, { role: "user", content: [text(`query ${turn}`)] });
    const usage = cache.request(request("/work/one", "", messages), 2_000 + turn * 1_000);
    assert.equal(usage.read, written, `turn ${turn}`);
    written += usage.write1h;
  }
});

test("keeps a cache lifetime of five minutes on usage credits, though a new Claude Code asks for an hour", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-code-credits-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rememberBilling({ apiKey: false, usageCredits: false }));
  t.after(() => closeClaudeProcesses());
  const markers: unknown[] = [];
  const upstream = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      markers.push(lastBlockMarker(JSON.parse(Buffer.concat(chunks).toString("utf8")).messages.at(-1)));
      const usage = { input_tokens: 3, output_tokens: 1 };
      const events = [
        { type: "message_start", message: { id: "m1", role: "assistant", content: [], usage } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
        { type: "message_stop" },
      ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));

  // Like Claude Code, it marks the first request of a process with an hour, then reports who pays.
  const script = join(root, "fake-claude.mjs");
  await writeFile(
    script,
    `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("auth")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "max"}));
  process.exit(0);
}
for await (const line of readline.createInterface({input: process.stdin})) {
  const {message} = JSON.parse(line);
  const cache_control = {type: "ephemeral", ttl: "1h"};
  const response = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {method: "POST", body: JSON.stringify({
    system: [{type: "text", text: "prompt", cache_control}], messages: [{role: "user", content: [{...message.content[0], cache_control}]}],
  })});
  await response.text();
  if (process.env.FAKE_OVERAGE) console.log(JSON.stringify({type: "rate_limit_event", rate_limit_info: {status: "allowed", isUsingOverage: process.env.FAKE_OVERAGE === "1"}}));
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: false}));
}
`,
    "utf8",
  );
  const executable = process.platform === "win32" ? join(root, "fake-claude.cmd") : script;
  if (executable !== script) await writeFile(executable, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  await chmod(executable, 0o755);

  const send = async (overage: string, env: Record<string, string> = {}) => {
    await runClaudeRequest({
      model: "claude-opus-5-5",
      cwd: root,
      frames: [{ type: "user", message: { role: "user", content: [text("hi")] } }],
      systemPrompt: "system",
      manifest: [],
      extraBody: {},
      env: { PI_CLAUDE_CODE_COMMAND: executable, PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS: "1", FAKE_OVERAGE: overage, ...env },
      upstreamUrl: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      timeoutMs: 10_000,
    });
    return markers.at(-1);
  };
  assert.deepEqual(await send("1"), nativeMarker, "nothing is known before the first answer");
  assert.deepEqual(await send(""), shortMarker);
  // Claude Code reports only changes, so silence means it is still so.
  assert.deepEqual(await send(""), shortMarker);
  // Its docs: a lifetime you choose yourself holds on usage credits too.
  assert.deepEqual(await send("", { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }), nativeMarker);
  assert.deepEqual(await send("", { ENABLE_PROMPT_CACHING_1H: "1" }), nativeMarker);
  assert.deepEqual(await send("", { PI_CACHE_RETENTION: "long" }), nativeMarker);
  // Back within the plan's limits.
  assert.deepEqual(await send("0"), shortMarker);
  assert.deepEqual(await send(""), nativeMarker);
});

const userFrame = (text: string) => ({
  type: "user" as const,
  message: { role: "user" as const, content: [{ type: "text", text }] },
});

for (const key of [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
]) {
  test(`rejects ${key} for model discovery and requests`, async () => {
    const env = { [key]: "1", ANTHROPIC_API_KEY: "pi-test-dummy" };
    const error = new RegExp(`refuses conflicting auth/backend overrides:.*${key}`);
    await assert.rejects(discoverClaudeModels(env), error);
    await assert.rejects(
      runClaudeRequest({
        model: "sonnet",
        frames: [],
        systemPrompt: "",
        manifest: [],
        extraBody: {},
        env,
      }),
      error,
    );
  });
}

test("runs a request through a stream-json Claude executable with an inherited API key", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-test-"));
  const workingRoot = await realpath(root);
  const script = join(root, "fake-claude.mjs");
  await writeFile(
    script,
    `#!/usr/bin/env node
import readline from "node:readline";
import { ask, remember } from ${JSON.stringify(new URL("./fake-claude.mjs", import.meta.url).href)};
import {appendFileSync, readFileSync} from "node:fs";
if ("ANTHROPIC_API_KEY" in process.env) throw new Error("API key leaked to Claude child");
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
if (process.argv.includes("--system-prompt-file")) {
  for (const name of ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING"]) {
    if (process.env[name] !== "1") throw new Error(\`worker privacy flag missing: \${name}\`);
  }
}
if (process.cwd() !== process.env.EXPECTED_CWD) throw new Error(\`wrong cwd: \${process.cwd()}\`);
if (process.env.CLAUDE_CODE_ENTRYPOINT !== "pi-agent") throw new Error(\`wrong entrypoint: \${process.env.CLAUDE_CODE_ENTRYPOINT}\`);
if (process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS !== "1") throw new Error("file mentions enabled");
if (process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL !== "1") throw new Error("advisor enabled");
if (process.env.PROCESS_LOG) appendFileSync(process.env.PROCESS_LOG, \`\${process.pid}\\n\`);
const systemIndex = process.argv.indexOf("--system-prompt-file");
if (systemIndex >= 0 && readFileSync(process.argv[systemIndex + 1], "utf8") !== process.env.EXPECTED_SYSTEM_PROMPT) {
  throw new Error("wrong system prompt");
}
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
let queryCount = 0;
// Real Claude Code echoes a frame's uuid on that frame's result.
const echoUuid = frame => frame.uuid ? {user_message_uuids: [frame.uuid]} : {};
const strayResult = {type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0};
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: frame.request_id,
        response: {
          models: [
            {value: "default", resolvedModel: "claude-opus-5-5[1m]", displayName: "Default", description: "Opus with 1M context"},
            {value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", description: "Efficient", supportsAdaptiveThinking: true}
          ]
        }
      }
    }));
    continue;
  }
  remember(frame);
  if (frame.shouldQuery === false) {
    console.log(JSON.stringify({type: "result", num_turns: 0, ...echoUuid(frame)}));
    continue;
  }
  if (frame.type !== "user") continue;
  queryCount += 1;
  const requestedTool = frame.message?.content?.some?.(block => block.type === "text" && block.text === "call-tool");
  const text = queryCount === 1 ? "ok" : \`ok\${queryCount}\`;
  const id = queryCount === 1 ? "m_fake" : \`m_fake_\${queryCount}\`;
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  if (requestedTool) {
    const content = [{type: "tool_use", id: "tool_fake", name: "mcp__pi__echo", input: {value: "test"}}];
    await ask({id, role: "assistant", content, stop_reason: "tool_use", usage});
    console.log(JSON.stringify({type: "result", subtype: "error_max_turns", is_error: true, usage, ...echoUuid(frame)}));
    continue;
  }
  if (process.env.NATIVE_ERROR) {
    const content = [{type: "text", text: "Usage limit"}];
    console.log(JSON.stringify({type: "assistant", error: "rate_limit", message: {id, role: "assistant", content, usage}}));
    console.log(JSON.stringify({type: "result", subtype: "success", is_error: true, usage, ...echoUuid(frame)}));
    continue;
  }
  await ask({id, role: "assistant", content: [{type: "text", text}], stop_reason: "end_turn", usage});
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, usage, ...echoUuid(frame)}));
  // A result no turn waits for stays buffered until the next turn reads it.
  if (process.env.STALE_RESULT === "foreign") console.log(JSON.stringify({...strayResult, user_message_uuids: ["other"]}));
  if (process.env.STALE_RESULT === "bare") console.log(JSON.stringify(strayResult));
}
`,
    "utf8",
  );
  // Windows cannot execute a shebang script directly; go through a .cmd shim,
  // which also exercises the extension's cmd.exe launch path.
  const executable = process.platform === "win32" ? join(root, "fake-claude.cmd") : script;
  if (executable !== script) {
    await writeFile(executable, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  }
  await chmod(executable, 0o755);

  const events: string[] = [];
  const originalApiKey = process.env.ANTHROPIC_API_KEY;
  try {
    process.env.ANTHROPIC_API_KEY = "pi-test-dummy";
    const provider = createClaudeCodeProvider();
    const authCheck = await provider.auth.apiKey?.check?.({
      ctx: {
        env: async (name) => (name === "PI_CLAUDE_CODE_COMMAND" ? executable : undefined),
        fileExists: async () => false,
      },
      signal: new AbortController().signal,
    });
    assert.equal(authCheck?.type, "oauth");
    assert.equal(provider.auth.oauth?.isSubscription, true);
    await assert.rejects(
      provider.auth.oauth!.login({
        signal: new AbortController().signal,
        prompt: async () => "",
        notify: () => {},
      }),
      /claude auth login/,
    );

    const explicitEnv = Object.freeze({
      PATH: process.env.PATH,
      PI_CLAUDE_CODE_COMMAND: executable,
      EXPECTED_CWD: process.cwd(),
      ANTHROPIC_API_KEY: "pi-test-explicit-dummy",
    });
    assert.equal((await getClaudeStatus(explicitEnv)).subscription, true);
    for (const env of [
      { PI_CLAUDE_CODE_COMMAND: executable, EXPECTED_CWD: process.cwd() },
      explicitEnv,
    ]) {
      const discovered = await discoverClaudeModels(env, undefined, 5_000);
      assert.deepEqual(discovered.map((model) => model.value), ["default", "sonnet"]);
    }

    const result = await runClaudeRequest({
      model: "sonnet",
      cwd: workingRoot,
      frames: [
        { type: "user", message: { role: "user", content: [{ type: "text", text: "old" }] }, shouldQuery: false },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "old reply" }] } },
        { type: "user", message: { role: "user", content: [{ type: "text", text: "new" }] } },
      ],
      systemPrompt: "system",
      manifest: [],
      extraBody: { tools: [] },
      env: {
        PI_CLAUDE_CODE_COMMAND: executable,
        EXPECTED_CWD: workingRoot,
        EXPECTED_SYSTEM_PROMPT: "system",
      },
      timeoutMs: 5_000,
      onEvent: (event) => events.push(event.type),
    });
    assert.equal(result.message.id, "m_fake");
    assert.equal(result.message.stop_reason, "end_turn");
    assert.equal(result.usage.input_tokens, 3);
    assert.equal(result.relay.upstreamRequests, 1);
    assert.equal(events.at(-1), "message_stop");

    const processLog = join(root, "processes.log");
    const common = {
      model: "sonnet",
      cwd: workingRoot,
      systemPrompt: "system",
      manifest: [],
      extraBody: { tools: [] },
      env: {
        PI_CLAUDE_CODE_COMMAND: executable,
        EXPECTED_CWD: workingRoot,
        EXPECTED_SYSTEM_PROMPT: "system",
        PROCESS_LOG: processLog,
        ANTHROPIC_API_KEY: explicitEnv.ANTHROPIC_API_KEY,
      },
      timeoutMs: 5_000,
    };
    const first = await runClaudeRequest({
      ...common,
      sessionId: "stable-session",
      frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "one" }] } }],
    });
    const second = await runClaudeRequest({
      ...common,
      sessionId: "stable-session",
      frames: [
        {
          type: "user",
          message: { role: "user", content: [{ type: "text", text: "one" }] },
          shouldQuery: false,
        },
        { type: "assistant", message: { role: "assistant", content: first.message.content } },
        { type: "user", message: { role: "user", content: [{ type: "text", text: "two" }] } },
      ],
    });
    assert.equal(second.message.id, "m_fake_2");
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 1);
    assert.equal(cachedClaudeProcessCount(), 1);

    // A branch mismatch replaces the warm process instead of risking stale
    // hidden Claude state.
    const branched = await runClaudeRequest({
      ...common,
      sessionId: "stable-session",
      frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "branch" }] } }],
    });
    assert.equal(branched.message.id, "m_fake");
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 2);

    // Retained workers are deliberately bounded. Creating two more sessions
    // evicts the least-recently-used idle worker and leaves only two alive.
    for (const sessionId of ["second-session", "third-session"]) {
      await runClaudeRequest({
        ...common,
        sessionId,
        frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: sessionId }] } }],
      });
    }
    assert.equal(cachedClaudeProcessCount(), 2);
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 4);

    // A process is kept across a tool call: the relay puts Pi's result in place of the
    // inert answer (tool-call-reuse.test.ts).
    const toolCommon = {
      ...common,
      manifest: [
        {
          name: "echo",
          description: "Echo a value",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
        },
      ],
      extraBody: {
        tools: [
          {
            name: "mcp__pi__echo",
            description: "Echo a value",
            input_schema: { type: "object", properties: { value: { type: "string" } } },
          },
        ],
      },
    };
    const toolCall = await runClaudeRequest({
      ...toolCommon,
      sessionId: "tool-session",
      frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "call-tool" }] } }],
    });
    assert.equal(toolCall.message.stop_reason, "tool_use");
    assert.equal(cachedClaudeProcessCount(), 2);
    const afterTool = await runClaudeRequest({
      ...toolCommon,
      sessionId: "tool-session",
      frames: [
        {
          type: "user",
          message: { role: "user", content: [{ type: "text", text: "call-tool" }] },
          shouldQuery: false,
        },
        { type: "assistant", message: { role: "assistant", content: toolCall.message.content } },
        {
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tool_fake", content: "echoed" }],
          },
        },
      ],
    });
    assert.equal(afterTool.message.id, "m_fake_2");
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 5);
    assert.equal(explicitEnv.ANTHROPIC_API_KEY === "pi-test-explicit-dummy", true);
    assert.equal(common.env.ANTHROPIC_API_KEY === "pi-test-explicit-dummy", true);
    assert.equal(process.env.ANTHROPIC_API_KEY === "pi-test-dummy", true);

    // A late result for another user message must not end the next warm turn.
    const warmTurns = async (sessionId: string, extra: Record<string, string>) => {
      const warm = { ...common, env: { ...common.env, ...extra }, sessionId };
      const one = await runClaudeRequest({ ...warm, frames: [userFrame("one")] });
      return runClaudeRequest({
        ...warm,
        frames: [
          { ...userFrame("one"), shouldQuery: false },
          { type: "assistant", message: { role: "assistant", content: one.message.content } },
          userFrame("two"),
        ],
      });
    };
    const foreign = await warmTurns("foreign-session", { STALE_RESULT: "foreign" });
    assert.equal(foreign.message.id, "m_fake_2");
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 6);

    // A stray result without a uuid fails the warm turn before any output, so
    // it is replayed once on a fresh process.
    const bare = await warmTurns("bare-session", { STALE_RESULT: "bare" });
    assert.equal(bare.message.id, "m_fake");
    assert.equal((await readFile(processLog, "utf8")).trim().split("\n").length, 8);

    // A native error assistant reports its text, not an incomplete response.
    await assert.rejects(
      runClaudeRequest({ ...common, env: { ...common.env, NATIVE_ERROR: "1" }, frames: [userFrame("one")] }),
      /Claude Code API error: Usage limit/,
    );
  } finally {
    if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalApiKey;
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * Run one turn through a fake Claude Code that, like the real one, reads the
 * relayed response and retries once natively. `upstream` answers the relayed
 * request; without it the relay points at a closed port.
 */
async function failingUpstreamTurn(
  upstream?: (request: http.IncomingMessage, response: http.ServerResponse) => void,
): Promise<{ message: string; retryable: boolean }> {
  let server: http.Server | undefined;
  let port: number;
  if (upstream) {
    server = http.createServer(upstream);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing address");
    port = address.port;
  } else {
    // Reserve a port, then close it so connecting is refused.
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  }

  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-code-upstream-")));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "max"}));
  process.exit(0);
}
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type !== "user") continue;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(\`\${process.env.ANTHROPIC_BASE_URL}/v1/messages\`, {
        method: "POST",
        body: JSON.stringify({messages: [frame.message]}),
      });
      await response.text();
      // Claude Code reports every 429 as rejected, whatever the headers say.
      if (response.status === 429) {
        const resetsAt = Number(response.headers.get("anthropic-ratelimit-unified-reset") ?? undefined) || undefined;
        console.log(JSON.stringify({type: "rate_limit_event", rate_limit_info: {status: "rejected", resetsAt}}));
      }
    } catch {}
  }
  console.log(JSON.stringify({type: "result", subtype: "error_during_execution", is_error: true}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);

  try {
    const error = await runClaudeRequest({
      model: "sonnet",
      cwd: root,
      frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } }],
      systemPrompt: "system",
      manifest: [],
      extraBody: { tools: [] },
      env: { PI_CLAUDE_CODE_COMMAND: executable },
      upstreamUrl: `http://127.0.0.1:${port}`,
      timeoutMs: 5_000,
    }).then(
      () => assert.fail("expected the upstream failure to fail the turn"),
      (error: Error) => error,
    );
    const failed = { role: "assistant", stopReason: "error", errorMessage: error.message } as AssistantMessage;
    return { message: error.message, retryable: isRetryableAssistantError(failed) };
  } finally {
    closeClaudeProcesses();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

test("reports a dropped upstream stream as a retryable error", async () => {
  // Anthropic answers 200, starts streaming, then the connection drops.
  const { message, retryable } = await failingUpstreamTurn(async (request, response) => {
    for await (const _chunk of request);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const usage = { input_tokens: 2, output_tokens: 0 };
    response.write(
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", role: "assistant", content: [], usage } })}\n\n`,
    );
    setTimeout(() => response.socket?.destroy(), 20);
  });
  assert.match(message, /status 200, capture incomplete/);
  assert.match(message, /native retries denied 1/);
  assert.equal(retryable, true);
});

test("reports an upstream connection lost before a response as a retryable error", async () => {
  // The connection drops before Anthropic sends a status.
  const hangUp = await failingUpstreamTurn(async (request) => {
    for await (const _chunk of request);
    request.socket.destroy();
  });
  assert.match(hangUp.message, /connection lost before a response \(status unknown/);
  assert.match(hangUp.message, /relay failure Error: socket hang up/);
  assert.equal(hangUp.retryable, true);

  // The connection is refused outright; the reason lives in the error code.
  const refused = await failingUpstreamTurn();
  assert.match(refused.message, /connection lost before a response \(status unknown/);
  assert.match(refused.message, /ECONNREFUSED/);
  assert.equal(refused.retryable, true);
});

test("reports upstream 5xx as retryable and keeps 4xx non-retryable", async () => {
  // 529 (overloaded) is not in Pi's status list and may come without a body.
  const overloaded = await failingUpstreamTurn(async (request, response) => {
    for await (const _chunk of request);
    response.writeHead(529).end();
  });
  assert.match(overloaded.message, /upstream server error \(status 529/);
  assert.equal(overloaded.retryable, true);

  const invalid = await failingUpstreamTurn(async (request, response) => {
    for await (const _chunk of request);
    response
      .writeHead(400, { "content-type": "application/json" })
      .end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad request" } }));
  });
  assert.match(invalid.message, /Incomplete Claude Code upstream response \(status 400.*upstream said: bad request/);
  assert.equal(invalid.retryable, false);
});

test("names the plan limit that rejected a request and its reset, and retries only a short or unknown wait", async () => {
  const limited = (headers: Record<string, string>, message = "This request would exceed your account's rate limit.") =>
    failingUpstreamTurn(async (request, response) => {
      for await (const _chunk of request);
      const unified = Object.entries(headers).map(([name, value]) => [`anthropic-ratelimit-unified-${name}`, value]);
      response
        .writeHead(429, { "content-type": "application/json", "retry-after": "3600", ...Object.fromEntries(unified) })
        .end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message } }));
    });
  const now = Math.floor(Date.now() / 1000);
  const reset = String(now + 3600);
  const rejected = { status: "rejected", "representative-claim": "five_hour", reset };

  const known = await limited(rejected);
  assert.match(known.message, /^Claude usage limit reached \(5-hour\)\. Your limit resets at [^a-z]*\.$/);
  assert.equal(known.retryable, false);
  const [, date, time, offset] = / Your limit resets at (\d{4}-\d\d-\d\d) (\d\d:\d\d) ([+-]\d\d:\d\d)\.$/.exec(known.message) ?? [];
  assert.equal(Date.parse(`${date}T${time}${offset}`), Math.ceil((now + 3600) / 60) * 60_000, known.message);

  // The limit is still the plan's when Anthropic leaves the status out, or when there are credits too.
  const { status: _, ...unstated } = rejected;
  for (const [headers, start] of [
    [unstated, "Claude usage limit reached (5-hour). Your limit resets at "],
    [{ ...rejected, "overage-status": "allowed" }, "Claude usage limit reached (5-hour). Your limit resets at "],
    [{ ...rejected, "representative-claim": "seven_day_opus" }, "Claude usage limit reached (weekly Opus). Your limit resets at "],
    [{ ...rejected, "representative-claim": "new_limit" }, "Claude usage limit reached. Your limit resets at "],
    [{ status: "rejected", reset }, "Claude usage limit reached. Your limit resets at "],
  ] as const) {
    const { message, retryable } = await limited(headers);
    assert.ok(message.startsWith(start), message);
    assert.equal(retryable, false, message);
  }

  // A minute or less can pass while Pi retries.
  const soon = await limited({ ...rejected, reset: String(Math.floor(Date.now() / 1000) + 60) });
  assert.match(soon.message, /^Incomplete Claude Code upstream response \(status 429, .*rate limit\.\) Your limit resets at [^a-z]*\.$/);
  assert.equal(soon.retryable, true);

  const without: Array<[string, Record<string, string>, string?]> = [
    ["no headers", {}],
    ["neither a status nor a limit", { reset }],
    ["no time", { status: "rejected" }],
    ["invalid time", { ...rejected, reset: "soon" }],
    ["milliseconds", { ...rejected, reset: `${reset}000` }],
    ["past time", { ...rejected, reset: String(now - 60) }],
    ["allowed", { ...rejected, status: "allowed" }],
    ["allowed with a warning", { ...rejected, status: "allowed_warning" }],
    ["usage credits required", rejected, "Usage credits are required for this model."],
    ["usage credit limit", { ...rejected, "representative-claim": "overage" }],
  ];
  const results = await Promise.all(without.map(([, headers, message]) => limited(headers, message)));
  for (const [index, { message, retryable }] of results.entries()) {
    assert.match(message, /^Incomplete Claude Code upstream response \(status 429/, without[index]![0]);
    assert.doesNotMatch(message, /resets at/, without[index]![0]);
    assert.equal(retryable, true, without[index]![0]);
  }
});

test("reports a transient upstream stream error as retryable and keeps others non-retryable", async () => {
  // Anthropic answers 200, starts streaming, then sends an error event instead of message_stop.
  const streamError = (type: string, message: string) =>
    failingUpstreamTurn(async (request, response) => {
      for await (const _chunk of request);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const usage = { input_tokens: 2, output_tokens: 0 };
      response.write(
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", role: "assistant", content: [], usage } })}\n\n`,
      );
      response.end(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message } })}\n\n`);
    });

  const apiError = await streamError("api_error", "Unable to complete this request right now. Please try again.");
  assert.match(apiError.message, /upstream server error \(status 200, capture incomplete/);
  assert.match(apiError.message, /upstream said: api_error: Unable to complete this request/);
  assert.equal(apiError.retryable, true);

  const overloaded = await streamError("overloaded_error", "Overloaded");
  assert.match(overloaded.message, /upstream server error \(status 200/);
  assert.equal(overloaded.retryable, true);

  const invalid = await streamError("invalid_request_error", "bad request");
  assert.match(invalid.message, /Incomplete Claude Code upstream response \(status 200.*upstream said: invalid_request_error: bad request/);
  assert.equal(invalid.retryable, false);
});


test("adds Claude Code tools that Claude Code left out, at their sorted place", () => {
  const def = (name: string) => ({ name, description: `${name} desc`, input_schema: { type: "object", properties: {} } });
  const sent = [def("Agent"), def("Bash"), def("ListAgents"), def("Read"), { name: "mcp__pi__codemode", description: "c", input_schema: {} }];
  const result = addMissingClaudeTools(sent, [def("Bash"), def("Monitor"), def("Workflow"), def("DesignSync")]);
  assert.deepEqual(
    result?.map((tool) => (tool as { name: string }).name),
    ["Agent", "Bash", "DesignSync", "ListAgents", "Monitor", "Read", "Workflow", "mcp__pi__codemode"],
  );
  assert.equal(addMissingClaudeTools(sent, [def("Bash")]), undefined);

  const body = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [text("hi")] }], tools: [def("Bash")] }));
  const frames: NativeFrame[] = [{ type: "user", message: { role: "user", content: [text("hi")] } }];
  const rewritten = JSON.parse(rewriteInitialRequest(body, frames, undefined, undefined, undefined, [def("Monitor")]).toString("utf8"));
  assert.deepEqual(rewritten.tools.map((tool: { name: string }) => tool.name), ["Bash", "Monitor"]);
});

test("drops replayed thinking so warm and fresh workers send the same prefix", () => {
  const thinking = { type: "thinking", thinking: "plan", signature: "sig" };
  const canonical = [
    { role: "user", content: [text("go")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "A" }] },
  ];
  // A warm Claude Code process keeps the thinking of the turn it produced itself.
  const warm = [
    canonical[0]!,
    { role: "assistant", content: [thinking, { type: "tool_use", id: "t1", name: "read", input: {} }] },
    canonical[2]!,
  ];
  const fresh = rewrite(structuredClone(canonical), framesFor(canonical));
  assert.deepEqual(withoutMarkers(rewrite(warm, framesFor(canonical))), withoutMarkers(fresh));

  // Opt-in: the thinking stays.
  const body = Buffer.from(JSON.stringify({ messages: warm }));
  const kept = JSON.parse(
    rewriteInitialRequest(body, framesFor(canonical), undefined, undefined, undefined, undefined, true).toString("utf8"),
  ) as { messages: WireMessage[] };
  assert.equal((kept.messages[1]!.content as Block[])[0]!.type, "thinking");

  // A message holding only thinking is left alone rather than emptied.
  const only = [{ role: "assistant", content: [thinking] }];
  withoutReplayedThinking(only);
  assert.deepEqual(only[0]!.content, [thinking]);
  const redacted = [{ role: "assistant", content: [{ type: "redacted_thinking", data: "x" }, text("hi")] }];
  withoutReplayedThinking(redacted);
  assert.deepEqual(redacted[0]!.content, [text("hi")]);
});
