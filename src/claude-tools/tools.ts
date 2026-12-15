import { readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  defineTool,
  withFileMutationQueue,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";

/**
 * Pi-side versions of Claude Code's core tools. They take Claude Code's
 * parameter names (as published in the Agent SDK's tool input types) and run
 * on Pi's own implementations, so Pi keeps approvals, rendering and history.
 */

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const MAX_LINE_CHARS = 2_000;
const BASH_DEFAULT_TIMEOUT_MS = 120_000;
const BASH_MAX_TIMEOUT_MS = 600_000;

/** Resolve a tool path the way Claude Code's tools accept it: absolute, `~/`, or relative to the working directory. */
export function resolveToolPath(cwd: string, filePath: string): string {
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/")) return join(homedir(), filePath.slice(2));
  return isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
}

export interface NumberedText {
  text: string;
  firstLine: number;
  lastLine: number;
  totalLines: number;
}

/**
 * Format file text with `cat -n` style line numbers (`<n>\t<line>`), starting at
 * line 1, as Claude Code's Read tool description says its output looks.
 */
export function numberLines(
  content: string,
  options: { offset?: number; limit?: number; allowLarge?: boolean } = {},
): NumberedText {
  const lines = content.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const totalLines = lines.length;
  const firstLine = Math.max(1, Math.floor(options.offset ?? 1));
  if (firstLine > totalLines) {
    throw new Error(`offset ${options.offset} is past the end of the file, which has ${totalLines} lines`);
  }
  const maxLines = options.limit !== undefined ? Math.max(1, Math.floor(options.limit)) : options.allowLarge ? Infinity : DEFAULT_MAX_LINES;
  const maxBytes = options.allowLarge ? Infinity : DEFAULT_MAX_BYTES;

  const output: string[] = [];
  let bytes = 0;
  let lineNumber = firstLine;
  for (; lineNumber <= totalLines && output.length < maxLines; lineNumber++) {
    let line = lines[lineNumber - 1]!;
    if (!options.allowLarge && line.length > MAX_LINE_CHARS) line = `${line.slice(0, MAX_LINE_CHARS)}… [line cut at ${MAX_LINE_CHARS} characters]`;
    const entry = `${lineNumber}\t${line}`;
    const size = Buffer.byteLength(entry, "utf8") + 1;
    if (output.length > 0 && bytes + size > maxBytes) break;
    output.push(entry);
    bytes += size;
  }
  const lastLine = lineNumber - 1;
  let text = output.join("\n");
  if (lastLine < totalLines) {
    text += `\n\n[Showed lines ${firstLine}-${lastLine} of ${totalLines}. Use offset=${lastLine + 1} to read more.]`;
  }
  return { text, firstLine, lastLine, totalLines };
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8_192).includes(0);
}

const readParameters = Type.Object({
  file_path: Type.String({ description: "The absolute path to the file to read" }),
  offset: Type.Optional(Type.Number({ description: "The line number to start reading from" })),
  limit: Type.Optional(Type.Number({ description: "The number of lines to read" })),
  pages: Type.Optional(Type.String({ description: "Page range for PDF files" })),
  allow_large: Type.Optional(Type.Boolean({ description: "Read past the usual size limits" })),
});

const editParameters = Type.Object({
  file_path: Type.String({ description: "The absolute path to the file to modify" }),
  old_string: Type.String({ description: "The text to replace" }),
  new_string: Type.String({ description: "The text to replace it with" }),
  replace_all: Type.Optional(Type.Boolean({ description: "Replace all occurrences of old_string" })),
});

const writeParameters = Type.Object({
  file_path: Type.String({ description: "The absolute path to the file to write" }),
  content: Type.String({ description: "The content to write to the file" }),
});

const bashParameters = Type.Object({
  command: Type.String({ description: "The command to execute" }),
  timeout: Type.Optional(Type.Number({ description: "Optional timeout in milliseconds (max 600000)" })),
  description: Type.Optional(Type.String({ description: "What the command does, in a few words" })),
  run_in_background: Type.Optional(Type.Boolean({ description: "Not supported in Pi yet" })),
  dangerouslyDisableSandbox: Type.Optional(Type.Boolean({ description: "Ignored in Pi" })),
  allowed_domains: Type.Optional(Type.Array(Type.String(), { description: "Ignored in Pi" })),
});

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

export const claudeReadTool = defineTool({
  name: "Read",
  label: "Read",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Read,
  parameters: readParameters,
  defaultActive: false,
  async execute(toolCallId, params, signal, onUpdate, ctx) {
    const path = resolveToolPath(ctx.cwd, params.file_path);
    const info = await stat(path).catch(() => undefined);
    if (!info) throw new Error(`File does not exist: ${path}`);
    if (info.isDirectory()) throw new Error(`${path} is a directory. Use Bash with ls to list it.`);
    const extension = extname(path).toLowerCase();
    if (extension === ".pdf" || params.pages !== undefined) {
      throw new Error("Reading PDF files isn't supported in Pi's Claude Code mode yet.");
    }
    if (IMAGE_EXTENSIONS.has(extension)) {
      // Pi's own read tool resizes images for the model.
      return createReadToolDefinition(ctx.cwd).execute(toolCallId, { path }, signal, onUpdate as never, ctx);
    }
    const buffer = await readFile(path);
    if (looksBinary(buffer)) throw new Error(`${path} looks like a binary file and can't be shown as text.`);
    if (buffer.length === 0) return textResult(`(${path} is empty.)`);
    return textResult(
      numberLines(buffer.toString("utf8"), {
        offset: params.offset,
        limit: params.limit,
        allowLarge: params.allow_large,
      }).text,
    );
  },
});

/** Replace every occurrence of `oldString`. Exported for tests. */
export function replaceAll(content: string, oldString: string, newString: string): { content: string; count: number } {
  if (!oldString) throw new Error("old_string must not be empty when replace_all is true.");
  const count = content.split(oldString).length - 1;
  if (count === 0) throw new Error("old_string was not found in the file.");
  return { content: content.split(oldString).join(newString), count };
}

export const claudeEditTool = defineTool({
  name: "Edit",
  label: "Edit",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Edit,
  parameters: editParameters,
  defaultActive: false,
  async execute(toolCallId, params, signal, onUpdate, ctx) {
    const path = resolveToolPath(ctx.cwd, params.file_path);
    if (params.old_string === params.new_string) throw new Error("old_string and new_string are the same; nothing to change.");
    if (params.old_string === "") {
      // An empty old_string creates a new file, as in Claude Code.
      if (await stat(path).catch(() => undefined)) {
        throw new Error(`${path} already exists. Give the text to replace in old_string, or use Write.`);
      }
      return createWriteToolDefinition(ctx.cwd).execute(
        toolCallId,
        { path, content: params.new_string },
        signal,
        onUpdate as never,
        ctx,
      );
    }
    if (params.replace_all) {
      return withFileMutationQueue(path, async () => {
        signal?.throwIfAborted();
        const original = await readFile(path, "utf8").catch(() => {
          throw new Error(`File does not exist: ${path}`);
        });
        const updated = replaceAll(original, params.old_string, params.new_string);
        await writeFile(path, updated.content, "utf8");
        return textResult(`Replaced ${updated.count} occurrence${updated.count === 1 ? "" : "s"} in ${path}.`);
      });
    }
    return createEditToolDefinition(ctx.cwd).execute(
      toolCallId,
      { path, edits: [{ oldText: params.old_string, newText: params.new_string }] },
      signal,
      onUpdate as never,
      ctx,
    );
  },
});

export const claudeWriteTool = defineTool({
  name: "Write",
  label: "Write",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Write,
  parameters: writeParameters,
  defaultActive: false,
  async execute(toolCallId, params, signal, onUpdate, ctx) {
    const path = resolveToolPath(ctx.cwd, params.file_path);
    return createWriteToolDefinition(ctx.cwd).execute(
      toolCallId,
      { path, content: params.content },
      signal,
      onUpdate as never,
      ctx,
    );
  },
});

/** Claude Code's Bash timeout in milliseconds, as whole seconds for Pi's bash tool. */
export function bashTimeoutSeconds(timeoutMs: number | undefined): number {
  const requested = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : BASH_DEFAULT_TIMEOUT_MS;
  return Math.ceil(Math.min(requested, BASH_MAX_TIMEOUT_MS) / 1_000);
}

export const claudeBashTool = defineTool({
  name: "Bash",
  label: "Bash",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Bash,
  parameters: bashParameters,
  // Pi's bash result for codemode scripts: `{ output, exit_code, ... }`, also for a
  // non-zero exit code, instead of the text and a rejected call.
  outputSchema: createBashToolDefinition(process.cwd()).outputSchema,
  defaultActive: false,
  async execute(toolCallId, params, signal, onUpdate, ctx) {
    if (params.run_in_background) {
      throw new Error(
        "Background commands aren't supported in Pi's Claude Code mode yet. Run the command without " +
          "run_in_background, or start it detached yourself (for example with nohup and &) and check its output later.",
      );
    }
    return createBashToolDefinition(ctx.cwd).execute(
      toolCallId,
      { command: params.command, timeout: bashTimeoutSeconds(params.timeout) },
      signal,
      onUpdate as never,
      ctx,
    );
  },
});

export const CLAUDE_CODE_TOOLS = [claudeReadTool, claudeEditTool, claudeWriteTool, claudeBashTool];

/** Register Claude Code's tools as ordinary `direct` tools, which codemode scripts can call too. */
export function registerClaudeCodeTools(pi: ExtensionAPI): void {
  for (const tool of CLAUDE_CODE_TOOLS) pi.registerTool(tool);
}
