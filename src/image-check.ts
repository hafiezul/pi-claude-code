import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Whether a PNG's chunks run through to its end marker. */
function pngIsWhole(bytes: Buffer): boolean {
  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= bytes.length) {
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    offset += 12 + bytes.readUInt32BE(offset);
    if (type === "IEND") return offset <= bytes.length;
  }
  return false;
}

/** Whether a JPEG's pixel data ends with the end marker. A thumbnail in its header has one of its own. */
function jpegIsWhole(bytes: Buffer): boolean {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    // Not a layout this knows, so not clearly damaged.
    if (bytes[offset] !== 0xff) return true;
    const marker = bytes[offset + 1]!;
    if (marker === 0xda) return bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) > offset;
    // Fill bytes may come before a marker.
    offset += marker === 0xff ? 1 : 2 + bytes.readUInt16BE(offset + 2);
  }
  return false;
}

/** The image's real type and whether all of it is there, or undefined when it is no image Claude takes. */
function inspect(data: string): { mimeType: string; whole: boolean } | undefined {
  if (/[^A-Za-z0-9+/=\s]/u.test(data)) return undefined;
  const bytes = Buffer.from(data, "base64");
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return { mimeType: "image/png", whole: pngIsWhole(bytes) };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mimeType: "image/jpeg", whole: jpegIsWhole(bytes) };
  const header = bytes.toString("latin1", 0, 12);
  // A GIF has no length to check, and nothing sure to end with.
  if (/^GIF8[79]a/u.test(header)) return { mimeType: "image/gif", whole: true };
  if (/^RIFF[^]{4}WEBP$/u.test(header)) return { mimeType: "image/webp", whole: bytes.length >= bytes.readUInt32LE(4) + 8 };
  return undefined;
}

const checked = new WeakMap<ImageContent, ImageContent | TextContent>();

/**
 * An image as it can be sent. Anthropic refuses a whole request over one image it can't read,
 * and the image stays in the history, so every later turn would fail too. An image that is cut
 * off or damaged becomes a note, and one with the wrong type gets its real one.
 */
export function sendableImage(block: ImageContent): ImageContent | TextContent {
  let result = checked.get(block);
  if (!result) {
    const image = inspect(block.data);
    if (!image?.whole) {
      const problem = image ? `its ${image.mimeType} data is cut off` : "its data is not a valid PNG, JPEG, GIF or WebP image";
      result = { type: "text", text: `[Image left out: ${problem}. To see it, load the complete file again.]` };
    } else {
      result = image.mimeType === block.mimeType ? block : { ...block, mimeType: image.mimeType };
    }
    checked.set(block, result);
  }
  return result;
}
