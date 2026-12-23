import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSessionState, type ReadFileRecord } from "./state.ts";

/**
 * What Claude knows of each file, which decides what Edit and Write allow and say
 * (https://code.claude.com/docs/en/tools-reference; the details as Claude Code 2.1.355 does it).
 */

type Ctx = Partial<ExtensionContext>;
/** First and last line, counted from 1. */
export type LineRange = [first: number, last: number];

const digest = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");

export const fileRecord = (ctx: Ctx, path: string): ReadFileRecord | undefined => getSessionState(ctx).readFiles.get(resolve(path));

/** Note a file's state, and which of its lines Claude has seen: all of them without `seen`. */
export async function recordFileState(ctx: Ctx, path: string, options: { seen?: LineRange[]; own?: boolean } = {}): Promise<void> {
  const info = await stat(path).catch(() => undefined);
  if (!info) return;
  const content = await readFile(path).catch(() => undefined);
  getSessionState(ctx).readFiles.set(resolve(path), {
    mtimeMs: info.mtimeMs,
    size: info.size,
    ...(content ? { hash: digest(content) } : {}),
    ...(options.seen ? { seen: options.seen } : {}),
    ...(options.own ? { own: true } : {}),
  });
}

/** Whether a file has other contents than when Claude last read or wrote it. */
export async function changedSince(record: ReadFileRecord, path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  if (!info || (info.mtimeMs === record.mtimeMs && info.size === record.size)) return false;
  if (info.size !== record.size || !record.hash) return true;
  return digest(await readFile(path)) !== record.hash;
}

/** Models up to Opus 4.6, Sonnet 4.5 and Haiku 4.5 must read a file before they change it; newer ones needn't. */
export function mustReadFirst(modelId: string | undefined): boolean {
  const id = modelId?.toLowerCase() ?? "";
  if (/claude-(?:\d|instant)/u.test(id)) return true;
  const [, family, major, minor] = /(opus|sonnet|haiku)-(\d)(?:[-.](\d{1,2}))?(?!\d)/u.exec(id) ?? [];
  if (!family) return false;
  const version = Number(major) + Number(minor ?? 0) / 100;
  return version <= (family === "opus" ? 4.06 : 4.05);
}

const VIEW_COMMAND = /^\s*(cat|nl|bat|batcat|head|tail|sed\s+-n|grep|egrep|fgrep|rg)\s+([^|<>;&`$()\n]*?)\s*$/u;

/** The file a command such as `cat a.ts` prints, and which lines: all of them without `seen`. */
export function viewedFile(command: string): { path: string; seen?: LineRange[] } | undefined {
  const [, program, rest] = VIEW_COMMAND.exec(command) ?? [];
  if (!program || !rest) return undefined;
  const words = [...rest.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)].map((match) => match[1] ?? match[2] ?? match[3]!);
  const path = words.at(-1);
  if (!path || path.startsWith("-")) return undefined;
  const whole = /^(?:cat|nl|bat|batcat)$/u.test(program);
  // One file only: more words than options and the path name others.
  if (whole) return words.slice(0, -1).some((word) => !word.startsWith("-")) ? undefined : { path };
  const options = words.slice(0, -1).join(" ");
  if (program === "head") {
    const count = /^(?:-n ?|-)?(\d+)$/u.exec(options)?.[1] ?? (options ? undefined : "10");
    return { path, seen: count ? [[1, Number(count)]] : [] };
  }
  const printed = program.startsWith("sed") ? /^(\d+)(?:,(\d+))?p$/u.exec(options) : undefined;
  return { path, seen: printed ? [[Number(printed[1]), Number(printed[2] ?? printed[1])]] : [] };
}

/**
 * Files Claude itself wrote stay known to it when its own command changes them; a change to a
 * file it has only read, or from outside, counts as someone else's. Returns what to call afterwards.
 */
export async function followOwnFiles(ctx: Ctx): Promise<() => Promise<void>> {
  const own: string[] = [];
  for (const [path, record] of getSessionState(ctx).readFiles) {
    if (record.own && !(await changedSince(record, path))) own.push(path);
  }
  return async () => {
    for (const path of own) {
      const record = fileRecord(ctx, path);
      if (record && (await changedSince(record, path))) await recordFileState(ctx, path, { own: true, ...(record.seen ? { seen: record.seen } : {}) });
    }
  };
}

/** One replaced stretch of a file. */
export interface EditedRegion {
  /** Its lines before the edit; the last is before the first when only text was added. */
  before: LineRange;
  after: LineRange;
  /** How many lines the edit moved those below it down; negative for up. */
  added: number;
  /** Its new lines are exactly what Claude wrote, so there is no need to show them. */
  known: boolean;
}

const lineOf = (text: string, offset: number): number => {
  let line = 1;
  for (let at = text.indexOf("\n"); at >= 0 && at < offset; at = text.indexOf("\n", at + 1)) line += 1;
  return line;
};

/** Replace `oldText` at `offsets` of `original`. */
export function replaceAt(original: string, offsets: readonly number[], oldText: string, newText: string): { next: string; regions: EditedRegion[] } {
  let next = "";
  let from = 0;
  const regions: EditedRegion[] = [];
  const lastLine = (first: number, text: string) => first + text.split("\n").length - 1 - (text === "" || text.endsWith("\n") ? 1 : 0);
  for (const offset of offsets) {
    next += original.slice(from, offset);
    from = offset + oldText.length;
    const first = lineOf(original, offset);
    const start = lineOf(next, next.length);
    const lineStart = offset === 0 || original[offset - 1] === "\n";
    const lineEnd = oldText.endsWith("\n") || from === original.length || original[from] === "\n";
    const wholeLines = lineStart && lineEnd;
    regions.push({
      before: [first, Math.max(first, lastLine(first, oldText))],
      after: wholeLines ? [start, lastLine(start, newText)] : [start, start + newText.split("\n").length - 1],
      // Not from the ranges: they leave out a trailing newline, which only one of the texts may have.
      added: newText.split("\n").length - oldText.split("\n").length,
      known: wholeLines,
    });
    next += newText;
  }
  return { next: next + original.slice(from), regions };
}

export function hasSeen(record: ReadFileRecord | undefined, regions: readonly EditedRegion[]): boolean {
  if (!record) return false;
  const { seen } = record;
  if (!seen) return true;
  return regions.every(({ before: [first, last] }) => seen.some(([from, to]) => from <= first && last <= to));
}

/** `seen` after an edit moved the lines below it. */
export function shiftSeen(seen: readonly LineRange[], regions: readonly EditedRegion[]): LineRange[] {
  return seen.map(([from, to]) => {
    let shiftFrom = 0;
    let shiftTo = 0;
    for (const { before, added } of regions) {
      if (before[1] < from) shiftFrom += added;
      if (before[1] <= to) shiftTo += added;
    }
    return [from + shiftFrom, to + shiftTo];
  });
}

const CONTEXT_LINES = 3;
const MAX_SHOWN_LINES = 30;

/** The start of an edited file and what surrounds each edit, for a Claude that hasn't seen it. */
export function editSurroundings(next: string, regions: readonly EditedRegion[]): string {
  const lines = next.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines.at(-1) === "") lines.pop();
  const shown = new Set<number>();
  const add = (first: number, last: number) => {
    for (let line = Math.max(1, first); line <= Math.min(lines.length, last); line++) shown.add(line);
  };
  add(1, CONTEXT_LINES);
  const known = new Set<number>();
  for (const { after, known: whole } of regions) {
    add(after[0] - CONTEXT_LINES, after[1] + CONTEXT_LINES);
    if (whole) for (let line = after[0]; line <= after[1]; line++) known.add(line);
  }
  const out: string[] = [];
  let previous = 0;
  let count = 0;
  let marked = false;
  for (const line of [...shown].sort((left, right) => left - right)) {
    if (previous && line > previous + 1) out.push("...");
    previous = line;
    if (known.has(line)) {
      if (!marked) out.push("[your edit]");
      marked = true;
      continue;
    }
    marked = false;
    if (count === MAX_SHOWN_LINES) {
      if (out.at(-1) !== "...") out.push("...");
      break;
    }
    out.push(`${line}\t${lines[line - 1]}`);
    count += 1;
  }
  while (out.at(-1) === "[your edit]") out.pop();
  return `You may not have seen this part of the file. Its first lines and the lines around your edit:\n${out.join("\n")}`;
}

export const NOT_READ = "<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>";
export const MODIFIED_SINCE_READ =
  "<tool_use_error>File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.</tool_use_error>";
