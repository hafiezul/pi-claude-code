import assert from "node:assert/strict";
import test from "node:test";
import { GIF, JPEG, PNG, WEBP } from "./images.ts";
import type { NativeMessage } from "../src/native-types.ts";
import type { AssistantMessage, Message, Model, Tool } from "@earendil-works/pi-ai";
import type { NativeContentBlock } from "../src/native-types.ts";
import {
  buildExtraBody,
  getDateReminders,
  getInitialSystemMessages,
  makeReplayDiagnostic,
  normalizeInputSchema,
  planEffortMessages,
  prepareFrames,
  prepareMessages,
  prepareNativeTranscript,
  prepareTools,
  TOOL_PREFIX,
} from "../src/transcript.ts";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

test("prepares replay frames and groups tool results", () => {
  const assistant: AssistantMessage = {
    role: "assistant",
    api: "test",
    provider: "claude-code",
    model: "sonnet",
    content: [
      { type: "thinking", thinking: "private", thinkingSignature: "signed" },
      { type: "text", text: "checking" },
      { type: "toolCall", id: "t1", name: "read", arguments: { path: "a" } },
      { type: "toolCall", id: "t2", name: "read", arguments: { path: "b" } },
    ],
    usage,
    stopReason: "toolUse",
    timestamp: 1,
  };
  const messages: Message[] = [
    { role: "system", content: "system", timestamp: 0 },
    { role: "user", content: "inspect", timestamp: 1 },
    assistant,
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "read",
      content: [{ type: "text", text: "A" }],
      isError: false,
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "t2",
      toolName: "read",
      content: [{ type: "text", text: "B" }],
      isError: false,
      timestamp: 2,
    },
  ];

  const frames = prepareFrames(messages);
  assert.equal(frames.length, 3);
  assert.equal(frames[0]?.shouldQuery, false);
  assert.equal(frames[1]?.type, "assistant");
  assert.equal((frames[1]?.message.content[2] as { name: string }).name, `${TOOL_PREFIX}read`);
  assert.equal(frames[2]?.message.content.length, 2);
  assert.equal(frames[2]?.shouldQuery, undefined);
});

test("drops blank user text that Claude Code would remove from its request", () => {
  const reply: AssistantMessage = {
    role: "assistant",
    api: "test",
    provider: "other",
    model: "other",
    content: [{ type: "text", text: "reply" }],
    usage,
    stopReason: "stop",
    timestamp: 1,
  };
  const messages: Message[] = [
    // An image sent without a prompt.
    { role: "user", content: [{ type: "text", text: "" }, { type: "image", mimeType: "image/png", data: PNG }], timestamp: 1 },
    reply,
    // An extension notification, then the bare user message that woke the agent.
    { role: "user", content: [{ type: "text", text: "process exited" }], timestamp: 2 },
    { role: "user", content: [{ type: "text", text: "" }], timestamp: 2 },
    { role: "user", content: " \n", timestamp: 2 },
    reply,
    // Text with content keeps its own whitespace.
    { role: "user", content: " continue\n", timestamp: 3 },
  ];

  assert.deepEqual(
    prepareFrames(messages).map((frame) => frame.message.content),
    [
      [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }],
      [{ type: "text", text: "reply" }],
      [{ type: "text", text: "process exited" }],
      [{ type: "text", text: "reply" }],
      [{ type: "text", text: " continue\n" }],
    ],
  );
});

test("sends a note in place of an image Claude can't read, so that it can't block the conversation", () => {
  const replay = (data: string, mimeType: string, isError = false) => {
    const content = prepareFrames([
      { role: "user", content: "shoot", timestamp: 1 },
      { role: "toolResult", toolCallId: "t1", toolName: "codemode", content: [{ type: "image", data, mimeType }], isError, timestamp: 2 },
    ])[0]?.message.content[1] as { content: unknown; is_error: boolean };
    return content;
  };
  const image = (data: string, media_type: string) => [{ type: "image", source: { type: "base64", media_type, data } }];
  const cut = (data: string, bytes: number) => Buffer.from(data, "base64").subarray(0, -bytes).toString("base64");

  for (const [data, type] of [[PNG, "image/png"], [JPEG, "image/jpeg"], [GIF, "image/gif"], [WEBP, "image/webp"]] as const) {
    assert.deepEqual(replay(data, type).content, image(data, type), type);
  }
  // Bytes after the end do no harm, and the wrong type gets corrected.
  const padded = Buffer.concat([Buffer.from(PNG, "base64"), Buffer.alloc(9)]).toString("base64");
  assert.deepEqual(replay(padded, "image/png").content, image(padded, "image/png"));
  assert.deepEqual(replay(PNG, "image/jpeg").content, image(PNG, "image/png"));

  for (const [data, type] of [[PNG, "image/png"], [JPEG, "image/jpeg"], [WEBP, "image/webp"]] as const) {
    for (const bytes of [1, 20]) {
      assert.match(String(replay(cut(data, bytes), type).content), /^\[Image left out: its image\/\w+ data is cut off/u, type);
    }
  }
  // The end marker of a JPEG's thumbnail is not the image's own.
  const jpeg = Buffer.from(JPEG, "base64");
  const thumbnail = Buffer.from([0xff, 0xe1, 0x00, 0x04, 0xff, 0xd9]);
  const cutJpeg = Buffer.concat([jpeg.subarray(0, 2), thumbnail, jpeg.subarray(2, -2)]).toString("base64");
  assert.match(String(replay(cutJpeg, "image/jpeg").content), /cut off/u);

  for (const data of ["", "AAAA", "not base64!", PNG.slice(0, 40) + "[... omitted ...]" + PNG.slice(40)]) {
    assert.match(String(replay(data, "image/png").content), /not a valid PNG/u);
  }
  // Only text is left, so a failed call keeps its flag.
  assert.equal(replay("AAAA", "image/png", true).is_error, true);
  // The user's own message too.
  assert.match(
    JSON.stringify(prepareFrames([{ role: "user", content: [{ type: "image", data: cut(PNG, 20), mimeType: "image/png" }], timestamp: 1 }])[0]?.message.content),
    /^\[\{"type":"text","text":"\[Image left out/u,
  );
});

test("sends a failed tool call's images without the error flag, as Claude Code does", () => {
  const replay = (content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>, isError: boolean) =>
    prepareFrames([
      { role: "user", content: "shoot", timestamp: 1 },
      { role: "toolResult", toolCallId: "t1", toolName: "codemode", content, isError, timestamp: 2 },
    ])[0]?.message.content[1];
  const text = (value: string) => ({ type: "text" as const, text: value });
  const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPEG } };
  const content = [text("Script failed"), { type: "image" as const, data: JPEG, mimeType: "image/jpeg" }, text("Script error")];

  // Anthropic: "all content must be type `text` if `is_error` is true".
  assert.deepEqual(replay(content, true), {
    type: "tool_result",
    tool_use_id: "t1",
    content: [text("This tool call failed.\n"), text("Script failed"), image, text("Script error")],
    is_error: false,
  });
  assert.deepEqual(replay(content, false), {
    type: "tool_result",
    tool_use_id: "t1",
    content: [text("Script failed"), image, text("Script error")],
    is_error: false,
  });
  assert.deepEqual(replay([text("Script failed"), text("Script error")], true), {
    type: "tool_result",
    tool_use_id: "t1",
    content: "Script failed\nScript error",
    is_error: true,
  });
});

test("replays native signed blocks only while the visible projection is unchanged", () => {
  const assistant: AssistantMessage = {
    role: "assistant",
    api: "test",
    provider: "claude-code",
    model: "sonnet",
    content: [
      { type: "thinking", thinking: "private", thinkingSignature: "signed" },
      { type: "text", text: "visible" },
    ],
    usage,
    stopReason: "stop",
    timestamp: 1,
  };
  const native = {
    id: "m1",
    role: "assistant" as const,
    content: [
      { type: "thinking" as const, thinking: "private", signature: "signed", extra: "preserved" },
      { type: "text" as const, text: "visible" },
    ],
    stop_reason: "end_turn",
  };
  const nativeSystems = [{ role: "system", content: [{ type: "text", text: "environment" }] }];
  assistant.diagnostics = [makeReplayDiagnostic(native, assistant, nativeSystems) as never];

  assert.deepEqual(getInitialSystemMessages([assistant]), nativeSystems);
  const original = prepareFrames([
    { role: "user", content: "go", timestamp: 0 },
    assistant,
    { role: "user", content: "again", timestamp: 2 },
  ]);
  assert.equal((original[1]?.message.content[0] as { extra?: string }).extra, "preserved");

  assistant.content[1] = { type: "text", text: "edited" };
  const edited = prepareFrames([
    { role: "user", content: "go", timestamp: 0 },
    assistant,
    { role: "user", content: "again", timestamp: 2 },
  ]);
  assert.deepEqual(edited[1]?.message.content, [{ type: "text", text: "edited" }]);
});

test("stores a reply once, and replays it and older sessions exactly", () => {
  const input = { path: "src/a.ts", content: "a long file ".repeat(100), 2: "b", 1: "a" };
  const content = [
    { type: "thinking", thinking: "private", signature: "signed" },
    { type: "redacted_thinking", data: "opaque" },
    { type: "text", text: " visible \ud800" },
    // `caller` has no place in Pi's block, and the tool's native name differs from Pi's.
    { type: "tool_use", id: "t1", name: "mcp__pi__write", input, caller: { type: "direct" } },
  ] as NativeContentBlock[];
  const assistant = {
    role: "assistant",
    api: "test",
    provider: "claude-code",
    model: "sonnet",
    content: [
      { type: "thinking", thinking: "private", thinkingSignature: "signed" },
      { type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: "opaque", redacted: true },
      { type: "text", text: " visible \ud800" },
      { type: "toolCall", id: "t1", name: "write", arguments: input },
    ],
    usage,
    stopReason: "toolUse",
    timestamp: 1,
  } as AssistantMessage;
  const native = { role: "assistant" as const, content };
  const result: Message = { role: "toolResult", toolCallId: "t1", toolName: "write", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 };
  // As Pi's session file gives it back.
  const replayed = (message: AssistantMessage) =>
    prepareFrames([{ role: "user", content: "go", timestamp: 0 }, JSON.parse(JSON.stringify(message)), result])[1]!.message.content;

  const diagnostic = makeReplayDiagnostic(native, assistant);
  assert.doesNotMatch(JSON.stringify(diagnostic), /private|signed|opaque|visible|long file/u);
  const stored = { ...assistant, diagnostics: [diagnostic as never] };
  assert.equal(JSON.stringify(replayed(stored)), JSON.stringify(content));

  // Sessions from before hold the whole reply, and its text and calls once more.
  const projection = { text: "visible \ud800", toolCalls: [{ id: "t1", name: "write", input }] };
  const older = { ...diagnostic, details: { carrier: { version: 1, message: native, projection } } };
  assert.equal(JSON.stringify(replayed({ ...assistant, diagnostics: [older as never] })), JSON.stringify(content));

  // An edit of any part, thinking included, takes the signed thinking out.
  const more = [...assistant.content, { type: "text" as const, text: "added" }];
  for (const content of [more, ...assistant.content.map((_, index) => assistant.content.toSpliced(index, 1))]) {
    const edited = replayed({ ...stored, content });
    assert.ok(edited.every((block) => !/thinking/u.test((block as NativeContentBlock).type)));
  }
});

test("builds cache-stable native tool declarations and chronological system changes", () => {
  const alpha = {
    name: "alpha",
    description: "alpha",
    parameters: { type: "object", properties: {} },
  } as unknown as Tool;
  const beta = {
    name: "beta",
    description: "beta",
    parameters: { type: "object", properties: {} },
  } as unknown as Tool;
  const assistant: AssistantMessage = {
    role: "assistant",
    api: "test",
    provider: "claude-code",
    model: "opus",
    content: [{ type: "text", text: "one" }],
    usage,
    stopReason: "stop",
    timestamp: 3,
  };
  const messages: Message[] = [
    { role: "system", content: "base", toolsAdded: [alpha], timestamp: 0 },
    { role: "user", content: "first", timestamp: 1 },
    { role: "system", content: "beta is available", toolsAdded: [beta], timestamp: 2 },
    assistant,
    { role: "system", content: "alpha is gone", toolsRemoved: [{ name: "alpha" }], timestamp: 4 },
    { role: "user", content: "second", timestamp: 5 },
  ];

  const plan = prepareNativeTranscript(messages, true)!;
  assert.deepEqual(
    plan.requestTools.map((tool) => [tool.name, tool.defer_loading ?? false]),
    [
      [`${TOOL_PREFIX}alpha`, false],
      ["__pi_deferred_placeholder__", true],
      [`${TOOL_PREFIX}beta`, true],
    ],
  );
  assert.deepEqual(plan.requestTools[0]?.cache_control, { type: "ephemeral" });
  // Pi's cache retention sets the TTL of the tool marker; nothing else changes.
  const withoutCache = (value: unknown) =>
    JSON.parse(JSON.stringify(value, (key, child) => (key === "cache_control" ? undefined : child)));
  assert.deepEqual(prepareNativeTranscript(messages, true, undefined, "short"), plan);
  const long = prepareNativeTranscript(messages, true, undefined, "long")!;
  assert.deepEqual(long.requestTools[0]?.cache_control, { type: "ephemeral", ttl: "1h" });
  assert.deepEqual(withoutCache(long), withoutCache(plan));
  // "none" keeps the marker on the wire, as "short" (subscription traffic stays cached).
  assert.deepEqual(prepareNativeTranscript(messages, true, undefined, "none"), plan);
  assert.equal(plan.systemInjections[0]?.beforeAssistant, 0);
  assert.deepEqual(plan.systemInjections[0]?.content, [
    { type: "text", text: "beta is available" },
    { type: "tool_addition", tool: { type: "tool_reference", name: `${TOOL_PREFIX}beta` } },
  ]);
  assert.equal(plan.systemInjections[1]?.beforeAssistant, null);
  assert.deepEqual(plan.systemInjections[1]?.content, [
    { type: "text", text: "alpha is gone" },
    { type: "tool_removal", tool: { type: "tool_reference", name: `${TOOL_PREFIX}alpha` } },
  ]);

  assert.equal(prepareNativeTranscript(messages, false), undefined);
  assert.equal(
    prepareNativeTranscript(
      [
        { role: "system", content: "base", timestamp: 0 },
        { role: "system", content: "late", toolsAdded: [alpha], timestamp: 1 },
        { role: "user", content: "go", timestamp: 2 },
      ],
      true,
    ),
    undefined,
  );
  assert.equal(
    prepareNativeTranscript(
      [
        ...messages,
        { role: "system", content: "", toolsAdded: [{ ...alpha, description: "changed" }], timestamp: 6 },
      ],
      true,
    ),
    undefined,
  );
});

test("normalizes tool schemas and builds native generation fields", () => {
  const tools = [
    {
      name: "probe",
      description: "probe",
      parameters: {
        type: "object",
        properties: { value: { anyOf: [{ type: "string" }, { type: "null" }] } },
        required: ["value"],
      },
    },
  ] as unknown as Tool[];
  const prepared = prepareTools(tools);
  assert.equal(prepared.manifest[0]?.name, "probe");
  assert.equal(prepared.nativeTools[0]?.name, `${TOOL_PREFIX}probe`);
  assert.deepEqual(
    normalizeInputSchema({ oneOf: [{ type: "object" }, { type: "string" }] }),
    { type: "object", properties: {} },
  );
  assert.deepEqual(buildExtraBody("claude-sonnet-5", prepared.nativeTools, { reasoning: "minimal" }), {
    tools: prepared.nativeTools,
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "low" },
  });
  // Haiku 4.5 rejects adaptive thinking; without discovery only Pi's catalog says so.
  assert.equal("thinking" in buildExtraBody("claude-haiku-4-5-20251001", [], { reasoning: "medium" }), false);
  assert.deepEqual(buildExtraBody("claude-haiku-4-5-20251001", [], {}), {
    tools: [],
    thinking: { type: "disabled" },
    context_management: { edits: [] },
  });
  assert.deepEqual(buildExtraBody("claude-sonnet-5", [], {}), {
    tools: [],
    thinking: { type: "disabled" },
    context_management: { edits: [] },
  });
  // Opus 5.5 rejects `thinking.type: disabled` (issue #2).
  for (const id of ["claude-opus-5-5", "default", "claude-fable-5-1"]) {
    assert.deepEqual(buildExtraBody(id, [], {}), {
      tools: [],
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
    });
  }
});

test("keeps native replay only for the same model without changing the source history", () => {
  const model = { id: "sonnet", api: "claude-code-stream-json", provider: "claude-code", input: ["text", "image"] } as unknown as Model<any>;
  const assistant: AssistantMessage = {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [
      { type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: "opaque", redacted: true },
      { type: "text", text: "visible" },
    ],
    usage,
    stopReason: "stop",
    timestamp: 1,
  };
  const native = {
    role: "assistant" as const,
    content: [
      { type: "redacted_thinking" as const, data: "opaque" },
      { type: "text" as const, text: "visible" },
    ],
  };
  assistant.diagnostics = [makeReplayDiagnostic(native, assistant) as never];
  const messages: Message[] = [
    { role: "user", content: "go", timestamp: 0 },
    assistant,
    { role: "user", content: "again", timestamp: 2 },
  ];
  const original = structuredClone(messages);

  const sameModel = prepareFrames(prepareMessages(messages, model));
  assert.deepEqual(sameModel[1]?.message.content, native.content);
  const otherModel = prepareFrames(prepareMessages(messages, { ...model, id: "opus" }));
  assert.deepEqual(otherModel[1]?.message.content, [{ type: "text", text: "visible" }]);
  assert.deepEqual(messages, original);
});

test("keeps parallel foreign calls distinct and links reversed results after id normalization", () => {
  const model = { id: "sonnet", api: "claude-code", provider: "claude-code" } as Model<any>;
  const prefix = "x".repeat(64);
  const ids = ["a:b", "a/b", "a_b", "a_b_1", prefix + "a", prefix + "b", prefix];
  const assistant: AssistantMessage = {
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5",
    content: ids.map((id) => ({ type: "toolCall", id, name: "lookup", arguments: {} })),
    usage,
    stopReason: "toolUse",
    timestamp: 1,
  };
  const results = ids.map((id): Message => ({
    role: "toolResult",
    toolCallId: id,
    toolName: "lookup",
    content: [{ type: "text", text: id }],
    isError: false,
    timestamp: 2,
  }));
  const messages: Message[] = [
    { role: "user", content: "go", timestamp: 0 },
    assistant,
    ...[...results].reverse(),
    { ...assistant, content: assistant.content.slice(0, 1) },
    results[0]!,
  ];
  const original = structuredClone(messages);
  const frames = prepareFrames(prepareMessages(messages, model));
  const calls = frames[1]!.message.content as Array<{ id: string }>;
  const replies = frames[2]!.message.content as Array<{ tool_use_id: string; content: string }>;
  const mapped = calls.map((call) => call.id);
  assert.equal(new Set(mapped).size, ids.length);
  for (const id of mapped) assert.match(id, /^[a-zA-Z0-9_-]{1,64}$/u);
  ids.forEach((id, i) => {
    if (/^[a-zA-Z0-9_-]{1,64}$/u.test(id)) assert.equal(mapped[i], id);
  });
  assert.deepEqual(replies.map((r) => r.tool_use_id), [...mapped].reverse());
  assert.deepEqual(replies.map((r) => r.content), [...ids].reverse());
  // Without a colliding sibling in the next turn, keep the usual mapping.
  assert.equal((frames[3]!.message.content[0] as { id: string }).id, "a_b");
  assert.equal((frames[4]!.message.content[0] as { tool_use_id: string }).tool_use_id, "a_b");
  assert.deepEqual(prepareFrames(prepareMessages(messages, model)), frames);
  assert.deepEqual(messages, original);
});

test("normalizes foreign tool call ids and drops foreign reasoning before replay", () => {
  const id = "call_abc|fc_" + "x".repeat(400);
  const assistant: AssistantMessage = {
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5",
    content: [
      { type: "thinking", thinking: "", thinkingSignature: "encrypted" },
      { type: "thinking", thinking: "inspect the file", thinkingSignature: "foreign-thinking" },
      { type: "text", text: "checking", textSignature: "foreign-text" },
      { type: "toolCall", id, name: "read", arguments: { path: "a" }, thoughtSignature: "foreign-tool" },
    ],
    usage,
    stopReason: "toolUse",
    timestamp: 1,
  };
  const model = { id: "sonnet", api: "claude-code", provider: "claude-code", input: ["text", "image"] } as unknown as Model<any>;
  const messages: Message[] = [
    { role: "user", content: "go", timestamp: 0 },
    assistant,
    { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "A" }], isError: false, timestamp: 2 },
  ];
  const original = structuredClone(messages);
  const prepared = prepareMessages(messages, model);
  const content = (prepared[1] as AssistantMessage).content;
  assert.deepEqual(content[0], { type: "text", text: "checking" });
  assert.equal("thoughtSignature" in content[1]!, false);
  const frames = prepareFrames(prepared);

  const toolUse = frames[1]?.message.content as Array<{ type: string; id: string }>;
  assert.deepEqual(toolUse.map((block) => block.type), ["text", "tool_use"]);
  assert.match(toolUse[1]!.id, /^[a-zA-Z0-9_-]{1,64}$/u);
  assert.equal((frames[2]?.message.content[0] as { tool_use_id: string }).tool_use_id, toolUse[1]!.id);
  assert.deepEqual(messages, original);
});

test("labels replayed assistant turns with their model only when thinking is kept", () => {
  const assistant: AssistantMessage = {
    role: "assistant",
    api: "claude-code-stream-json",
    provider: "claude-code",
    model: "default",
    content: [
      { type: "thinking", thinking: "plan", thinkingSignature: "sig" },
      { type: "text", text: "done" },
    ],
    usage,
    stopReason: "stop",
    timestamp: 1,
  };
  // The carrier holds the model Anthropic named, which Claude Code compares with its own.
  const native = {
    role: "assistant" as const,
    model: "claude-opus-5-5",
    content: [{ type: "thinking" as const, thinking: "plan", signature: "sig" }, { type: "text" as const, text: "done" }],
  };
  assistant.diagnostics = [makeReplayDiagnostic(native, assistant) as never];
  const messages: Message[] = [
    { role: "user", content: "go", timestamp: 0 },
    assistant,
    { role: "user", content: "again", timestamp: 2 },
  ];
  assert.equal(prepareFrames(messages)[1]?.message.model, undefined);
  assert.equal(prepareFrames(messages, new Set(), true)[1]?.message.model, "claude-opus-5-5");
  const plain = { ...assistant, diagnostics: undefined };
  assert.equal(prepareFrames([messages[0]!, plain, messages[2]!], new Set(), true)[1]?.message.model, "default");
});

test("gives long tool names one short alias in the tool list, its changes and replayed calls", () => {
  const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } }) as unknown as Tool;
  const prefix = "x".repeat(50);
  const names = [prefix, prefix + "a", prefix.repeat(2), "probe.v2"];
  const { manifest, nativeTools, piNames } = prepareTools(names.map(tool));
  assert.equal(manifest[0]?.name, prefix);
  manifest.forEach(({ name }, i) => {
    assert.match(name, /^[A-Za-z0-9_-]{1,50}$/u);
    assert.equal(nativeTools[i]?.name, TOOL_PREFIX + name);
    assert.equal(piNames.get(name), names[i]);
  });
  assert.throws(() => prepareTools([tool("probe"), tool("probe")]), /Duplicate/);

  const long = tool("beta_".repeat(20));
  const alias = prepareTools([long]).nativeTools[0]!.name;
  const messages: Message[] = [
    { role: "system", content: "prompt", toolsAdded: [tool("alpha")], timestamp: 0 } as Message,
    { role: "user", content: "first", timestamp: 1 },
    { role: "system", content: "", toolsAdded: [long], timestamp: 2 } as Message,
    {
      role: "assistant", api: "test", provider: "claude-code", model: "opus", usage, stopReason: "toolUse", timestamp: 3,
      content: [{ type: "toolCall", id: "t1", name: long.name, arguments: {} }],
    },
    { role: "toolResult", toolCallId: "t1", toolName: long.name, content: [{ type: "text", text: "ok" }], isError: false, timestamp: 4 },
    { role: "system", content: "", toolsRemoved: [{ name: long.name }], timestamp: 5 } as Message,
    { role: "user", content: "second", timestamp: 6 },
  ];
  const plan = prepareNativeTranscript(messages, true)!;
  assert.deepEqual(plan.requestTools.map((entry) => entry.name), [`${TOOL_PREFIX}alpha`, "__pi_deferred_placeholder__", alias]);
  assert.deepEqual(plan.systemInjections.map(({ content }) => content), [
    [{ type: "tool_addition", tool: { type: "tool_reference", name: alias } }],
    [{ type: "tool_removal", tool: { type: "tool_reference", name: alias } }],
  ]);
  assert.deepEqual(prepareFrames(messages)[1]?.message.content, [{ type: "tool_use", id: "t1", name: alias, input: {} }]);
});

test("keeps Claude Code's tool names in the native tool list and its changes", () => {
  const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } }) as unknown as Tool;
  const messages: Message[] = [
    { role: "system", content: "base", toolsAdded: [tool("codemode"), tool("Read")], timestamp: 0 },
    { role: "user", content: "first", timestamp: 1 },
    { role: "system", content: "", toolsAdded: [tool("Agent"), tool("lookup")], timestamp: 2 },
    { role: "user", content: "second", timestamp: 3 },
  ];
  const plan = prepareNativeTranscript(messages, true, new Set(["Read", "Agent"]))!;
  assert.deepEqual(
    plan.requestTools.map((entry) => entry.name),
    [TOOL_PREFIX + "codemode", "Read", "__pi_deferred_placeholder__", "Agent", TOOL_PREFIX + "lookup"],
  );
  assert.deepEqual(
    plan.systemInjections[0]?.content.map((block) => (block.tool as { name: string }).name),
    ["Agent", TOOL_PREFIX + "lookup"],
  );
});

test("replays a session from before the advisor was removed", () => {
  const alpha = { name: "alpha", description: "alpha", parameters: { type: "object", properties: {} } } as unknown as Tool;
  const model = { id: "claude-opus-5-5", provider: "claude-code", api: "test" } as Model<any>;
  const environment = { type: "text", text: "# Environment" };
  const reference = { type: "tool_addition", tool: { type: "tool_reference", name: "advisor" } };
  const native = [
    { type: "thinking", thinking: "plan", signature: "signed" },
    { type: "server_tool_use", id: "srvtoolu_1", name: "advisor", input: {} },
    { type: "advisor_tool_result", tool_use_id: "srvtoolu_1", content: { type: "advisor_redacted_result", encrypted_content: "opaque" } },
    { type: "text", text: "Done." },
  ] as NativeContentBlock[];
  const reply = {
    role: "assistant",
    api: "test",
    provider: "claude-code",
    model: "claude-opus-5-5",
    content: [
      { type: "thinking", thinking: "plan", thinkingSignature: "signed" },
      { type: "text", text: "Advising using Fable 5.2  \n⎿  ✔ Advisor has reviewed the conversation", advisor: true },
      { type: "text", text: "Done." },
    ],
    usage,
    stopReason: "stop",
    timestamp: 2,
  } as AssistantMessage;
  // Claude Code's own advisor setting put the reference in the first system message.
  reply.diagnostics = [
    makeReplayDiagnostic({ role: "assistant", content: native }, reply, [
      { role: "system", content: [environment, reference] },
      { role: "system", content: [reference] },
    ]) as never,
  ];
  const guidance = "<claude_advisor>\n# Advisor Tool\n</claude_advisor>";
  const messages: Message[] = [
    { role: "system", content: "base", toolsAdded: [alpha], sections: { claude_advisor: guidance }, timestamp: 0 },
    { role: "user", content: "first", timestamp: 1 },
    reply,
    { role: "system", content: "", sections: { claude_advisor: null }, timestamp: 3 },
    { role: "user", content: "second", timestamp: 4 },
  ];

  // No request declares the advisor now, so nothing may refer to it.
  assert.deepEqual(getInitialSystemMessages(messages), [{ role: "system", content: [environment] }]);
  const plan = prepareNativeTranscript(messages, true)!;
  assert.doesNotMatch(JSON.stringify(plan.requestTools), /advisor/u);
  assert.deepEqual(plan.systemInjections.flatMap((injection) => injection.content.map((block) => block.type)), ["text"]);

  // The unedited turn goes to Claude Code as Claude produced it, signed thinking included.
  const replayed = (history: Message[]) => prepareFrames(prepareMessages(history, model), new Set(), true)[1]!.message.content;
  assert.deepEqual(replayed(messages), native);
  // The status line was display only: without the native blocks, or after switching from
  // another model, it isn't sent as something Claude said.
  const withReply = (changed: Partial<AssistantMessage>) =>
    messages.map((message) => (message === reply ? { ...reply, ...changed } : message));
  assert.deepEqual(replayed(withReply({ diagnostics: [] })), [native[0], native[3]]);
  assert.deepEqual(replayed(withReply({ model: "claude-sonnet-5-5" })), [native[3]]);
});

test("replays no blank text, which would leave a turn that Claude Code drops", () => {
  const turn = (content: NativeMessage["content"]): AssistantMessage => {
    const message = {
      role: "assistant",
      api: "test",
      provider: "claude-code",
      model: "claude-opus-5-5",
      content: content.map((block) => (block.type === "tool_use" ? { type: "toolCall", id: block.id, name: "probe", arguments: block.input } : block)),
      usage,
      stopReason: "stop",
      timestamp: 0,
    } as AssistantMessage;
    message.diagnostics = [makeReplayDiagnostic({ role: "assistant", content }, message) as never];
    return message;
  };
  const blank = { type: "text" as const, text: "\n\n" };
  const call = { type: "tool_use" as const, id: "toolu_1", name: "mcp__pi__probe", input: {} };
  const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
  assert.deepEqual(prepareFrames([user("one"), turn([blank]), user("two")]).map((frame) => frame.message.content.length), [2]);
  const result: Message = { role: "toolResult", toolCallId: "toolu_1", toolName: "probe", content: [], isError: false, timestamp: 0 };
  assert.deepEqual(prepareFrames([user("one"), turn([blank, call]), result])[1]!.message.content, [call]);
});

test("leaves out an interrupted turn that holds only thinking, as Claude Code does", () => {
  const tool = { name: "probe", description: "probe", parameters: { type: "object", properties: {} } } as unknown as Tool;
  const assistant = (content: unknown[], stopReason: AssistantMessage["stopReason"]): AssistantMessage => ({
    role: "assistant",
    api: "test",
    provider: "claude-code",
    model: "claude-opus-5-5",
    content: content as AssistantMessage["content"],
    usage,
    stopReason,
    timestamp: 0,
  });
  const thinking = { type: "thinking", thinking: "ask the advisor", thinkingSignature: "signed" };
  const redacted = { type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: "opaque", redacted: true };
  const advisor = { type: "text", text: "Advising using Fable 5.2", advisor: true };
  // max_tokens during thinking: a completed response, replayed from its carrier.
  const cutOff = assistant([thinking], "length");
  cutOff.diagnostics = [
    makeReplayDiagnostic(
      { role: "assistant", content: [{ type: "thinking", thinking: "ask the advisor", signature: "signed" }] },
      cutOff,
    ) as never,
  ];

  for (const interrupted of [
    assistant([thinking, advisor], "aborted"),
    assistant([thinking], "aborted"),
    assistant([redacted], "aborted"),
    cutOff,
  ]) {
    const messages: Message[] = [
      { role: "system", content: "base", toolsAdded: [tool], timestamp: 0 },
      { role: "user", content: "go", timestamp: 0 },
      assistant([thinking, { type: "toolCall", id: "t1", name: "probe", arguments: {} }], "toolUse"),
      { role: "toolResult", toolCallId: "t1", toolName: "probe", content: [{ type: "text", text: "done" }], isError: false, timestamp: 0 },
      interrupted,
      { role: "system", content: "changed", timestamp: 0 },
      { role: "user", content: "continue", timestamp: 0 },
    ];

    const frames = prepareFrames(messages, new Set(), true);
    assert.deepEqual(frames.map((frame) => frame.type), ["user", "assistant", "user"]);
    assert.deepEqual(
      frames[2]!.message.content.map((block) => (block as { type: string }).type),
      ["tool_result", "text"],
    );
    // Everything that counts assistant turns has to count the same ones.
    const model = { id: "claude-opus-5-5", provider: "claude-code", api: "test" } as Model<any>;
    assert.equal(planEffortMessages(model, messages, { reasoning: "high" })?.history.length, 1);
    assert.deepEqual(
      prepareNativeTranscript(messages, true)!.systemInjections.map((injection) => injection.beforeAssistant),
      [null],
    );
  }
});

test("replays no tool call without a result", () => {
  const model = { id: "claude-opus-5-5", provider: "claude-code", api: "test" } as Model<any>;
  const thinking = { type: "thinking", thinking: "hm", thinkingSignature: "signed" };
  const text = { type: "text", text: "let me look" };
  const call = (id: string) => ({ type: "toolCall", id, name: "a", arguments: {} });
  const result = (toolCallId: string): Message => ({
    role: "toolResult", toolCallId, toolName: "a", content: [{ type: "text", text: "done" }], isError: false, timestamp: 0,
  });
  const replay = (content: unknown[], stopReason: AssistantMessage["stopReason"], results: Message[] = []) => {
    const turn = { role: "assistant", provider: "claude-code", api: "test", model: model.id, content, stopReason, usage, timestamp: 0 };
    const messages: Message[] = [
      { role: "user", content: "one", timestamp: 0 },
      turn as unknown as AssistantMessage,
      ...results,
      { role: "user", content: "two", timestamp: 0 },
    ];
    const source = structuredClone(messages);
    const prepared = prepareMessages(messages, model);
    assert.deepEqual(messages, source, "Pi's history is left alone");
    const frames = prepareFrames(prepared, new Set(), true);
    assert.equal(
      planEffortMessages(model, prepared, { reasoning: "high" })!.history.length,
      frames.filter((frame) => frame.type === "assistant").length,
    );
    return frames.map((frame) =>
      frame.message.content.map((block) => {
        const { type, id, tool_use_id, is_error } = block as Record<string, unknown>;
        return [type, id ?? tool_use_id, is_error].filter((part) => part !== undefined).join(" ");
      }),
    );
  };

  // Interrupted while Claude wrote the call: only what it said before that stays.
  for (const stopReason of ["aborted", "error"] as const) {
    assert.deepEqual(replay([call("t1")], stopReason), [["text", "text"]]);
    assert.deepEqual(replay([thinking, call("t1")], stopReason), [["text", "text"]]);
    assert.deepEqual(replay([thinking, text, thinking, call("t1"), call("t2")], stopReason), [
      ["text"], ["thinking", "text"], ["text"],
    ]);
  }
  // A finished turn whose calls may have run before Pi was killed.
  assert.deepEqual(replay([thinking, call("t1"), call("t2")], "toolUse", [result("t1")]), [
    ["text"], ["thinking", "tool_use t1", "tool_use t2"], ["tool_result t2 true", "tool_result t1 false", "text"],
  ]);
  // Interrupted while the tool ran: Pi recorded a result, so nothing changes.
  assert.deepEqual(replay([call("t1")], "toolUse", [result("t1")]), [
    ["text"], ["tool_use t1"], ["tool_result t1 false", "text"],
  ]);
});

test("replays no tool result without its call", () => {
  const model = { id: "sonnet", api: "claude-code", provider: "claude-code" } as Model<any>;
  const assistant = (stopReason: AssistantMessage["stopReason"], ...content: AssistantMessage["content"]): AssistantMessage => ({
    role: "assistant", api: model.api, provider: model.provider, model: model.id, content, usage, stopReason, timestamp: 1,
  });
  const call = (id: string) => ({ type: "toolCall" as const, id, name: "bash", arguments: {} });
  const result = (id: string): Message => ({
    role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: id }], isError: false, timestamp: 2,
  });
  const messages: Message[] = [
    { role: "user", content: "go", timestamp: 0 },
    assistant("toolUse", call("t1"), call("t2")),
    result("t1"),
    { role: "system", content: "update", timestamp: 2 },
    result("t2"),
    // A second result, and one for a call that history no longer holds.
    result("t1"),
    result("gone"),
    assistant("toolUse", call("t3")),
    { role: "user", content: "it works now", timestamp: 3 },
    // Too late: the call was answered with an error before the user's message.
    result("t3"),
  ];
  const original = structuredClone(messages);
  assert.deepEqual(
    prepareMessages(messages, model).map((message) =>
      message.role === "toolResult" ? `result:${message.toolCallId}:${message.isError}` : message.role,
    ),
    ["user", "assistant", "result:t1:false", "system", "result:t2:false", "assistant", "result:t3:true", "user"],
  );
  assert.deepEqual(messages, original);
});

test("keeps the date reminder a turn answered with its replay data", () => {
  const date = "Today's date is 2026-11-26.";
  const turn = (content: AssistantMessage["content"], reminder?: string): AssistantMessage => {
    const output: AssistantMessage = {
      role: "assistant", api: "test", provider: "claude-code", model: "opus", content, usage, stopReason: "stop", timestamp: 1,
    };
    const native = { role: "assistant" as const, content: content as never };
    return { ...output, diagnostics: [makeReplayDiagnostic(native, output, undefined, reminder) as never] };
  };
  const messages: Message[] = [
    { role: "user", content: "one", timestamp: 0 },
    turn([{ type: "text", text: "a" }]),
    // Not replayed, so it has no place in the request.
    turn([]),
    turn([{ type: "text", text: "b" }], date),
  ];
  assert.deepEqual(getDateReminders(messages), [undefined, date]);
  // As stored in Pi's session file.
  assert.deepEqual(getDateReminders(JSON.parse(JSON.stringify(messages))), [undefined, date]);
});

test("counts exactly the assistant turns that are replayed", () => {
  const tools: Tool[] = [{ name: "a", description: "a", parameters: { type: "object", properties: {} } as never }];
  const turn = (content: unknown[], native?: unknown[]): Message => {
    const output = { role: "assistant", provider: "claude-code", api: "claude-code", model: "claude-opus-5-5", content, timestamp: 0, usage } as unknown as AssistantMessage;
    return native ? { ...output, diagnostics: [makeReplayDiagnostic({ role: "assistant", content: native } as never, output) as never] } : output;
  };
  const text = { type: "text", text: "hi" };
  const status = { type: "text", text: "Advising", advisor: true };
  const signed = { type: "thinking", thinking: "hm", thinkingSignature: "c2ln" };
  const cases: Array<[string, Message, number]> = [
    ["text", turn([text]), 1],
    ["text with native replay", turn([text], [text]), 1],
    ["tool call", turn([{ type: "toolCall", id: "t", name: "a", arguments: {} }]), 1],
    ["empty (failed turn)", turn([]), 0],
    ["blank text", turn([{ type: "text", text: " " }]), 0],
    ["only the advisor's status line", turn([status]), 0],
    ["signed thinking alone", turn([signed]), 0],
    ["thinking and the advisor's status line, with native replay", turn([signed, status], [{ type: "thinking", thinking: "hm", signature: "c2ln" }]), 0],
    ["unsigned thinking alone", turn([{ type: "thinking", thinking: "hm" }]), 0],
    ["native replay without content", turn([text], []), 0],
  ];
  for (const [name, message, count] of cases) {
    const messages: Message[] = [
      { role: "system", content: "s", toolsAdded: tools, timestamp: 0 } as never,
      { role: "user", content: "one", timestamp: 0 },
      message,
      { role: "user", content: "two", timestamp: 0 },
    ];
    assert.equal(prepareFrames(messages).filter((frame) => frame.type === "assistant").length, count, name);
    const plan = planEffortMessages({ id: "claude-opus-5-5", provider: "claude-code" } as Model<any>, messages, { reasoning: "high" });
    assert.equal(plan?.history.length, count, name);
  }
});
