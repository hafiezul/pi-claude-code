import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  createBashToolDefinition,
  createLocalBashOperations,
  createReadToolDefinition,
  defineTool,
  getShellConfig,
  resizeImage,
  withFileMutationQueue,
  type AgentToolResult,
  type BashOperations,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { killProcessTree } from "../claude-cli.ts";
import { PROVIDER_ID, resolvedModelId } from "../model-catalog.ts";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import { readOutputSchema, withReadOutput } from "./read-output.ts";
import {
  activePrimaryCwd,
  activeShellCwd,
  emitSteerMessage,
  emitTaskNotification,
  ensureTaskDir,
  ensureTaskOutputPath,
  generateTaskId,
  getSessionState,
  openLog,
  pipeToLog,
  isPathWithin,
} from "./state.ts";
import {
  changedSince,
  editSurroundings,
  fileRecord,
  followOwnFiles,
  hasSeen,
  MODIFIED_SINCE_READ,
  mustReadFirst,
  NOT_READ,
  recordFileState,
  replaceAt,
  shiftSeen,
  viewedFile,
} from "./file-state.ts";
import { backgroundTasksDisabled, isAttended, isForegroundSubagent } from "./subagent-env.ts";

const execFileAsync = promisify(execFile);

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const READ_MAX_FILE_BYTES = 256 * 1024;
/** What a Read may return unless Claude asks for more, in tokens of about 4 characters. */
const READ_MAX_TOKENS = 25_000;
/** A page stays this far below the limit, since the token count is an estimate. */
const READ_PAGE_SHARE = 0.85;
const PDF_MAX_PAGES_PER_REQUEST = 20;
const PDF_DEFAULT_MAX_PAGES = 10;
const BASH_DEFAULT_TIMEOUT_MS = 120_000;
const BASH_MAX_TIMEOUT_MS = 600_000;
const BASH_BG_DEFAULT_TIMEOUT_MS = 600_000;
const BASH_BG_MAX_TIMEOUT_MS = 7_200_000;

/** Claude Code's `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS`, which it reads as whole milliseconds. */
function timeoutSetting(name: "BASH_DEFAULT_TIMEOUT_MS" | "BASH_MAX_TIMEOUT_MS"): number {
  const text = process.env[name]?.trim() ?? "";
  return /^\d+$/u.test(text) ? Number(text) : 0;
}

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
export function numberLines(content: string, options: { offset?: number; limit?: number } = {}): NumberedText {
  const lines = content.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const totalLines = lines.length;
  const firstLine = Math.max(1, Math.floor(options.offset ?? 1));
  if (firstLine > totalLines) {
    throw new Error(`offset ${options.offset} is past the end of the file, which has ${totalLines} lines`);
  }
  const lastLine = options.limit === undefined ? totalLines : Math.min(totalLines, firstLine + Math.max(1, Math.floor(options.limit)) - 1);
  const text = lines
    .slice(firstLine - 1, lastLine)
    .map((line, index) => `${firstLine + index}\t${line}`)
    .join("\n");
  return { text, firstLine, lastLine, totalLines };
}

const READ_ANYWAY =
  "To read it anyway, up to what still fits in your context, call Read again with allow_large: true — only if you genuinely need all of it or the user asked for the whole file.";

/**
 * A file's text within Read's limit: without a range a longer file comes as its first page, and
 * a range that is too long is refused with one that isn't.
 */
export function readWithinLimit(content: string, path: string, range: { offset?: number; limit?: number }): NumberedText {
  const tokensOf = (text: string) => Math.round(text.length / 4);
  const pageChars = READ_MAX_TOKENS * 4 * READ_PAGE_SHARE;
  const lines = content.split("\n");
  const whole = range.offset === undefined && range.limit === undefined;
  const first = Math.max(1, Math.floor(range.offset ?? 1));
  const asked = whole ? lines : lines.slice(first - 1, range.limit === undefined ? undefined : first - 1 + Math.max(1, Math.floor(range.limit)));
  const tokens = tokensOf(whole ? content : asked.join("\n"));
  if (tokens <= READ_MAX_TOKENS) return numberLines(content, range);
  if (!whole) {
    let fitting = 0;
    for (let chars = 0; fitting < asked.length; fitting++) {
      chars += asked[fitting]!.length + 1;
      if (chars > pageChars) break;
    }
    const advice = fitting ? `With this offset, set limit to ${fitting} or less, or search for specific content.` : "Its lines are very long: search for specific content.";
    throw new Error(`File content (${tokens} tokens) exceeds maximum allowed tokens (${READ_MAX_TOKENS}). That count is for the range asked for. ${advice} ${READ_ANYWAY}`);
  }
  const page = Math.floor(((lines.length * READ_MAX_TOKENS) / tokens) * READ_PAGE_SHARE);
  if (page < 1) {
    const shown = content.slice(0, pageChars);
    const text =
      `${numberLines(shown).text}\n\n[Truncated: PARTIAL view — ${path}: showing the first ${shown.length} of ${content.length} characters (${tokens} tokens, cap ${READ_MAX_TOKENS}); this file has very long lines and cannot be paginated by line. ` +
      `Use Grep to find a specific section, or Read with offset/limit to page through it. ${READ_ANYWAY} Do NOT answer from this excerpt alone if the answer may be elsewhere in the file.]`;
    return { text, firstLine: 1, lastLine: 0, totalLines: lines.length };
  }
  const numbered = numberLines(content, { limit: page });
  return {
    ...numbered,
    text:
      `${numbered.text}\n\n[Truncated: PARTIAL view — ${path}: showing lines 1-${page} of ${lines.length} total (${tokens} tokens, cap ${READ_MAX_TOKENS}). ` +
      `Call Read with offset=${page + 1} limit=${page} for the next page, or Grep to find a specific section. ${READ_ANYWAY} Do NOT answer from this page alone if the answer may be further in the file.]`,
  };
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8_192).includes(0);
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/u, "")}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/u, "")}KB`;
  return `${bytes}B`;
}

function textResult(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined };
}

// ---------------------------------------------------------------- Jupyter notebooks

interface NotebookCell {
  id?: string;
  cell_type?: string;
  source?: string | string[];
  outputs?: Array<{
    output_type?: string;
    name?: string;
    text?: string | string[];
    data?: Record<string, string | string[]>;
    ename?: string;
    evalue?: string;
    traceback?: string[];
  }>;
}

function joinNotebookStrings(value: string | string[] | undefined): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join("");
  return "";
}

export function formatNotebookCells(rawJson: string): Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> {
  const notebook = JSON.parse(rawJson) as { cells?: NotebookCell[] };
  if (!Array.isArray(notebook.cells)) throw new Error("Invalid Jupyter notebook: missing cells array");

  const blocks: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
  const textParts: string[] = [];

  const flushText = () => {
    if (textParts.length) {
      blocks.push({ type: "text", text: textParts.join("\n") });
      textParts.length = 0;
    }
  };

  for (let index = 0; index < notebook.cells.length; index++) {
    const cell = notebook.cells[index]!;
    const id = cell.id || `cell-${index}`;
    const typeTag = cell.cell_type && cell.cell_type !== "code" ? `<cell_type>${cell.cell_type}</cell_type>` : "";
    const source = joinNotebookStrings(cell.source);
    textParts.push(`<cell id="${id}">${typeTag}${source}</cell id="${id}">`);

    for (const output of cell.outputs ?? []) {
      if (output.output_type === "stream") {
        const text = joinNotebookStrings(output.text);
        if (text) textParts.push(`\n${text}`);
      } else if (output.output_type === "execute_result" || output.output_type === "display_data") {
        const plain = joinNotebookStrings(output.data?.["text/plain"]);
        if (plain) textParts.push(`\n${plain}`);
        const png = joinNotebookStrings(output.data?.["image/png"]).replace(/\s+/gu, "");
        if (png) {
          flushText();
          blocks.push({ type: "image", data: png, mimeType: "image/png" });
        }
      } else if (output.output_type === "error") {
        const tb = Array.isArray(output.traceback) ? output.traceback.join("\n") : `${output.ename ?? "Error"}: ${output.evalue ?? ""}`;
        if (tb) textParts.push(`\n${tb}`);
      }
    }
  }
  flushText();
  return blocks.length ? blocks : [{ type: "text", text: "(Notebook has no cells.)" }];
}

// ---------------------------------------------------------------- PDF pages

export function parsePdfPageRange(pages: string): { first: number; last: number } {
  const trimmed = pages.trim();
  const match = /^(\d+)(?:\s*-\s*(\d+))?$/u.exec(trimmed);
  if (!match) throw new Error(`Invalid pages parameter "${pages}". Expected a page number or range like "1-5".`);
  const first = Number(match[1]);
  const last = match[2] ? Number(match[2]) : first;
  if (first < 1 || last < first) throw new Error(`Invalid page range "${pages}".`);
  if (last - first + 1 > PDF_MAX_PAGES_PER_REQUEST) {
    throw new Error(`Page range "${pages}" exceeds the maximum of ${PDF_MAX_PAGES_PER_REQUEST} pages per request.`);
  }
  return { first, last };
}

async function readPdfFile(
  filePath: string,
  sizeBytes: number,
  pages: string | undefined,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<undefined>> {
  const range = pages ? parsePdfPageRange(pages) : { first: 1, last: PDF_DEFAULT_MAX_PAGES };
  const temp = await mkdtemp(join(tmpdir(), "pi-claude-pdf-"));
  try {
    const prefix = join(temp, "page");
    try {
      await execFileAsync(
        "pdftoppm",
        ["-png", "-r", "150", "-f", String(range.first), "-l", String(range.last), filePath, prefix],
        { signal },
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        // If no explicit pages were requested, fall back to pdftotext when available.
        if (!pages) {
          try {
            const { stdout } = await execFileAsync("pdftotext", [filePath, "-"], { signal, maxBuffer: 2 * 1024 * 1024 });
            return textResult(`PDF file read: ${filePath} (${sizeBytes} bytes)\n\n${stdout.trim() || "(No extractable text.)"}`);
          } catch {
            // Fall through to poppler hint below.
          }
        }
        throw new Error(
          "pdftoppm is not installed. Install poppler-utils (e.g. `brew install poppler` or `apt-get install poppler-utils`) to enable PDF page rendering.",
        );
      }
      throw error;
    }

    const files = (await readdir(temp))
      .filter((name) => name.endsWith(".png"))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
      { type: "text", text: `PDF file read: ${filePath} (${sizeBytes} bytes, ${files.length} page${files.length === 1 ? "" : "s"} rendered)` },
    ];
    for (const file of files) {
      const raw = await readFile(join(temp, file));
      const base64 = raw.toString("base64");
      try {
        const resized = await resizeImage(raw, "image/png");
        if (resized) content.push({ type: "image", data: resized.data, mimeType: resized.mimeType });
        else content.push({ type: "image", data: base64, mimeType: "image/png" });
      } catch {
        content.push({ type: "image", data: base64, mimeType: "image/png" });
      }
    }
    return { content, details: undefined };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- Schemas (matching Claude Code exactly)

const readParameters = Type.Object(
  {
    file_path: Type.String({ description: "The absolute path to the file to read" }),
    offset: Type.Optional(Type.Number({ description: "The line number to start reading from. Only provide if the file is too large to read at once" })),
    limit: Type.Optional(Type.Number({ description: "The number of lines to read. Only provide if the file is too large to read at once." })),
    pages: Type.Optional(Type.String({ description: 'Page range for PDF files (e.g., "1-5", "3", "10-20"). Only applicable to PDF files. Maximum 20 pages per request.' })),
    allow_large: Type.Optional(Type.Boolean({ description: "Bypass the default file size cap when reading a large file." })),
  },
  { additionalProperties: false },
);

const editParameters = Type.Object(
  {
    file_path: Type.String({ description: "The absolute path to the file to modify" }),
    old_string: Type.String({ description: "The text to replace" }),
    new_string: Type.String({ description: "The text to replace it with (must be different from old_string)" }),
    replace_all: Type.Optional(Type.Boolean({ description: "Replace all occurrences of old_string (default false)" })),
  },
  { additionalProperties: false },
);

const writeParameters = Type.Object(
  {
    file_path: Type.String({ description: "The absolute path to the file to write (must be absolute, not relative)" }),
    content: Type.String({ description: "The content to write to the file" }),
  },
  { additionalProperties: false },
);

const bashParameters = Type.Object(
  {
    command: Type.String({ description: "The command to execute" }),
    timeout: Type.Optional(Type.Number({ description: "Optional timeout in milliseconds (max 600000)" })),
    description: Type.Optional(Type.String({ description: "Clear, concise description of what this command does in active voice." })),
    run_in_background: Type.Optional(Type.Boolean({ description: "Set to true to run this command in the background." })),
    dangerouslyDisableSandbox: Type.Optional(Type.Boolean({ description: "Set this to true to dangerously override sandbox mode and run commands without sandboxing." })),
  },
  { additionalProperties: false },
);

// ---------------------------------------------------------------- Read

async function readFileForClaude(
  toolCallId: string,
  params: Static<typeof readParameters>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
): Promise<AgentToolResult<unknown>> {
  const cwd = activePrimaryCwd(ctx);
  const path = resolveToolPath(cwd, params.file_path);
  const info = await stat(path).catch(() => undefined);
  if (!info) {
    throw new Error(`File does not exist. Note: your current working directory is ${cwd}.`);
  }
  if (info.isDirectory()) {
    throw new Error(`EISDIR: illegal operation on a directory, read '${path}'`);
  }
  const extension = extname(path).toLowerCase();
  if (extension === ".pdf" || params.pages !== undefined) {
    const result = await readPdfFile(path, info.size, params.pages, signal);
    await recordFileState(ctx, path, params.pages !== undefined ? { seen: [] } : {});
    return result;
  }
  if (IMAGE_EXTENSIONS.has(extension)) {
    const result = await createReadToolDefinition(cwd).execute(toolCallId, { path }, signal, undefined, ctx);
    await recordFileState(ctx, path);
    return result;
  }
  const buffer = await readFile(path);
  if (looksBinary(buffer)) {
    throw new Error(
      `<tool_use_error>This tool cannot read binary files. The file appears to be a binary ${extension || "unknown"} file. ` +
        "Use a skill for this file type if one is available, or a shell command or script that can read the format.</tool_use_error>",
    );
  }
  if (extension === ".ipynb") {
    try {
      const blocks = formatNotebookCells(buffer.toString("utf8"));
      await recordFileState(ctx, path);
      return { content: blocks, details: undefined };
    } catch {
      // Fall through to plain text if the .ipynb isn't valid JSON.
    }
  }
  if (buffer.length === 0) {
    await recordFileState(ctx, path);
    return textResult("<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>");
  }
  if (
    params.offset === undefined &&
    params.limit === undefined &&
    !params.allow_large &&
    buffer.length > READ_MAX_FILE_BYTES
  ) {
    throw new Error(
      `File content (${formatByteSize(buffer.length)}) exceeds maximum allowed size (256KB). ` +
        "Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file. " +
        "To read it anyway, up to what still fits in your context, call Read again with allow_large: true — " +
        "only if you genuinely need all of it or the user asked for the whole file.",
    );
  }
  const text = buffer.toString("utf8");
  const totalLines = text.split("\n").length;
  if (params.offset !== undefined && Math.floor(params.offset) > totalLines) {
    await recordFileState(ctx, path, { seen: [] });
    return textResult(
      `<system-reminder>Warning: the file exists but is shorter than the provided offset (${params.offset}). The file has ${totalLines} lines.</system-reminder>`,
    );
  }
  const range = { ...(params.offset === undefined ? {} : { offset: params.offset }), ...(params.limit === undefined ? {} : { limit: params.limit }) };
  const numbered = params.allow_large ? numberLines(text, range) : readWithinLimit(text, path, range);
  const whole = numbered.firstLine === 1 && numbered.lastLine === numbered.totalLines;
  await recordFileState(ctx, path, whole ? {} : { seen: [...((await stillKnown(ctx, path))?.seen ?? []), [numbered.firstLine, numbered.lastLine]] });
  return textResult(numbered.text);
}

export const claudeReadTool = defineTool({
  name: "Read",
  label: "Read",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Read,
  parameters: readParameters,
  outputSchema: readOutputSchema,
  defaultActive: false,
  async execute(toolCallId, params, signal, _onUpdate, ctx) {
    return withReadOutput(await readFileForClaude(toolCallId, params, signal, ctx));
  },
});

// ---------------------------------------------------------------- Edit

const STATE_IS_CURRENT = " (file state is current in your context — no need to Read it back)";

/** What Claude has seen of a file, unless the file has changed since. */
async function stillKnown(ctx: Partial<ExtensionToolContext>, path: string) {
  const record = fileRecord(ctx, path);
  return record && !(await changedSince(record, path)) ? record : undefined;
}

/** Replace every occurrence of `oldString`. Exported for tests. */
export function replaceAll(content: string, oldString: string, newString: string): { content: string; count: number } {
  if (!oldString) throw new Error("old_string must not be empty when replace_all is true.");
  const count = content.split(oldString).length - 1;
  if (count === 0) throw new Error(`<tool_use_error>String to replace not found in file.\nString: ${oldString}</tool_use_error>`);
  return { content: content.split(oldString).join(newString), count };
}

export const claudeEditTool = defineTool({
  name: "Edit",
  label: "Edit",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Edit,
  parameters: editParameters,
  defaultActive: false,
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const cwd = activePrimaryCwd(ctx);
    const path = resolveToolPath(cwd, params.file_path);
    if (params.old_string === params.new_string) {
      throw new Error("<tool_use_error>No changes to make: old_string and new_string are exactly the same.</tool_use_error>");
    }
    if (params.old_string === "") {
      // An empty old_string creates a new file, as in Claude Code.
      if (await stat(path).catch(() => undefined)) {
        throw new Error("<tool_use_error>Cannot create new file - file already exists.</tool_use_error>");
      }
      return withFileMutationQueue(path, async () => {
        signal?.throwIfAborted();
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, params.new_string, "utf8");
        await recordFileState(ctx, path, { own: true });
        return textResult(`The file ${params.file_path} has been updated successfully.${STATE_IS_CURRENT}`);
      });
    }

    return withFileMutationQueue(path, async () => {
      signal?.throwIfAborted();
      const info = await stat(path).catch(() => undefined);
      if (!info) throw new Error(`<tool_use_error>File does not exist. Note: your current working directory is ${cwd}.</tool_use_error>`);
      const record = fileRecord(ctx, path);
      if (!record && mustReadFirst(ctx.model?.id)) throw new Error(NOT_READ);
      const modified = !!record && (await changedSince(record, path));

      const original = await readFile(path, "utf8");
      // Text that is deleted takes the line break after it along.
      const lineGoes = params.new_string === "" && !params.old_string.endsWith("\n") && original.includes(`${params.old_string}\n`);
      const oldText = lineGoes ? `${params.old_string}\n` : params.old_string;
      const offsets: number[] = [];
      for (let at = original.indexOf(oldText); at >= 0; at = original.indexOf(oldText, at + oldText.length)) offsets.push(at);
      if (!offsets.length) {
        if (modified) throw new Error(MODIFIED_SINCE_READ);
        throw new Error(`<tool_use_error>String to replace not found in file.\nString: ${params.old_string}</tool_use_error>`);
      }
      if (offsets.length > 1 && !params.replace_all) {
        throw new Error(
          `<tool_use_error>Found ${offsets.length} matches of the string to replace, but replace_all is false. ` +
            "To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\n" +
            `String: ${params.old_string}</tool_use_error>`,
        );
      }

      const { next, regions } = replaceAt(original, offsets, oldText, params.new_string);
      await writeFile(path, next, "utf8");
      const seen = hasSeen(record, regions);
      // Others' changes are somewhere in the file, so what Claude read no longer counts.
      const known = modified ? [] : record?.seen ? shiftSeen(record.seen, regions) : record ? undefined : [];
      await recordFileState(ctx, path, { own: true, ...(known ? { seen: known } : {}) });

      let text = params.replace_all
        ? `The file ${params.file_path} has been updated. All occurrences were successfully replaced.`
        : `The file ${params.file_path} has been updated successfully.`;
      if (modified) {
        text +=
          " (note: the file had been modified on disk since you last read it — the edit applied cleanly, but the file contains other changes not in your context. " +
          "Read it before edits that depend on surrounding content.)";
      } else if (record && !record.seen) text += STATE_IS_CURRENT;
      if (!seen) text += `\n\n${editSurroundings(next, regions)}`;
      return textResult(text);
    });
  },
});

// ---------------------------------------------------------------- Write

export const claudeWriteTool = defineTool({
  name: "Write",
  label: "Write",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Write,
  parameters: writeParameters,
  defaultActive: false,
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const cwd = activePrimaryCwd(ctx);
    const path = resolveToolPath(cwd, params.file_path);
    return withFileMutationQueue(path, async () => {
      signal?.throwIfAborted();
      const existing = await stat(path).catch(() => undefined);
      if (existing) {
        const record = fileRecord(ctx, path);
        if (!record && mustReadFirst(ctx.model?.id)) throw new Error(NOT_READ);
        if (record && (await changedSince(record, path))) throw new Error(MODIFIED_SINCE_READ);
      }
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, params.content, "utf8");
      await recordFileState(ctx, path, { own: true });
      return textResult(
        existing
          ? `The file ${params.file_path} has been updated successfully.${STATE_IS_CURRENT}`
          : `File created successfully at: ${params.file_path}${STATE_IS_CURRENT}`,
      );
    });
  },
});

// ---------------------------------------------------------------- Bash

const givenTimeout = (timeoutMs: number | undefined) => (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined);

/** Claude Code's Bash timeout in milliseconds, as whole seconds for Pi's bash tool. */
export function bashTimeoutSeconds(timeoutMs: number | undefined): number {
  const standard = timeoutSetting("BASH_DEFAULT_TIMEOUT_MS") || BASH_DEFAULT_TIMEOUT_MS;
  const longest = Math.max(BASH_MAX_TIMEOUT_MS, standard, timeoutSetting("BASH_MAX_TIMEOUT_MS"));
  return Math.ceil(Math.min(givenTimeout(timeoutMs) ?? standard, longest) / 1_000);
}

/** How long a command may run in the background. Where someone works, as long as it likes. */
function backgroundLimitMs(ctx: ExtensionToolContext, timeoutMs?: number): number | undefined {
  if (isAttended(ctx.mode, ctx)) return undefined;
  // Neither variable can shorten a limit.
  const standard = Math.max(BASH_BG_DEFAULT_TIMEOUT_MS, timeoutSetting("BASH_DEFAULT_TIMEOUT_MS"));
  const longest = Math.max(BASH_BG_MAX_TIMEOUT_MS, standard, timeoutSetting("BASH_MAX_TIMEOUT_MS"));
  return Math.min(givenTimeout(timeoutMs) ?? standard, longest);
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

/** `1m 30s`, `10m`, `1s`, as Claude Code writes durations. */
export function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1_000)}s`;
  const seconds = Math.round(ms / 1_000);
  const parts = [
    [Math.floor(seconds / 3_600), "h"],
    [Math.floor((seconds % 3_600) / 60), "m"],
    [seconds % 60, "s"],
  ] as const;
  return parts.flatMap(([value, unit]) => (value ? [`${value}${unit}`] : [])).join(" ");
}

const BACKGROUND_LIMIT_NOTE =
  "If the work in progress still needs it, start it again with `run_in_background` and a longer `timeout`. If it already had the longest `timeout` allowed, do not restart it. " +
  "Either way, report that it was stopped. The user can raise the longest `timeout` allowed with BASH_MAX_TIMEOUT_MS in Claude Code's environment or settings; exporting it in a shell command has no effect.";

interface BackgroundCommand {
  taskId: string;
  toolCallId: string;
  command: string;
  description?: string;
  outputFile: string;
  /** Unset where commands may run on. */
  maxMs?: number;
  /** Settles with the command's exit code. */
  running: Promise<{ exitCode: number | null }>;
  kill: () => void;
}

/** Follow a command that runs in the background, and tell Claude when it ends. */
function trackBackgroundCommand(ctx: ExtensionToolContext, input: BackgroundCommand): void {
  const { taskId, toolCallId, command, outputFile, maxMs, kill } = input;
  const label = input.description?.trim() || command;
  const state = getSessionState(ctx);
  let finished = false;
  const finish = (status: "completed" | "failed" | "stopped", notice?: { status: "completed" | "failed" | "killed"; summary: string; note?: string }) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    const entry = state.bgTasks.get(taskId);
    if (entry) entry.status = status;
    if (notice) emitTaskNotification({ taskId, toolUseId: toolCallId, outputFile, ...notice }, { ctx });
  };
  const timer = maxMs === undefined ? undefined : setTimeout(() => {
    finish("stopped", {
      status: "killed",
      summary: `Background command "${label}" was stopped after reaching its background time limit`,
      note: BACKGROUND_LIMIT_NOTE,
    });
    kill();
  }, maxMs);
  timer?.unref();
  input.running.then(
    ({ exitCode }) => {
      if (exitCode === 0) finish("completed", { status: "completed", summary: `Background command "${label}" completed (exit code 0)` });
      else finish("failed", { status: "failed", summary: `Background command "${label}" failed with exit code ${exitCode ?? 1}` });
    },
    (error: Error) => finish("failed", { status: "failed", summary: `Background command "${label}" failed to start: ${error.message}` }),
  );
  state.bgTasks.set(taskId, {
    id: taskId,
    toolUseId: toolCallId,
    type: "local_bash",
    command,
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    outputFile,
    status: "running",
    stop: () => {
      finish("stopped");
      kill();
    },
  });
}

const FOREGROUND_SUBAGENT_NOTICE =
  "If it exits while you are still working you will be notified, but it is terminated when you give your final response and no notification can follow that — so do not end your turn to wait for it; if you need its result, wait for it before giving your final response. ";
const limited = (maxMs: number | undefined) => (maxMs === undefined ? {} : { maxMs });
const CHECK_OUTPUT = "To check interim output, use Read on that file path.";

async function runBackgroundBash(
  toolCallId: string,
  { command, description, timeout: timeoutMs }: { command: string; description?: string; timeout?: number },
  ctx: ExtensionToolContext,
): Promise<AgentToolResult<undefined>> {
  const taskId = generateTaskId("b");
  const outputFile = await ensureTaskOutputPath(ctx, taskId);
  const shellConfig = getShellConfig();
  const child = spawn(shellConfig.shell, [...shellConfig.args, command], {
    cwd: activeShellCwd(ctx),
    env: process.env,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closeLog = pipeToLog(child, openLog(outputFile));
  const running = new Promise<{ exitCode: number | null }>((done, failed) => {
    child.once("error", failed);
    child.once("close", (exitCode) => done({ exitCode }));
  }).finally(closeLog);
  trackBackgroundCommand(ctx, {
    taskId,
    toolCallId,
    command,
    ...(description ? { description } : {}),
    outputFile,
    ...limited(backgroundLimitMs(ctx, timeoutMs)),
    running,
    kill: () => killProcessTree(child),
  });

  const text =
    `Command running in background with ID: ${taskId}. Output is being written to: ${outputFile}. ` +
    (isForegroundSubagent(ctx)
      ? `${FOREGROUND_SUBAGENT_NOTICE}${CHECK_OUTPUT}`
      : isAttended(ctx.mode, ctx)
        ? "You will be notified when it completes — do not poll that file or sleep while waiting. Read the file only if the user asks for progress, or if you need a line it prints before you can go on, such as a server's ready line or port."
        : `You will be notified when it completes. ${CHECK_OUTPUT}`);
  return {
    content: [{ type: "text", text }],
    details: undefined,
    structuredContent: {
      output: text,
      truncated: false,
      exit_code: 0,
      wall_time_seconds: 0,
    },
  } as AgentToolResult<undefined>;
}

/** Output of a running command kept to go into its file, should it move to the background. */
const MAX_KEPT_BYTES = 8 * 1024 * 1024;

interface TimedShell {
  operations: BashOperations;
  /** Set when the command ran into its timeout: what Claude is told about that. */
  outcome: { moved?: string; killedOutput?: string };
}

/**
 * Pi's shell, except that a command that reaches its timeout goes on in the background, as in
 * Claude Code, unless background tasks are off: then it is stopped.
 */
function timedShell(ctx: ExtensionToolContext, call: { toolCallId: string; command: string; description?: string; timeoutMs: number }): TimedShell {
  const outcome: TimedShell["outcome"] = {};
  const local = createLocalBashOperations();
  const exec: BashOperations["exec"] = (command, cwd, options) => {
    const control = new AbortController();
    const forward = () => control.abort();
    options.signal?.addEventListener("abort", forward, { once: true });
    if (options.signal?.aborted) forward();
    let kept: Buffer[] = [];
    let keptBytes = 0;
    let sink = (data: Buffer) => {
      kept.push(data);
      keptBytes += data.length;
      while (keptBytes > MAX_KEPT_BYTES && kept.length > 1) keptBytes -= kept.shift()!.length;
      options.onData(data);
    };
    const running = local.exec(command, cwd, { ...options, timeout: undefined, signal: control.signal, onData: (data) => sink(data) });
    return new Promise((done, failed) => {
      const moveToBackground = async () => {
        const taskId = generateTaskId("b");
        const outputFile = await ensureTaskOutputPath(ctx, taskId);
        options.signal?.removeEventListener("abort", forward);
        const outStream = openLog(outputFile);
        const hadOutput = keptBytes > 0;
        for (const data of kept) outStream.write(data);
        kept = [];
        sink = (data) => void outStream.write(data);
        const maxMs = backgroundLimitMs(ctx);
        trackBackgroundCommand(ctx, {
          taskId,
          toolCallId: call.toolCallId,
          command: call.command,
          ...(call.description ? { description: call.description } : {}),
          outputFile,
          ...limited(maxMs),
          running: running.finally(() => outStream.end()),
          kill: forward,
        });
        outcome.moved =
          `Command did not complete within its ${formatDuration(call.timeoutMs)} timeout and was moved to the background (ID: ${taskId}). Output is being written to: ${outputFile}. ` +
          (isForegroundSubagent(ctx)
            ? FOREGROUND_SUBAGENT_NOTICE
            : `You will be notified when it completes. ${maxMs === undefined ? "" : `If it is still running after ${formatDuration(maxMs)} in the background, it will be stopped and you will be notified. `}`) +
          "It is running now: do not start a second copy while it runs. " +
          (hadOutput
            ? ""
            : "No output had been read from it when it was moved. A program that buffers its output, or a pipe into one such as tail, can keep the output file empty until the command finishes. ") +
          CHECK_OUTPUT;
        done({ exitCode: 0 });
      };
      const timer = setTimeout(() => {
        if (options.signal?.aborted) return;
        if (backgroundTasksDisabled()) {
          outcome.killedOutput = Buffer.concat(kept).toString("utf8").trim();
          forward();
        } else moveToBackground().catch(failed);
      }, call.timeoutMs);
      running.then(done, failed).finally(() => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", forward);
      });
    });
  };
  return { operations: { exec }, outcome };
}

const bashOutputSchema = createBashToolDefinition(process.cwd()).outputSchema;

const SLOW_COMMAND_MS = 15_000;
const SLOW_COMMAND_PAUSE_MS = 60_000;
/** Anthropic's text, which Claude Code sends too: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6#slow-commands */
export const SLOW_COMMAND_REMINDER =
  "One of your commands was slow. From now on, make slow commands finish sooner. Still run every test and check you normally would, just as often, including the slow ones. " +
  "Split slow commands, such as test suites, into parts that don't depend on each other and run them at the same time in one tool call. " +
  "When you write a script to check or measure something, make it finish in about a minute, unless you need a longer run to get a reliable answer. " +
  "Don't save time in a way that could overload the computer, damage the user's project, or make the results less reliable. " +
  "Before deleting something you didn't create, look at what it contains, and ask first if it holds anything the user didn't mention. " +
  "Still ask for authorization when you normally would, and keep working if the user asked you to.";

/** As in Claude Code 2.1.357: on Opus 5.6, after a command of 15 seconds or more, at most once a minute. */
export function remindOfSlowCommand(ctx: ExtensionToolContext, startedAt: number, now = Date.now()): void {
  const { model } = ctx;
  if (now - startedAt < SLOW_COMMAND_MS || model?.provider !== PROVIDER_ID || !/claude-opus-5[-.]6(?!\d)/u.test(resolvedModelId(model))) return;
  const state = getSessionState(ctx);
  if (now - (state.slowCommandToldAt ?? -Infinity) < SLOW_COMMAND_PAUSE_MS) return;
  state.slowCommandToldAt = now;
  emitSteerMessage("claude-code-slow-command", `<system-reminder>\n${SLOW_COMMAND_REMINDER}\n</system-reminder>`, ctx);
}

export const claudeBashTool = defineTool({
  name: "Bash",
  label: "Bash",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Bash,
  parameters: bashParameters,
  // Pi's bash result for codemode scripts: `{ output, exit_code, ... }`, also for a
  // non-zero exit code, instead of the text and a rejected call.
  outputSchema: bashOutputSchema,
  defaultActive: false,
  async execute(toolCallId, params, signal, onUpdate, ctx) {
    if (params.run_in_background && !backgroundTasksDisabled()) {
      return runBackgroundBash(toolCallId, params, ctx);
    }

    const state = getSessionState(ctx);
    const primaryCwd = await realpath(activePrimaryCwd(ctx)).catch(() => resolve(activePrimaryCwd(ctx)));
    const runCwd = activeShellCwd(ctx);
    const timeoutMs = bashTimeoutSeconds(params.timeout) * 1_000;
    const shell = timedShell(ctx, {
      toolCallId,
      command: params.command,
      ...(params.description ? { description: params.description } : {}),
      timeoutMs,
    });
    const followFiles = await followOwnFiles(ctx);
    const startedAt = Date.now();

    // Track persistent `cd` on POSIX shells inside the private 0700 session folder without altering exit code.
    let pwdFile: string | undefined;
    let wrappedCommand = params.command;
    if (process.platform !== "win32") {
      const taskDir = await ensureTaskDir(ctx).catch(() => tmpdir());
      pwdFile = join(taskDir, `pwd-${generateTaskId("p")}`);
      wrappedCommand = `trap 'pwd -P > ${shellSingleQuote(pwdFile)} 2>/dev/null || true' EXIT\n${params.command}`;
    }

    try {
      const result = await createBashToolDefinition(runCwd, { operations: shell.operations })
        .execute(toolCallId, { command: wrappedCommand }, signal, onUpdate as never, { ...ctx, cwd: runCwd })
        .catch((error: unknown) => {
          if (shell.outcome.killedOutput === undefined) throw error;
          const output = shell.outcome.killedOutput;
          throw new Error(`Exit code 143\n${output ? `${output}\n` : ""}Command timed out after ${formatDuration(timeoutMs)}`);
        });
      await followFiles();

      const structured = (result as { structuredContent?: { exit_code?: number; output?: string } }).structuredContent;
      const exitCode = structured?.exit_code ?? ((result as { isError?: boolean }).isError ? 1 : 0);
      let cwdResetNote = "";

      if (pwdFile && exitCode === 0) {
        const nextCwdRaw = (await readFile(pwdFile, "utf8").catch(() => "")).trim();
        if (nextCwdRaw) {
          const nextCwd = await realpath(nextCwdRaw).catch(() => resolve(nextCwdRaw));
          if (isPathWithin(primaryCwd, nextCwd)) {
            state.shellCwd = nextCwd;
          } else {
            state.shellCwd = primaryCwd;
            cwdResetNote = `Shell cwd was reset to ${primaryCwd}`;
          }
        }
      }

      const rawText = result.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("\n");

      if (exitCode !== 0) {
        // Strip Pi's trailing "Command exited with code N" so we match Claude Code's "Exit code N\n..." format.
        const body = rawText.replace(/\n*Command exited with code \d+\s*$/u, "").trim().replace(/^\(no output\)$/u, "");
        const formatted = body ? `Exit code ${exitCode}\n${body}` : `Exit code ${exitCode}`;
        return {
          ...result,
          content: [{ type: "text", text: formatted }],
          isError: true,
        } as typeof result;
      }

      const trimmed = rawText === "(no output)" ? "" : rawText;
      const viewed = trimmed ? viewedFile(params.command) : undefined;
      if (viewed) {
        const path = resolveToolPath(runCwd, viewed.path);
        const known = await stillKnown(ctx, path);
        if (!viewed.seen) await recordFileState(ctx, path);
        else if (!known || known.seen) await recordFileState(ctx, path, { seen: [...(known?.seen ?? []), ...viewed.seen] });
      }
      let formatted: string;
      if (shell.outcome.moved) formatted = trimmed ? `${trimmed.trimEnd()}\n${shell.outcome.moved}` : shell.outcome.moved;
      else if (trimmed && cwdResetNote) formatted = `${trimmed}\n${cwdResetNote}`;
      else if (trimmed) formatted = trimmed;
      else if (cwdResetNote) formatted = cwdResetNote;
      else formatted = "(Bash completed with no output)";

      return {
        ...result,
        content: [{ type: "text", text: formatted }],
      };
    } finally {
      if (pwdFile) await rm(pwdFile, { force: true }).catch(() => undefined);
      if (!signal?.aborted) remindOfSlowCommand(ctx, startedAt);
    }
  },
});
