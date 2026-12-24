import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const text = Type.Object({ type: Type.Literal("text"), text: Type.String() });
const image = Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() });

/**
 * What `Read` gives a codemode script: the text, for an image file the block Pi's `read` gives,
 * and for a notebook or PDF with images its blocks in order. Without this a script gets only the
 * text, and has no whole image to pass to `image()`.
 */
export const readOutputSchema = Type.Union([
  Type.String(),
  Type.Object({ ...image.properties, note: Type.String() }),
  Type.Array(Type.Union([text, image])),
]);

export function withReadOutput<T>(result: AgentToolResult<T>): AgentToolResult<T> {
  // Pi's own read has already set it for an image file.
  if (result.structuredContent !== undefined) return result;
  const { content } = result;
  const blocks = content.map((block): Record<string, string> =>
    block.type === "image" ? { type: "image", data: block.data, mimeType: block.mimeType } : { type: "text", text: block.text },
  );
  const structuredContent = blocks.some((block) => block.type === "image") ? blocks : blocks.map((block) => block.text).join("\n");
  return { ...result, structuredContent };
}
