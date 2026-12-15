import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Claude Code's instruction files that Pi does not load by itself, following
 * Claude Code's memory documentation (code.claude.com/docs/en/memory):
 *
 * - managed policy, `~/.claude/CLAUDE.md` and `~/.claude/rules/` at launch;
 * - `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` and `.claude/rules/`
 *   in the working directory and the folders above it (not the filesystem
 *   root), top folder first, `CLAUDE.local.md` last in each folder;
 * - `@path` imports, up to four hops, outside code spans and fenced blocks;
 * - `CLAUDE.md` and `CLAUDE.local.md` in a subfolder once a file there is used.
 *
 * Rules with a `paths` field load only for matching files in Claude Code; they
 * are not loaded here yet.
 */

export interface InstructionFile {
  path: string;
  content: string;
}

const MAX_IMPORT_HOPS = 4;

/** Claude Code's managed policy file for this platform. */
export function managedPolicyPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode/CLAUDE.md";
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode\\CLAUDE.md";
  return "/etc/claude-code/CLAUDE.md";
}

/** Claude Code's user configuration folder (`~/.claude`, or CLAUDE_CONFIG_DIR). */
export function claudeConfigDir(env: Record<string, string | undefined> = process.env): string {
  return env.PI_CLAUDE_CODE_CONFIG_DIR || env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

async function readTextFile(path: string): Promise<string | undefined> {
  try {
    if (!(await stat(path)).isFile()) return undefined;
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** Drop block-level HTML comments, which Claude Code strips from CLAUDE.md, but not those inside code fences. */
export function stripBlockComments(content: string): string {
  const parts = content.split(/(^```[\s\S]*?^```[^\n]*$)/mu);
  return parts
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/^[ \t]*<!--[\s\S]*?-->[ \t]*\n?/gmu, "")))
    .join("");
}

/** Whether a rule file is scoped to paths through YAML frontmatter. */
export function hasPathsFrontmatter(content: string): boolean {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content);
  return !!match && /^paths\s*:/mu.test(match[1]!);
}

/** `@path` imports in a file, skipping fenced blocks and inline code spans. Backslash-escaped spaces are kept. */
export function findImports(content: string): string[] {
  const withoutFences = content.replace(/^```[\s\S]*?^```[^\n]*$/gmu, "");
  const withoutSpans = withoutFences.replace(/`[^`\n]*`/gu, "");
  const imports: string[] = [];
  for (const match of withoutSpans.matchAll(/(?:^|\s)@((?:\\ |[^\s"'`])+)/gmu)) {
    const raw = match[1]!.replace(/\\ /gu, " ").replace(/[.,;:)\]]+$/u, "");
    if (raw && (raw.includes("/") || raw.includes(".") || raw.startsWith("~"))) imports.push(raw);
  }
  return imports;
}

function resolveImport(from: string, target: string): string {
  if (target === "~") return homedir();
  if (target.startsWith("~/")) return join(homedir(), target.slice(2));
  return isAbsolute(target) ? target : resolve(dirname(from), target);
}

function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!!path && !path.startsWith("..") && !isAbsolute(path));
}

interface Collector {
  seen: Set<string>;
  files: InstructionFile[];
}

/**
 * Add a file and its imports. Project files may only import files inside the
 * project root: Claude Code asks before loading such external imports, and Pi
 * cannot ask from here, so they are left out.
 */
async function addFile(collector: Collector, path: string, importRoot: string | undefined, hops = 0): Promise<void> {
  const key = await canonicalPath(path);
  if (collector.seen.has(key)) return;
  const raw = await readTextFile(path);
  if (raw === undefined) return;
  collector.seen.add(key);
  const content = stripBlockComments(raw).trim();
  if (content) collector.files.push({ path, content });
  if (hops >= MAX_IMPORT_HOPS) return;
  for (const target of findImports(raw)) {
    const imported = resolveImport(path, target);
    if (importRoot && !isInside(importRoot, imported)) continue;
    await addFile(collector, imported, importRoot, hops + 1);
  }
}

async function markdownFiles(folder: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) files.push(...(await markdownFiles(path)));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) files.push(path);
  }
  return files;
}

async function addRules(collector: Collector, folder: string, importRoot: string | undefined): Promise<void> {
  for (const path of await markdownFiles(folder)) {
    const content = await readTextFile(path);
    if (content !== undefined && !hasPathsFrontmatter(content)) await addFile(collector, path, importRoot);
  }
}

/** Folders from the topmost ancestor below the filesystem root down to `cwd`. */
export function ancestorFolders(cwd: string): string[] {
  const folders: string[] = [];
  let current = resolve(cwd);
  while (dirname(current) !== current) {
    folders.unshift(current);
    current = dirname(current);
  }
  return folders.length ? folders : [resolve(cwd)];
}

export interface LaunchOptions {
  cwd: string;
  /** Files already in Pi's prompt, which are not added again. */
  alreadyLoaded?: string[];
  configDir?: string;
  managedPolicy?: string;
}

/** Claude Code's launch-time instruction files, in Claude Code's order, minus those Pi already loaded. */
export async function launchInstructionFiles(options: LaunchOptions): Promise<InstructionFile[]> {
  const seen = new Set(await Promise.all((options.alreadyLoaded ?? []).map(canonicalPath)));
  const collector: Collector = { seen, files: [] };
  const configDir = options.configDir ?? claudeConfigDir();

  await addFile(collector, options.managedPolicy ?? managedPolicyPath(), undefined);
  await addFile(collector, join(configDir, "CLAUDE.md"), undefined);
  await addRules(collector, join(configDir, "rules"), undefined);

  const cwd = resolve(options.cwd);
  for (const folder of ancestorFolders(cwd)) {
    // A project file may import only from its own folder's subtree (see addFile).
    const importRoot = folder;
    await addFile(collector, join(folder, "CLAUDE.md"), importRoot);
    await addFile(collector, join(folder, ".claude", "CLAUDE.md"), importRoot);
    await addRules(collector, join(folder, ".claude", "rules"), importRoot);
    await addFile(collector, join(folder, "CLAUDE.local.md"), importRoot);
  }
  return collector.files;
}

/**
 * Subfolders between `cwd` (exclusive) and the folder of `filePath` (inclusive),
 * top first. Empty when the file is outside the working directory.
 */
export function subfoldersToFile(cwd: string, filePath: string): string[] {
  const root = resolve(cwd);
  const folder = dirname(resolve(root, filePath));
  if (folder === root || !isInside(root, folder)) return [];
  const parts = relative(root, folder).split(sep);
  return parts.map((_, index) => join(root, ...parts.slice(0, index + 1)));
}

/**
 * Instruction files that load once a file in a subfolder is used: each folder's
 * `CLAUDE.md` and `CLAUDE.local.md`, once per session (tracked in `loadedFolders`).
 */
export async function subfolderInstructionFiles(
  cwd: string,
  filePath: string,
  loadedFolders: Set<string>,
): Promise<InstructionFile[]> {
  const collector: Collector = { seen: new Set(), files: [] };
  for (const folder of subfoldersToFile(cwd, filePath)) {
    if (loadedFolders.has(folder)) continue;
    loadedFolders.add(folder);
    for (const name of ["CLAUDE.md", "CLAUDE.local.md"]) {
      const path = join(folder, name);
      // Reading an instruction file itself shows it already; don't repeat it.
      if (resolve(cwd, filePath) === path) continue;
      await addFile(collector, path, folder);
    }
  }
  return collector.files;
}

/** Text added to a tool result when a subfolder's instructions load. */
export function subfolderInstructionText(files: InstructionFile[]): string {
  return files
    .map((file) => `Instructions from ${file.path} (loaded because you worked in ${basename(dirname(file.path))}/):\n\n${file.content}`)
    .join("\n\n");
}
