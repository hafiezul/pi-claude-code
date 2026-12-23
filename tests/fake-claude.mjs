// What the tests' fake `claude` scripts share. Like Claude Code they send the conversation to the
// relay, whose upstream is upstream.mjs, and print the answer when it has been streamed.
const messages = [];

/** Keep a frame of the conversation. */
export function remember(frame) {
  messages.push(frame.message);
}

/** The events a response with this message is streamed as. */
function streamEvents({ content, stop_reason, ...message }) {
  const blocks = content.flatMap((block, index) => {
    const [start, delta] =
      block.type === "text"
        ? [{ ...block, text: "" }, { type: "text_delta", text: block.text }]
        : [{ ...block, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(block.input) }];
    return [
      { type: "content_block_start", index, content_block: start },
      { type: "content_block_delta", index, delta },
      { type: "content_block_stop", index },
    ];
  });
  return [
    { type: "message_start", message: { ...message, content: [] } },
    ...blocks,
    { type: "message_delta", delta: { stop_reason }, usage: message.usage },
    { type: "message_stop" },
  ];
}

/** Ask Claude, who answers with `message`. */
export async function ask(message, events = streamEvents(message)) {
  const response = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, {
    method: "POST",
    body: JSON.stringify({ messages, events }),
  });
  await response.text();
  messages.push({ role: "assistant", content: message.content });
  console.log(JSON.stringify({ type: "assistant", message }));
}
