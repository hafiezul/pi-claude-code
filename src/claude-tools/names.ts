import type { ToolNamespace } from "@earendil-works/pi-coding-agent";

/**
 * Single registry of Claude Code's built-in tools.
 *
 * Every tool Claude Code declares is represented here so capture, parsing,
 * launch deny rules, active-tool planning, and Pi-side execution all read from
 * one source of truth.
 */

export const CLAUDE_CODE_CORE_TOOL_NAMES = ["Read", "Edit", "Write", "Bash"] as const;
export type ClaudeCodeCoreToolName = (typeof CLAUDE_CODE_CORE_TOOL_NAMES)[number];

export const CLAUDE_CODE_TOOL_NAMES = [
  "Read",
  "Edit",
  "Write",
  "Bash",
  "Glob",
  "Grep",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Skill",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "TaskStop",
  "Monitor",
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "EnterWorktree",
  "ExitWorktree",
  "Agent",
  "SendMessage",
  "ListAgents",
  "Workflow",
  "PushNotification",
  "ReportFindings",
  "DesignSync",
  "EnterPlanMode",
  "ExitPlanMode",
  "AskUserQuestion",
] as const;

export type ClaudeCodeToolName = (typeof CLAUDE_CODE_TOOL_NAMES)[number];

/**
 * Tools that cannot work in local Pi sessions (DesignSync needs claude.ai/design
 * OAuth and always errors). Kept registered as hidden so historical sessions still
 * recognise the name, but never declared to the model by default.
 */
export const CLAUDE_CODE_UNAVAILABLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "DesignSync",
]);

/**
 * Tools that ask the user something, so Claude Code only has them where someone can answer:
 * not in `claude -p`, and never in subagents. `/batch` plans with all three.
 */
export const CLAUDE_CODE_INTERACTIVE_TOOL_NAMES = ["EnterPlanMode", "ExitPlanMode", "AskUserQuestion"] as const;

const INTERACTIVE_SET = new Set<string>(CLAUDE_CODE_INTERACTIVE_TOOL_NAMES);

/** Every usable Claude Code tool (excludes permanently unavailable tools like DesignSync). */
export const CLAUDE_CODE_ACTIVE_TOOL_NAMES: readonly ClaudeCodeToolName[] = CLAUDE_CODE_TOOL_NAMES.filter(
  (name) => !CLAUDE_CODE_UNAVAILABLE_TOOL_NAMES.has(name),
);

/**
 * Tools active under `PI_CLAUDE_CODE_TOOLS=core`: the 6 core file/shell/search
 * replacements plus `Skill` so Claude Code's slash commands and skills work without
 * exposing overlapping subagent/web/worktree/cron tools.
 */
export const CLAUDE_CODE_CORE_PROFILE_EXTRA_TOOLS = ["Skill"] as const;

/**
 * Infrequent tools deferred behind `tool_search` / `codemode` by default.
 * When Pi has `tool_search` or `codemode` active, these use `deferred` exposure
 * under {@link CLAUDE_CODE_NAMESPACE} so scripts can call them directly and
 * `tool_search` can load them on demand without bloating the initial prompt.
 * Without `tool_search` or `codemode`, they are activated as `direct` tools.
 */
export const CLAUDE_CODE_DEFERRED_TOOL_NAMES = [
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "TaskStop",
  "Monitor",
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "EnterWorktree",
  "ExitWorktree",
  "SendMessage",
  "ListAgents",
  "Workflow",
  "PushNotification",
  "ReportFindings",
  // Used in few sessions, but their descriptions are among the longest.
  "Agent",
  ...CLAUDE_CODE_INTERACTIVE_TOOL_NAMES,
] as const;

/**
 * Non-deferred extra Claude Code tools (beyond the 1:1 Pi replacements
 * Read/Edit/Write/Bash/Glob/Grep). Every description here is sent with each request, so
 * the rest stay deferred until needed.
 */
export const CLAUDE_CODE_DIRECT_EXTRA_TOOLS = ["Skill"] as const;

/**
 * Tools Claude Code leaves out of its request on this extension's provider (Monitor,
 * PushNotification and DesignSync under CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
 * Workflow unless the plan or its settings turn it on; the interactive ones in `-p`), so Pi's definitions are sent. A capture
 * may still hold Claude Code's own text for them, which Pi's then carry.
 */
export const CLAUDE_CODE_UNCAPTURED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Monitor",
  "PushNotification",
  "DesignSync",
  "Workflow",
  ...CLAUDE_CODE_INTERACTIVE_TOOL_NAMES,
]);

export const CLAUDE_CODE_NAMESPACE: ToolNamespace = {
  name: "claude_code",
  aliases: ["claude-code", "claude"],
  description:
    "Claude Code built-in tools: NotebookEdit, WebFetch, WebSearch, TaskCreate/Get/List/Update/Stop, " +
    "Monitor, CronCreate/Delete/List, ScheduleWakeup, EnterWorktree, ExitWorktree, SendMessage, ListAgents, " +
    "PushNotification, ReportFindings, and Workflow where workflows are turned on; " +
    "Agent, which starts a subagent (only when the user asks for one); and where the user can answer, " +
    "AskUserQuestion, EnterPlanMode and ExitPlanMode. Read a tool's description before its first use.",
};

export interface ClaudeCodeToolSpec {
  name: ClaudeCodeToolName;
  description: string;
  /** Pi built-in tool replaced 1:1 by this Claude Code tool, if any. */
  replacesPiTool?: string;
  /**
   * Scoped Claude Code `permissions.deny` rule that blocks execution while keeping
   * the tool declared in Claude Code's request. Tools without a scoped rule rely on
   * the universal `PreToolUse` deny hook (and `dontAsk`).
   */
  denyRule?: string;
  /** Whether this tool is deferred behind ToolSearch / codemode by default. */
  deferred: boolean;
  /** Whether this tool cannot work in local Pi and stays hidden by default. */
  unavailable?: boolean;
  /** Whether this tool needs someone to answer it. */
  interactive?: boolean;
}

/**
 * Fallback descriptions of the Pi-side tools (used before Claude Code's own
 * definitions are captured, and as identity prefixes for {@link isClaudeCodeTool}).
 */
export const CLAUDE_CODE_TOOL_DESCRIPTIONS: Record<ClaudeCodeToolName, string> = {
  Read:
    "Reads a file from the local filesystem. file_path must be absolute. Text comes back with line numbers " +
    "(cat -n style, starting at 1); use offset and limit to read part of a long file. Supports images, PDFs (with pages), and Jupyter notebooks (.ipynb).",
  Edit:
    "Performs exact string replacement in a file. You must Read the file before editing. old_string must match " +
    "exactly and, unless replace_all is true, occur exactly once.",
  Write:
    "Writes a file to the local filesystem, overwriting if one exists (must Read existing files first) and creating parent folders as needed.",
  Bash:
    "Executes a bash command in the working directory and returns its output. cd persists within the workspace. " +
    "timeout is in milliseconds (default 120000, max 600000). Supports run_in_background.",
  Glob:
    "Fast file pattern matching. Supports glob patterns like '**/*.js' or 'src/**/*.ts'. Returns matching file paths sorted by modification time.",
  Grep:
    "Content search built on ripgrep. Supports output_mode ('files_with_matches', 'content', 'count'), context lines (-A/-B/-C), glob/type filters, pagination, and multiline.",
  NotebookEdit:
    "Replaces, inserts, or deletes a single cell in a Jupyter notebook (.ipynb). You must Read the notebook first.",
  WebFetch:
    "Fetches a URL, converts the page to markdown, and answers prompt against it. HTTP is upgraded to HTTPS; cross-host redirects are returned rather than followed.",
  WebSearch:
    "Searches the web and returns result blocks with titles and URLs. Supports allowed_domains and blocked_domains filtering.",
  Skill:
    "Invokes a skill by name, loading its instructions into the conversation with optional arguments.",
  TaskCreate: "Creates a new task in the session task list.",
  TaskGet: "Retrieves a task by ID from the session task list.",
  TaskList: "Lists all tasks in the session task list with their status and blockers.",
  TaskUpdate: "Updates a task's status, details, blockers, owner, or metadata in the session task list.",
  TaskStop: "Stops a running background task (background Bash command, Monitor, background Agent, or Workflow) by task_id.",
  Monitor:
    "Starts a background monitor streaming events from a shell command (one event per stdout line) or WebSocket URL.",
  CronCreate: "Schedules a session-only recurring or one-shot prompt using a standard 5-field cron expression.",
  CronDelete: "Cancels a scheduled session cron job by its ID.",
  CronList: "Lists all active session cron jobs.",
  ScheduleWakeup: "Schedules when to resume work in dynamic /loop mode, or stops the dynamic loop.",
  EnterWorktree: "Creates or switches into an isolated git worktree for the current session.",
  ExitWorktree: "Exits a worktree session created by EnterWorktree and returns to the original working directory.",
  Agent:
    "Launches a subagent to handle complex, multi-step tasks (in background by default, or foreground with run_in_background: false).",
  SendMessage: "Sends a message to a spawned subagent by name or agentId to continue its work.",
  ListAgents: "Lists spawned agents that can be messaged with SendMessage.",
  Workflow: "Executes a workflow script in the background and notifies on completion.",
  PushNotification: "Sends a short notification to the user.",
  ReportFindings: "Reports verified code-review findings as a structured list.",
  EnterPlanMode: "Switches into plan mode, to explore the code and write a plan for the user's approval before changing anything.",
  ExitPlanMode: "Presents the plan written in plan mode to the user for approval, and leaves plan mode once approved.",
  AskUserQuestion: "Asks the user one to four multiple-choice questions; the user can always answer in their own words.",
  DesignSync: "Reads and updates claude.ai/design design-system projects (requires Claude Design authorization).",
};

const DEFERRED_SET = new Set<string>(CLAUDE_CODE_DEFERRED_TOOL_NAMES);

const PI_REPLACEMENTS: Partial<Record<ClaudeCodeToolName, string>> = {
  Read: "read",
  Edit: "edit",
  Write: "write",
  Bash: "bash",
  Glob: "find",
  Grep: "grep",
};

// Claude Code matches file-editing tools (Edit, Write, NotebookEdit) against `Edit(path)`
// and file-reading/glob tools (Read, Glob) against `Read(path)`; `Write(//**)`,
// `NotebookEdit(//**)`, and `Glob(//**)` are ignored with a warning.
const SCOPED_DENY_RULES: Partial<Record<ClaudeCodeToolName, string>> = {
  Read: "Read(//**)",
  Edit: "Edit(//**)",
  Write: "Edit(//**)",
  Bash: "Bash(**)",
  Glob: "Read(//**)",
  Grep: "Grep(//**)",
  NotebookEdit: "Edit(//**)",
  WebFetch: "WebFetch(domain:*)",
  Monitor: "Monitor(**)",
};

export const CLAUDE_CODE_TOOL_REGISTRY: Record<ClaudeCodeToolName, ClaudeCodeToolSpec> = Object.fromEntries(
  CLAUDE_CODE_TOOL_NAMES.map((name) => [
    name,
    {
      name,
      description: CLAUDE_CODE_TOOL_DESCRIPTIONS[name],
      ...(PI_REPLACEMENTS[name] ? { replacesPiTool: PI_REPLACEMENTS[name] } : {}),
      ...(SCOPED_DENY_RULES[name] ? { denyRule: SCOPED_DENY_RULES[name] } : {}),
      deferred: DEFERRED_SET.has(name),
      ...(CLAUDE_CODE_UNAVAILABLE_TOOL_NAMES.has(name) ? { unavailable: true } : {}),
      ...(INTERACTIVE_SET.has(name) ? { interactive: true } : {}),
    },
  ]),
) as Record<ClaudeCodeToolName, ClaudeCodeToolSpec>;

/** Map from Pi built-in tool name to its Claude Code replacement. */
export const PI_TO_CLAUDE_TOOL: Record<string, ClaudeCodeToolName> = Object.fromEntries(
  Object.values(CLAUDE_CODE_TOOL_REGISTRY)
    .filter((spec): spec is ClaudeCodeToolSpec & { replacesPiTool: string } => !!spec.replacesPiTool)
    .map((spec) => [spec.replacesPiTool, spec.name]),
);

const TOOL_NAME_SET = new Set<string>(CLAUDE_CODE_TOOL_NAMES);

/**
 * Known description prefixes for each Claude Code tool: always starts with the
 * fallback description, and grows as real Claude Code descriptions are captured
 * and re-registered onto Pi's tool definitions.
 */
const knownDescriptions = new Map<ClaudeCodeToolName, Set<string>>(
  CLAUDE_CODE_TOOL_NAMES.map((name) => [name, new Set([CLAUDE_CODE_TOOL_DESCRIPTIONS[name]])]),
);

export function isKnownClaudeCodeToolName(name: string): name is ClaudeCodeToolName {
  return TOOL_NAME_SET.has(name);
}

/** Record a captured Claude Code description so re-registered tools remain recognised. */
export function rememberClaudeCodeDescription(name: ClaudeCodeToolName, description: string): void {
  const set = knownDescriptions.get(name);
  if (set && description) set.add(description);
}

/**
 * If `description` belongs to this extension's Claude Code tool `name`, returns
 * whatever Pi appended after the tool's own description (such as codemode's call
 * note); otherwise returns `undefined`.
 */
export function stripClaudeCodeDescriptionPrefix(name: string, description: string | undefined): string | undefined {
  if (!isKnownClaudeCodeToolName(name) || typeof description !== "string") return undefined;
  const prefixes = knownDescriptions.get(name);
  if (!prefixes) return undefined;
  // Longest matching prefix first so an extended description doesn't leave stray text.
  let best: string | undefined;
  for (const prefix of prefixes) {
    if (description.startsWith(prefix) && (best === undefined || prefix.length > best.length)) {
      best = prefix;
    }
  }
  return best === undefined ? undefined : description.slice(best.length);
}

/**
 * Whether a declared tool is one of this extension's Claude Code tools. Codemode's `on`
 * mode appends how scripts call a tool to its description, so only the start must match.
 */
export function isClaudeCodeTool(tool: { name: string; description?: string }): tool is {
  name: ClaudeCodeToolName;
  description: string;
} {
  return stripClaudeCodeDescriptionPrefix(tool.name, tool.description) !== undefined;
}

/**
 * Whether a declared Claude Code tool carries the definition captured from Claude Code
 * (see claude-prompt.ts) rather than this extension's short fallback description. Tools
 * Claude Code never sends count as captured: Pi's definition is the one they get anyway.
 */
export function hasCapturedDefinition(tool: { name: string; description?: string }): boolean {
  if (!isKnownClaudeCodeToolName(tool.name) || typeof tool.description !== "string") return false;
  if (CLAUDE_CODE_UNCAPTURED_TOOL_NAMES.has(tool.name)) return true;
  const fallback = CLAUDE_CODE_TOOL_DESCRIPTIONS[tool.name];
  for (const prefix of knownDescriptions.get(tool.name) ?? []) {
    if (prefix !== fallback && tool.description.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Validate `claudeTools` against the registry and return the scoped Claude Code
 * `permissions.deny` rules for the tools that support scoped rules.
 */
export function denyRulesForTools(claudeTools: readonly string[]): string[] {
  const unknown = claudeTools.filter((name) => !isKnownClaudeCodeToolName(name));
  if (unknown.length) throw new Error(`No deny rule for Claude Code tool: ${unknown.join(", ")}`);
  const rules: string[] = [];
  const seen = new Set<string>();
  for (const name of claudeTools) {
    const rule = CLAUDE_CODE_TOOL_REGISTRY[name as ClaudeCodeToolName].denyRule;
    if (rule && !seen.has(rule)) {
      seen.add(rule);
      rules.push(rule);
    }
  }
  return rules;
}
