import { spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
/** Zero-dependency glob matcher supporting **, *, ?, {a,b}, and character classes. */
export function matchGlob(filePath: string, pattern: string): boolean {
  const normalized = filePath.split("\\").join("/");
  const target = pattern.includes("/") ? normalized : normalized.split("/").pop() ?? normalized;
  let regex = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        regex += "(?:.*/)?";
        i += 2;
      } else {
        regex += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (ch === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close > i) {
        const alts = pattern
          .slice(i + 1, close)
          .split(",")
          .map((alt) => alt.replace(/[.*+?^$|()\[\]\\]/gu, "\\$&"));
        regex += `(?:${alts.join("|")})`;
        i = close;
      } else {
        regex += "\\{";
      }
    } else if (/[.+^$|()\[\]\\]/u.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex, "u").test(target);
}
import { Type } from "typebox";
import { resolveToolPath } from "./core.ts";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import { activePrimaryCwd } from "./state.ts";

const RG_MAX_BUFFER = 16 * 1024 * 1024;
const DEFAULT_HEAD_LIMIT = 250;
export const GLOB_MAX_RESULTS = 100;
export const GREP_MAX_LINE_CHARS = 2_000;
export const GREP_MAX_OUTPUT_BYTES = 100_000;

const globParameters = Type.Object(
  {
    pattern: Type.String({ description: "The glob pattern to match files against" }),
    path: Type.Optional(
      Type.String({
        description:
          "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory.",
      }),
    ),
  },
  { additionalProperties: false },
);

const grepParameters = Type.Object(
  {
    pattern: Type.String({ description: "The regular expression pattern to search for in file contents" }),
    path: Type.Optional(Type.String({ description: "File or directory to search in (rg PATH). Defaults to current working directory." })),
    glob: Type.Optional(Type.String({ description: 'Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}") - maps to rg --glob.' })),
    output_mode: Type.Optional(
      Type.Union([Type.Literal("content"), Type.Literal("files_with_matches"), Type.Literal("count")], {
        description: 'Output mode: "content", "files_with_matches" (default), or "count".',
      }),
    ),
    "-B": Type.Optional(Type.Number({ description: 'Number of lines to show before each match (rg -B). Requires output_mode: "content".' })),
    "-A": Type.Optional(Type.Number({ description: 'Number of lines to show after each match (rg -A). Requires output_mode: "content".' })),
    "-C": Type.Optional(Type.Number({ description: "Alias for context." })),
    context: Type.Optional(Type.Number({ description: 'Number of lines to show before and after each match (rg -C). Requires output_mode: "content".' })),
    "-n": Type.Optional(Type.Boolean({ description: 'Show line numbers in output (rg -n). Requires output_mode: "content". Defaults to true.' })),
    "-i": Type.Optional(Type.Boolean({ description: "Case insensitive search (rg -i)" })),
    "-o": Type.Optional(Type.Boolean({ description: "Print only the matched (non-empty) parts of each matching line, one match per output line (rg -o)" })),
    type: Type.Optional(Type.String({ description: "File type to search (rg --type). Common types: js, py, rust, go, java, etc." })),
    head_limit: Type.Optional(Type.Number({ description: "Limit output to first N lines/entries. Defaults to 250 when unspecified. Pass 0 for unlimited." })),
    offset: Type.Optional(Type.Number({ description: "Skip first N lines/entries before applying head_limit. Defaults to 0." })),
    multiline: Type.Optional(Type.Boolean({ description: "Enable multiline mode where . matches newlines and patterns can span lines (rg -U --multiline-dotall)." })),
  },
  { additionalProperties: false },
);

async function runRg(args: string[], cwd: string, signal?: AbortSignal): Promise<{ stdout: string; code: number } | undefined> {
  signal?.throwIfAborted();
  return new Promise((resolvePromise, rejectPromise) => {
    // stdio: "ignore" on stdin is essential: without a path arg, ripgrep reads
    // from an open stdin pipe and hangs forever waiting for EOF.
    const child = spawn("rg", args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectPromise(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes < RG_MAX_BUFFER) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4_000);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      signal?.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      if (error.code === "ENOENT") resolvePromise(undefined);
      else rejectPromise(error);
    });
    child.once("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      if (code === 0 || code === 1) resolvePromise({ stdout, code });
      else rejectPromise(new Error(stderr.trim() || `rg exited with code ${code ?? "unknown"}`));
    });
  });
}

async function walkFiles(dir: string, root: string, results: string[], signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, root, results, signal);
    } else if (entry.isFile()) {
      results.push(relative(root, full).split("\\").join("/"));
    }
  }
}

async function sortByMtimeOldestFirst(paths: string[], baseDir: string): Promise<string[]> {
  const withStats = await Promise.all(
    paths.map(async (entry, index) => {
      const full = isAbsolute(entry) ? entry : join(baseDir, entry);
      const info = await stat(full).catch(() => undefined);
      return { entry, mtimeMs: info?.mtimeMs ?? 0, index };
    }),
  );
  withStats.sort((a, b) => a.mtimeMs - b.mtimeMs || a.index - b.index);
  return withStats.map((item) => item.entry);
}

export const claudeGlobTool = defineTool({
  name: "Glob",
  label: "Glob",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Glob,
  parameters: globParameters,
  defaultActive: false,
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const cwd = activePrimaryCwd(ctx);
    const searchDir = params.path ? resolveToolPath(cwd, params.path) : cwd;
    const returnAbsolute = !!params.path && isAbsolute(params.path);

    const rg = await runRg(["--files", "--glob", params.pattern, "--color=never"], searchDir, signal);
    let matches: string[];
    if (rg) {
      matches = rg.stdout
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
    } else {
      const all: string[] = [];
      await walkFiles(searchDir, searchDir, all, signal);
      matches = all.filter((rel) => matchGlob(rel, params.pattern));
    }

    if (matches.length === 0) {
      return { content: [{ type: "text", text: "No files found" }], details: undefined };
    }

    const sorted = await sortByMtimeOldestFirst(matches, searchDir);
    const truncated = sorted.length > GLOB_MAX_RESULTS;
    const shown = truncated ? sorted.slice(0, GLOB_MAX_RESULTS) : sorted;
    const formatted = returnAbsolute ? shown.map((rel) => join(searchDir, rel)) : shown;
    const text = truncated
      ? `${formatted.join("\n")}\n(Results are truncated. Consider using a more specific path or pattern.)`
      : formatted.join("\n");
    return { content: [{ type: "text", text }], details: undefined };
  },
});

function capOutputLines(
  lines: readonly string[],
  options: { maxLineChars?: number; maxBytes?: number } = {},
): { text: string; truncatedBytes: boolean } {
  const maxLineChars = options.maxLineChars;
  const maxBytes = options.maxBytes ?? GREP_MAX_OUTPUT_BYTES;
  const kept: string[] = [];
  let bytes = 0;
  let truncatedBytes = false;
  for (let line of lines) {
    if (maxLineChars !== undefined && line.length > maxLineChars) {
      line = `${line.slice(0, maxLineChars)}… [line truncated at ${maxLineChars} characters]`;
    }
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && bytes + lineBytes > maxBytes) {
      truncatedBytes = true;
      break;
    }
    kept.push(line);
    bytes += lineBytes;
  }
  return { text: kept.join("\n"), truncatedBytes };
}

function paginate<T>(items: T[], offsetRaw: number | undefined, headLimitRaw: number | undefined): {
  items: T[];
  paginationLabel: string;
} {
  const offset = offsetRaw !== undefined && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;
  const limit = headLimitRaw === undefined ? DEFAULT_HEAD_LIMIT : Math.floor(headLimitRaw);
  const sliced = offset > 0 ? items.slice(offset) : items;
  const limited = limit > 0 ? sliced.slice(0, limit) : sliced;
  const wasPaginated = offset > 0 || (limit > 0 && sliced.length > limit);
  const parts: string[] = [];
  if (wasPaginated && limit > 0) parts.push(`limit: ${limit}`);
  if (offset > 0) parts.push(`offset: ${offset}`);
  return { items: limited, paginationLabel: parts.join(", ") };
}

function splitGlobs(glob: string): string[] {
  // Split space-separated globs outside braces, e.g. "*.ts *.tsx" -> ["*.ts", "*.tsx"]
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  for (const ch of glob.trim()) {
    if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    if (/\s/u.test(ch) && depth === 0) {
      if (current) {
        parts.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

export const claudeGrepTool = defineTool({
  name: "Grep",
  label: "Grep",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Grep,
  parameters: grepParameters,
  defaultActive: false,
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const cwd = activePrimaryCwd(ctx);
    const targetPath = params.path ? resolveToolPath(cwd, params.path) : undefined;
    const targetInfo = targetPath ? await stat(targetPath).catch(() => undefined) : undefined;
    const isSingleFile = !!targetInfo?.isFile();
    const mode = params.output_mode ?? "files_with_matches";

    const args: string[] = ["--color=never", "--no-heading"];
    if (params["-i"]) args.push("-i");
    if (params.multiline) args.push("-U", "--multiline-dotall");
    if (params.type) args.push("--type", params.type);
    if (params.glob) {
      for (const g of splitGlobs(params.glob)) args.push("--glob", g);
    }

    if (mode === "files_with_matches") {
      args.push("--files-with-matches");
    } else if (mode === "count") {
      args.push("--count");
    } else {
      if (params["-o"]) args.push("-o");
      const showLineNumbers = params["-n"] ?? true;
      args.push(showLineNumbers ? "-n" : "--no-line-number");
      if (!isSingleFile) args.push("--with-filename");
      const ctxLines = params.context ?? params["-C"];
      if (ctxLines !== undefined) args.push("-C", String(Math.max(0, Math.floor(ctxLines))));
      if (params["-A"] !== undefined) args.push("-A", String(Math.max(0, Math.floor(params["-A"]))));
      if (params["-B"] !== undefined) args.push("-B", String(Math.max(0, Math.floor(params["-B"]))));
    }

    args.push("-e", params.pattern);
    if (targetPath) {
      args.push(isAbsolute(params.path!) ? targetPath : relative(cwd, targetPath) || ".");
    }

    const rg = await runRg(args, cwd, signal);
    if (!rg) {
      throw new Error("ripgrep (rg) is not installed or not on PATH.");
    }

    const lines = rg.stdout
      .split(/\r?\n/u)
      .filter((line, index, arr) => !(index === arr.length - 1 && line === ""));

    const byteCapNote = `[Output truncated at ${Math.round(GREP_MAX_OUTPUT_BYTES / 1_000)} KB. Narrow the search with path, glob, type, or head_limit.]`;

    if (mode === "files_with_matches") {
      if (lines.length === 0) return { content: [{ type: "text", text: "No files found" }], details: undefined };
      const { items, paginationLabel } = paginate(lines, params.offset, params.head_limit);
      const { text: body, truncatedBytes } = capOutputLines(items);
      const header = `Found ${items.length} file${items.length === 1 ? "" : "s"}${paginationLabel ? ` ${paginationLabel}` : ""}`;
      const text = truncatedBytes ? `${header}\n${body}\n\n${byteCapNote}` : `${header}\n${body}`;
      return { content: [{ type: "text", text }], details: undefined };
    }

    if (mode === "count") {
      if (lines.length === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined };
      let totalOccurrences = 0;
      for (const line of lines) {
        const lastColon = line.lastIndexOf(":");
        const count = Number(lastColon >= 0 ? line.slice(lastColon + 1) : line);
        if (Number.isFinite(count)) totalOccurrences += count;
      }
      const totalFiles = lines.length;
      const { items, paginationLabel } = paginate(lines, params.offset, params.head_limit);
      const { text: body, truncatedBytes } = capOutputLines(items);
      const summary = `Found ${totalOccurrences} total occurrence${totalOccurrences === 1 ? "" : "s"} across ${totalFiles} file${totalFiles === 1 ? "" : "s"}.${paginationLabel ? ` with pagination = ${paginationLabel}` : ""}`;
      const text = truncatedBytes ? `${body}\n\n${byteCapNote}\n\n${summary}` : `${body}\n\n${summary}`;
      return { content: [{ type: "text", text }], details: undefined };
    }

    if (lines.length === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined };
    const { items, paginationLabel } = paginate(lines, params.offset, params.head_limit);
    const { text: body, truncatedBytes } = capOutputLines(items, { maxLineChars: GREP_MAX_LINE_CHARS });
    const notes = [
      ...(truncatedBytes ? [byteCapNote] : []),
      ...(paginationLabel ? [`[Showing results with pagination = ${paginationLabel}]`] : []),
    ];
    const text = notes.length ? `${body}\n\n${notes.join("\n")}` : body;
    return { content: [{ type: "text", text }], details: undefined };
  },
});
