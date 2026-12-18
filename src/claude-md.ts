import { execFile } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Claude Code's instruction files that Pi does not load by itself, following
 * Claude Code's memory documentation (code.claude.com/docs/en/memory):
 *
 * - managed policy, `~/.claude/CLAUDE.md` and unscoped `~/.claude/rules/` at launch;
 * - `CLAUDE.md`, `.claude/CLAUDE.md`, unscoped `.claude/rules/` and
 *   `CLAUDE.local.md` in the working directory and the folders above it (not the
 *   filesystem root), top folder first, `CLAUDE.local.md` last in each folder;
 * - Claude Code's per-project auto-memory index (`~/.claude/projects/<slug>/memory/MEMORY.md`),
 *   capped at 200 lines / 25 KB as in Claude Code;
 * - `@path` imports, up to four hops, outside code spans and fenced blocks;
 * - `CLAUDE.md`, `.claude/CLAUDE.md`, unscoped `.claude/rules/` and `CLAUDE.local.md`
 *   in a subfolder once a file there is used;
 * - path-scoped rules (`paths:` YAML frontmatter in `rules/`) once a
 *   matching file is read, edited or written.
 */

export interface InstructionFile {
  path: string;
  content: string;
}

const MAX_IMPORT_HOPS = 4;
const AUTO_MEMORY_MAX_LINES = 200;
const AUTO_MEMORY_MAX_BYTES = 25_000;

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

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Parse a rule file's `paths:` YAML frontmatter into glob patterns.
 * Returns `undefined` when the file has no `paths:` field (an unscoped rule).
 */
export function parsePathsFrontmatter(content: string): string[] | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content);
  if (!match) return undefined;
  const lines = match[1]!.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^paths\s*:/u.test(line));
  if (start < 0) return undefined;

  const rest = lines[start]!.replace(/^paths\s*:/u, "").trim();
  const patterns: string[] = [];

  if (rest) {
    if (rest.startsWith("[") && rest.endsWith("]")) {
      const inner = rest.slice(1, -1);
      for (const item of splitCommaOutsideBraces(inner)) {
        const cleaned = stripQuotes(item);
        if (cleaned) patterns.push(cleaned);
      }
    } else {
      for (const item of splitCommaOutsideBraces(rest)) {
        const cleaned = stripQuotes(item);
        if (cleaned) patterns.push(cleaned);
      }
    }
    return patterns;
  }

  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/u.test(line)) continue;
    const item = /^\s+-\s+(.+)$/u.exec(line);
    if (!item) break;
    const cleaned = stripQuotes(item[1]!);
    if (cleaned) patterns.push(cleaned);
  }
  return patterns;
}

function splitCommaOutsideBraces(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | undefined;
  for (const ch of value) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === "{") {
      depth++;
      current += ch;
    } else if (ch === "}") {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function stripFrontmatterBlock(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/u, "");
}

/** Whether a rule file is scoped to paths through YAML frontmatter. */
export function hasPathsFrontmatter(content: string): boolean {
  return parsePathsFrontmatter(content) !== undefined;
}

/** Match a relative POSIX path against one glob pattern (supports `**`, `*`, `?`, `{a,b}`). */
function matchSingleGlob(relPath: string, rawPattern: string): boolean {
  const pattern = rawPattern.replace(/^\.\//u, "").split("\\").join("/");
  const normalized = relPath.replace(/^\.\//u, "").split("\\").join("/");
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

/** Whether `relPath` matches a rule's `paths` list (supporting optional `!negation` entries). */
export function matchesRulePaths(relPath: string, patterns: readonly string[]): boolean {
  const positive = patterns.filter((p) => !p.startsWith("!"));
  const negative = patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
  if (!positive.length) return false;
  if (!positive.some((p) => matchSingleGlob(relPath, p))) return false;
  return !negative.some((p) => matchSingleGlob(relPath, p));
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
async function addFile(
  collector: Collector,
  path: string,
  importRoot: string | undefined,
  hops = 0,
  stripFrontmatter = false,
): Promise<void> {
  const key = await canonicalPath(path);
  if (collector.seen.has(key)) return;
  const raw = await readTextFile(path);
  if (raw === undefined) return;
  collector.seen.add(key);
  const body = stripFrontmatter ? stripFrontmatterBlock(raw) : raw;
  const content = stripBlockComments(body).trim();
  if (content) collector.files.push({ path, content });
  if (hops >= MAX_IMPORT_HOPS) return;
  for (const target of findImports(body)) {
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
    if (content !== undefined && !hasPathsFrontmatter(content)) await addFile(collector, path, importRoot, 0, true);
  }
}

/** Claude Code's project slug for auto-memory (`~/.claude/projects/<slug>/memory/`). */
export function claudeProjectSlug(projectRoot: string): string {
  return resolve(projectRoot).replace(/[^a-zA-Z0-9]/gu, "-");
}

/**
 * Resolve the project root Claude Code uses for auto-memory: in a git worktree
 * that is the main repository root (parent of `git rev-parse --git-common-dir`),
 * otherwise the canonical working directory.
 */
async function autoMemoryProjectRoot(cwd: string): Promise<string> {
  const fallback = await canonicalPath(cwd);
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--git-common-dir"], { cwd, timeout: 3_000 });
    const common = stdout.trim();
    if (common) {
      const fullCommon = await canonicalPath(isAbsolute(common) ? common : resolve(cwd, common));
      if (basename(fullCommon) === ".git") return dirname(fullCommon);
    }
  } catch {
    // Not a git repository or git unavailable.
  }
  return fallback;
}

/** Claude Code's per-project auto-memory directory for `cwd`. */
export async function projectMemoryDir(cwd: string, configDir: string = claudeConfigDir()): Promise<string> {
  const root = await autoMemoryProjectRoot(cwd);
  return join(configDir, "projects", claudeProjectSlug(root), "memory");
}

/**
 * Read Claude Code's auto-memory index (`MEMORY.md`) for `cwd`, capped at 200
 * lines / 25 KB as in Claude Code. Returns `undefined` if absent or empty.
 */
export async function autoMemoryFile(
  cwd: string,
  configDir: string = claudeConfigDir(),
): Promise<InstructionFile | undefined> {
  const dir = await projectMemoryDir(cwd, configDir);
  const path = join(dir, "MEMORY.md");
  const raw = await readTextFile(path);
  if (raw === undefined) return undefined;
  const cleaned = stripBlockComments(raw).trim();
  if (!cleaned) return undefined;

  const lines = cleaned.split("\n");
  const kept: string[] = [];
  let bytes = 0;
  let truncated = false;
  for (const line of lines) {
    if (kept.length >= AUTO_MEMORY_MAX_LINES) {
      truncated = true;
      break;
    }
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (kept.length > 0 && bytes + size > AUTO_MEMORY_MAX_BYTES) {
      truncated = true;
      break;
    }
    kept.push(line);
    bytes += size;
  }
  let content = kept.join("\n");
  if (truncated) {
    content += `\n\n[MEMORY.md truncated after ${kept.length} lines (${bytes} bytes); read ${path} for the rest.]`;
  }
  return { path, content };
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
  /** Load Claude Code's per-project auto-memory index (MEMORY.md). Defaults to false (opt-in). */
  autoMemory?: boolean;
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

  if (options.autoMemory === true) {
    const memory = await autoMemoryFile(cwd, configDir);
    if (memory) {
      const key = await canonicalPath(memory.path);
      if (!collector.seen.has(key)) {
        collector.seen.add(key);
        collector.files.push(memory);
      }
    }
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
 * `CLAUDE.md`, `.claude/CLAUDE.md`, unscoped `.claude/rules/`, and `CLAUDE.local.md`,
 * once per session (tracked in `loadedFolders`).
 */
export async function subfolderInstructionFiles(
  cwd: string,
  filePath: string,
  loadedFolders: Set<string>,
): Promise<InstructionFile[]> {
  const collector: Collector = { seen: new Set(), files: [] };
  const target = await canonicalPath(resolve(cwd, filePath));
  collector.seen.add(target);
  for (const folder of subfoldersToFile(cwd, filePath)) {
    if (loadedFolders.has(folder)) continue;
    loadedFolders.add(folder);
    await addFile(collector, join(folder, "CLAUDE.md"), folder);
    await addFile(collector, join(folder, ".claude", "CLAUDE.md"), folder);
    await addRules(collector, join(folder, ".claude", "rules"), folder);
    await addFile(collector, join(folder, "CLAUDE.local.md"), folder);
  }
  return collector.files;
}

/**
 * Path-scoped rule files (`paths:` YAML frontmatter in `rules/`) matching
 * `filePath`, loaded once per session (tracked in `loadedRules` by canonical path).
 */
export async function pathScopedRuleFiles(
  cwd: string,
  filePath: string,
  loadedRules: Set<string>,
  configDir: string = claudeConfigDir(),
): Promise<InstructionFile[]> {
  const root = resolve(cwd);
  const fullTarget = resolve(root, filePath);
  const canonicalTarget = await canonicalPath(fullTarget);
  const collector: Collector = { seen: new Set([canonicalTarget, ...loadedRules]), files: [] };

  const sources: Array<{ rulesDir: string; matchBase: string; importRoot: string | undefined }> = [
    { rulesDir: join(configDir, "rules"), matchBase: root, importRoot: undefined },
  ];
  for (const folder of ancestorFolders(root)) {
    if (isInside(folder, fullTarget)) {
      sources.push({ rulesDir: join(folder, ".claude", "rules"), matchBase: folder, importRoot: folder });
    }
  }
  for (const folder of subfoldersToFile(root, fullTarget)) {
    sources.push({ rulesDir: join(folder, ".claude", "rules"), matchBase: folder, importRoot: folder });
  }

  for (const source of sources) {
    const rel = isInside(source.matchBase, fullTarget) ? relative(source.matchBase, fullTarget) : fullTarget;
    for (const rulePath of await markdownFiles(source.rulesDir)) {
      const key = await canonicalPath(rulePath);
      if (collector.seen.has(key)) continue;
      const raw = await readTextFile(rulePath);
      if (raw === undefined) continue;
      const patterns = parsePathsFrontmatter(raw);
      if (!patterns?.length || !matchesRulePaths(rel, patterns)) continue;
      loadedRules.add(key);
      await addFile(collector, rulePath, source.importRoot, 0, true);
    }
  }

  return collector.files;
}

/**
 * System-prompt guidance for Claude Code's per-project auto-memory folder.
 * Only injected when `PI_CLAUDE_CODE_AUTO_MEMORY=1`.
 */
export function autoMemoryPromptSection(memoryDir: string): string {
  return [
    "# Memory",
    "",
    `You have a persistent file-based memory at \`${memoryDir}/\`. Write each memory as its own markdown file with frontmatter (\`name\`, \`description\`, \`type: user | feedback | project | reference\`), and add a one-line pointer in \`${memoryDir}/MEMORY.md\` (\`- [Title](file.md) — hook\`).`,
    "Keep `MEMORY.md` strictly as a concise index (loaded at launch, capped at 200 lines). Never save ephemeral task state, code structure derivable from the repo, or unverified claims.",
  ].join("\n");
}

const MAX_GIT_STATUS_LINES = 50;

async function gitOutput(cwd: string, args: string[], preserveLeading = false): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, timeout: 3_000 });
    return preserveLeading ? stdout.replace(/[\r\n]+$/u, "") : stdout.trim();
  } catch {
    return undefined;
  }
}

/**
 * Capture a one-time, email-free git status snapshot (matching Claude Code's
 * session-start `# gitStatus` context without account email or author identity).
 * Returns `undefined` outside a git repository.
 */
export async function captureGitStatusSnapshot(cwd: string): Promise<string | undefined> {
  const inside = await gitOutput(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside !== "true") return undefined;

  const [branch, originHead, rawStatus, recent] = await Promise.all([
    gitOutput(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    gitOutput(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]),
    gitOutput(cwd, ["status", "--short"], true),
    gitOutput(cwd, ["log", "-n", "5", "--oneline"]),
  ]);

  let mainBranch = originHead?.replace(/^origin\//u, "");
  if (!mainBranch) {
    for (const candidate of ["main", "master"]) {
      if (await gitOutput(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`])) {
        mainBranch = candidate;
        break;
      }
    }
  }

  let statusBlock = "(clean)";
  if (rawStatus) {
    const lines = rawStatus.split("\n");
    statusBlock =
      lines.length > MAX_GIT_STATUS_LINES
        ? `${lines.slice(0, MAX_GIT_STATUS_LINES).join("\n")}\n... (${lines.length - MAX_GIT_STATUS_LINES} more)`
        : rawStatus;
  }

  const parts = [
    "# gitStatus",
    "This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.",
    "",
    `Current branch: ${branch || "(unknown)"}`,
    ...(mainBranch ? [`Main branch (you will usually use this for PRs): ${mainBranch}`] : []),
    "",
    "Status:",
    statusBlock,
    ...(recent ? ["", "Recent commits:", recent] : []),
  ];
  return parts.join("\n");
}

/** The reminder sent after a tool result when a subfolder's instructions load, in Claude Code's wording. */
export function subfolderInstructionText(files: InstructionFile[]): string {
  return files
    .map((file) => `<system-reminder>\nContents of ${file.path}:\n\n${file.content}\n</system-reminder>`)
    .join("\n\n");
}
