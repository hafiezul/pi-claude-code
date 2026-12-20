import { execFile, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  createBashToolDefinition,
  createReadToolDefinition,
  defineTool,
  getShellConfig,
  resizeImage,
  withFileMutationQueue,
  type AgentToolResult,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { killProcessTree } from "../claude-cli.ts";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import {
  activePrimaryCwd,
  activeShellCwd,
  emitTaskNotification,
  ensureTaskDir,
  ensureTaskOutputPath,
  generateTaskId,
  getSessionState,
  isPathWithin,
} from "./state.ts";

const execFileAsync = promisify(execFile);

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const MAX_LINE_CHARS = 2_000;
const READ_MAX_FILE_BYTES = 256 * 1024;
/** ~25,000 tokens (~4 bytes/token) default Read response budget, matching Claude Code. */
const READ_DEFAULT_MAX_BYTES = 100_000;
const PDF_MAX_PAGES_PER_REQUEST = 20;
const PDF_DEFAULT_MAX_PAGES = 10;
const BASH_DEFAULT_TIMEOUT_MS = 120_000;
const BASH_MAX_TIMEOUT_MS = 600_000;
const BASH_BG_DEFAULT_TIMEOUT_MS = 600_000;
const BASH_BG_MAX_TIMEOUT_MS = 7_200_000;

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
  const maxLines = options.limit !== undefined ? Math.max(1, Math.floor(options.limit)) : Infinity;
  const maxBytes = options.allowLarge ? Infinity : READ_DEFAULT_MAX_BYTES;

  const output: string[] = [];
  let bytes = 0;
  let lineNumber = firstLine;
  for (; lineNumber <= totalLines && output.length < maxLines; lineNumber++) {
    let line = lines[lineNumber - 1]!;
    if (!options.allowLarge && line.length > MAX_LINE_CHARS) {
      line = `${line.slice(0, MAX_LINE_CHARS)}… [line cut at ${MAX_LINE_CHARS} characters]`;
    }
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

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

function textResult(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined };
}

async function recordFileState(ctx: Partial<ExtensionToolContext>, filePath: string, partial = false): Promise<void> {
  const info = await stat(filePath).catch(() => undefined);
  if (!info) return;
  getSessionState(ctx).readFiles.set(resolve(filePath), {
    mtimeMs: info.mtimeMs,
    size: info.size,
    partial,
  });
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

export const claudeReadTool = defineTool({
  name: "Read",
  label: "Read",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Read,
  parameters: readParameters,
  defaultActive: false,
  async execute(toolCallId, params, signal, onUpdate, ctx) {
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
      await recordFileState(ctx, path, params.pages !== undefined);
      return result;
    }
    if (IMAGE_EXTENSIONS.has(extension)) {
      const result = await createReadToolDefinition(cwd).execute(toolCallId, { path }, signal, onUpdate as never, ctx);
      await recordFileState(ctx, path, false);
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
        await recordFileState(ctx, path, false);
        return { content: blocks, details: undefined };
      } catch {
        // Fall through to plain text if the .ipynb isn't valid JSON.
      }
    }
    if (buffer.length === 0) {
      await recordFileState(ctx, path, false);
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
      await recordFileState(ctx, path, true);
      return textResult(
        `<system-reminder>Warning: the file exists but is shorter than the provided offset (${params.offset}). The file has ${totalLines} lines.</system-reminder>`,
      );
    }
    const numbered = numberLines(text, {
      offset: params.offset,
      limit: params.limit,
      allowLarge: params.allow_large,
    });
    await recordFileState(ctx, path, numbered.firstLine > 1 || numbered.lastLine < numbered.totalLines);
    return textResult(numbered.text);
  },
});

// ---------------------------------------------------------------- Edit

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
        throw new Error(`<tool_use_error>${path} already exists. Give the text to replace in old_string, or use Write.</tool_use_error>`);
      }
      return withFileMutationQueue(path, async () => {
        signal?.throwIfAborted();
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, params.new_string, "utf8");
        await recordFileState(ctx, path, false);
        return textResult(
          `The file ${path} has been updated successfully. (file state is current in your context — no need to Read it back)`,
        );
      });
    }

    return withFileMutationQueue(path, async () => {
      signal?.throwIfAborted();
      const info = await stat(path).catch(() => undefined);
      if (!info) throw new Error(`<tool_use_error>File does not exist: ${path}</tool_use_error>`);
      const prev = getSessionState(ctx).readFiles.get(resolve(path));
      if (!prev) {
        throw new Error("<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>");
      }
      const modifiedOnDisk = info.mtimeMs !== prev.mtimeMs || info.size !== prev.size;

      const original = await readFile(path, "utf8");
      const parts = original.split(params.old_string);
      const count = parts.length - 1;
      if (count === 0) {
        throw new Error(`<tool_use_error>String to replace not found in file.\nString: ${params.old_string}</tool_use_error>`);
      }
      if (count > 1 && !params.replace_all) {
        throw new Error(
          `<tool_use_error>Found ${count} matches of the string to replace, but replace_all is false. ` +
            "To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\n" +
            `String: ${params.old_string}</tool_use_error>`,
        );
      }

      const next = params.replace_all
        ? parts.join(params.new_string)
        : parts[0]! + params.new_string + parts.slice(1).join(params.old_string);
      await writeFile(path, next, "utf8");
      await recordFileState(ctx, path, false);

      if (modifiedOnDisk) {
        return textResult(
          `The file ${path} has been updated successfully. (note: the file had been modified on disk since you last read it — ` +
            "the edit applied cleanly, but the file contains other changes not in your context. Read it before edits that depend on surrounding content.)",
        );
      }
      if (params.replace_all) {
        return textResult(
          `The file ${path} has been updated. All occurrences were successfully replaced. (file state is current in your context — no need to Read it back)`,
        );
      }
      return textResult(`The file ${path} has been updated successfully.`);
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
      if (existing && !getSessionState(ctx).readFiles.has(resolve(path))) {
        throw new Error("<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>");
      }
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, params.content, "utf8");
      await recordFileState(ctx, path, false);
      if (existing) {
        return textResult(
          `The file ${path} has been updated successfully. (file state is current in your context — no need to Read it back)`,
        );
      }
      return textResult(
        `File created successfully at: ${path} (file state is current in your context — no need to Read it back)`,
      );
    });
  },
});

// ---------------------------------------------------------------- Bash

/** Claude Code's Bash timeout in milliseconds, as whole seconds for Pi's bash tool. */
export function bashTimeoutSeconds(timeoutMs: number | undefined): number {
  const requested = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : BASH_DEFAULT_TIMEOUT_MS;
  return Math.ceil(Math.min(requested, BASH_MAX_TIMEOUT_MS) / 1_000);
}

function bashBackgroundTimeoutMs(timeoutMs: number | undefined): number {
  const requested = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : BASH_BG_DEFAULT_TIMEOUT_MS;
  return Math.min(requested, BASH_BG_MAX_TIMEOUT_MS);
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

async function runBackgroundBash(
  toolCallId: string,
  command: string,
  timeoutMs: number | undefined,
  ctx: ExtensionToolContext,
): Promise<AgentToolResult<undefined>> {
  const taskId = generateTaskId("b");
  const outputFile = await ensureTaskOutputPath(ctx, taskId);
  const cwd = activeShellCwd(ctx);
  const maxMs = bashBackgroundTimeoutMs(timeoutMs);
  const shellConfig = getShellConfig();
  const outStream = createWriteStream(outputFile, { flags: "w" });

  const child = spawn(shellConfig.shell, [...shellConfig.args, command], {
    cwd,
    env: process.env,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.pipe(outStream, { end: false });
  child.stderr?.pipe(outStream, { end: false });

  const state = getSessionState(ctx);
  let finished = false;
  let timedOut = false;

  const finish = (status: "completed" | "failed" | "stopped", summary: string, notify: boolean) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    outStream.end();
    const entry = state.bgTasks.get(taskId);
    if (entry) entry.status = status;
    if (notify) {
      emitTaskNotification({
        taskId,
        toolUseId: toolCallId,
        outputFile,
        status: status === "completed" ? "completed" : "failed",
        summary,
      });
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child);
    finish("failed", `Background command "${command}" timed out after ${Math.round(maxMs / 1000)}s`, true);
  }, maxMs);
  timer.unref();

  child.once("error", (error) => {
    finish("failed", `Background command "${command}" failed to start: ${error.message}`, true);
  });

  child.once("close", (code) => {
    if (timedOut) return;
    const exitCode = code ?? 1;
    if (exitCode === 0) {
      finish("completed", `Background command "${command}" completed (exit code 0)`, true);
    } else {
      finish("failed", `Background command "${command}" failed with exit code ${exitCode}`, true);
    }
  });

  state.bgTasks.set(taskId, {
    id: taskId,
    toolUseId: toolCallId,
    type: "local_bash",
    command,
    outputFile,
    status: "running",
    stop: () => {
      finish("stopped", `Background command "${command}" stopped`, false);
      killProcessTree(child);
    },
  });

  const text =
    `Command running in background with ID: ${taskId}. Output is being written to: ${outputFile}. ` +
    "You will be notified when it completes. To check interim output, use Read on that file path.";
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

const bashOutputSchema = createBashToolDefinition(process.cwd()).outputSchema;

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
    if (params.run_in_background) {
      return runBackgroundBash(toolCallId, params.command, params.timeout, ctx);
    }

    const state = getSessionState(ctx);
    const primaryCwd = await realpath(activePrimaryCwd(ctx)).catch(() => resolve(activePrimaryCwd(ctx)));
    const runCwd = activeShellCwd(ctx);
    const timeoutSeconds = bashTimeoutSeconds(params.timeout);

    // Track persistent `cd` on POSIX shells inside the private 0700 session folder without altering exit code.
    let pwdFile: string | undefined;
    let wrappedCommand = params.command;
    if (process.platform !== "win32") {
      const taskDir = await ensureTaskDir(ctx).catch(() => tmpdir());
      pwdFile = join(taskDir, `pwd-${generateTaskId("p")}`);
      wrappedCommand = `trap 'pwd -P > ${shellSingleQuote(pwdFile)} 2>/dev/null || true' EXIT\n${params.command}`;
    }

    try {
      const result = await createBashToolDefinition(runCwd).execute(
        toolCallId,
        { command: wrappedCommand, timeout: timeoutSeconds },
        signal,
        onUpdate as never,
        { ...ctx, cwd: runCwd },
      );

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
        const body = rawText.replace(/\n*Command exited with code \d+\s*$/u, "").trim();
        const formatted = body ? `Exit code ${exitCode}\n${body}` : `Exit code ${exitCode}`;
        return {
          ...result,
          content: [{ type: "text", text: formatted }],
          isError: true,
        } as typeof result;
      }

      const trimmed = rawText === "(no output)" ? "" : rawText;
      let formatted: string;
      if (trimmed && cwdResetNote) formatted = `${trimmed}\n${cwdResetNote}`;
      else if (trimmed) formatted = trimmed;
      else if (cwdResetNote) formatted = cwdResetNote;
      else formatted = "(Bash completed with no output)";

      return {
        ...result,
        content: [{ type: "text", text: formatted }],
      };
    } finally {
      if (pwdFile) await rm(pwdFile, { force: true }).catch(() => undefined);
    }
  },
});
