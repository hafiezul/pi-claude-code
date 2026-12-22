import { randomBytes } from "node:crypto";
import { writeSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BorderedLoader, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { workerSettings } from "./claude-cli.ts";
import { formatCodeReview, reviewSubagentRunner, runReviewSubagent } from "./claude-code-review.ts";
import { captureClaudeCodeRequest, claudeCodeModelId, type CaptureInput } from "./claude-prompt.ts";
import { startBackgroundAgent } from "./claude-tools/agents.ts";
import { CLAUDE_CODE_TOOL_NAMES } from "./claude-tools/names.ts";
import { activePrimaryCwd, announceBackgroundEvent, ensureSubagentSessionPath, getSessionState, type SubagentRecord } from "./claude-tools/state.ts";
import { backgroundTasksDisabled } from "./claude-tools/subagent-env.ts";
import { commandToolCallId, queueCommand, withUnrunCommands } from "./command-reply.ts";
import { debugPromptForPi, enableDebugLog } from "./debug-log.ts";
import { PROVIDER_ID, resolvedModelId } from "./model-catalog.ts";
import { claudeCodeEnv } from "./env.ts";
import { applyReviewChoices, CODE_REVIEW_LEVELS, parseReviewArguments } from "./review-arguments.ts";

/**
 * Claude Code's built-in prompt commands, as Pi commands and as skills Claude can
 * load with the `Skill` tool.
 *
 * Their text belongs to Claude Code and changes between versions (code-review's
 * depends on the effort level and flags too), so the extension doesn't ship it.
 * It runs the user's `claude -p "/code-review high"` against the same local
 * recorder that reads Claude Code's system prompt, takes the expanded command
 * from the recorded request, and hands it to Claude in Pi, where Pi runs every
 * tool call. Nothing reaches Anthropic.
 */
export const CLAUDE_CODE_COMMANDS = {
  "code-review":
    "Review your changes for bugs with Claude Code's /code-review (optional level, target, --fix, --stack, --include-nits, --include-pre-existing)",
  simplify: "Clean up your changed code with Claude Code's /simplify (optional target)",
  "security-review": "Review your branch's changes for security problems with Claude Code's /security-review",
  init: "Write a CLAUDE.md for this project with Claude Code's /init",
  loop: "Run a prompt or command on a recurring interval with Claude Code's /loop (e.g. /loop 5m check CI)",
  verify: "Verify your code change end-to-end with Claude Code's /verify",
  batch: "Plan and run a large-scale change across parallel worktree agents with Claude Code's /batch",
  debug: "Investigate and diagnose an issue with Claude Code's /debug",
  doctor: "Check your Claude Code setup for problems with Claude Code's /doctor",
  "run-skill-generator": "Write a skill that launches this project's app with Claude Code's /run-skill-generator",
} as const;

export type ClaudeCodeCommandName = keyof typeof CLAUDE_CODE_COMMANDS;

/**
 * Additional built-in Claude Code skills advertised in Claude Code's environment
 * note. They are callable through the Skill tool without crowding Pi's slash
 * command menu.
 */
export const CLAUDE_CODE_EXTRA_SKILLS = [
  "dataviz",
  "claude-api",
  "run",
  "eval-builder",
  "claude-approvals",
  "fewer-permission-prompts",
  "update-config",
  "plugin-authoring",
  "schedule",
  "workflow-authoring",
] as const;

export type ClaudeCodeSkillName = ClaudeCodeCommandName | (typeof CLAUDE_CODE_EXTRA_SKILLS)[number];

/** Built-in aliases Claude Code accepts for its commands/skills. */
const SKILL_ALIASES: Record<string, ClaudeCodeSkillName> = {
  review: "code-review",
  proactive: "loop",
  checkup: "doctor",
};

/** Aliases that work as typed commands too, where no other command has the name. */
const COMMAND_ALIASES: Record<string, ClaudeCodeCommandName> = { review: "code-review", proactive: "loop" };

/**
 * Commands only the user may start: Claude Code marks them `disable-model-invocation`
 * (checked with 2.1.355). A command another version adds to these is refused by Claude Code
 * itself, which answers Claude's Skill calls (`launchClaudeCodeSkill`).
 */
const USER_ONLY_SKILLS = new Set<ClaudeCodeSkillName>(["verify", "batch", "debug", "run-skill-generator", "doctor"]);

export function isUserOnlySkill(name: ClaudeCodeSkillName): boolean {
  return USER_ONLY_SKILLS.has(name);
}

/** Claude Code's answer when Claude tries to start a skill that is the user's to start. */
export function userOnlySkillError(name: string): string {
  return (
    `Skill ${name} cannot be used with Skill tool due to disable-model-invocation. Ask the user to run /${name} themselves — ` +
    "it cannot be invoked via the Skill tool. Do not replicate this skill's workflow by other means — it is reserved for explicit user invocation."
  );
}

const EXTRA_SKILL_SET = new Set<string>(CLAUDE_CODE_EXTRA_SKILLS);

export function isClaudeCodeCommandName(name: string): name is ClaudeCodeCommandName {
  return Object.hasOwn(CLAUDE_CODE_COMMANDS, name);
}

/** Resolve a Claude Code built-in command, skill, or alias name. */
export function resolveClaudeCodeSkillName(name: string): ClaudeCodeSkillName | undefined {
  const clean = name.trim().replace(/^\//u, "");
  const canonical = SKILL_ALIASES[clean] ?? clean;
  if (isClaudeCodeCommandName(canonical) || EXTRA_SKILL_SET.has(canonical)) {
    return canonical as ClaudeCodeSkillName;
  }
  return undefined;
}

const CODE_REVIEW_FLAGS = [
  "--fix",
  "--comment",
  "--max-findings",
  "--include-nits",
  "--include-pre-existing",
  "--stack",
];
/**
 * What Claude can't ask for on its own, only the user: `ultra` starts a review in
 * Anthropic's cloud, and `--comment` / `--post` post on the pull request as the user.
 */
const USER_ONLY_ARGUMENTS: Record<string, string> = {
  ultra: "Claude can't start a cloud review",
  "--comment": "only you can have the findings posted on the pull request; type /code-review --comment",
  "--post": "only you can have the findings posted on the pull request; type /code-review ultra --post",
  "--no-post": "only applies to user-started /code-review ultra runs",
};

/** Built-in skills that accept a free-text prompt/question argument. */
const FREE_TEXT_ARG_SKILLS = new Set<ClaudeCodeSkillName>([
  "loop",
  "eval-builder",
  "claude-approvals",
  "claude-api",
  "dataviz",
  "run",
  "schedule",
  "update-config",
]);

const TARGET_TOKEN = /^[\w#][\w#./@+-]*$/u;

/**
 * The arguments Claude may pass when it starts a command with the Skill tool.
 * Claude chooses them, and they go into Claude Code's command line, where a
 * command's `!` lines may use them, so code-review and simplify only pass
 * safe levels, flags and plain targets, prompt skills reject shell-expansion
 * patterns, and no-argument skills accept nothing.
 * Returns an error message, or the arguments.
 */
export function skillArguments(name: ClaudeCodeSkillName, args: string | undefined): { args?: string; error?: string } {
  const trimmed = (args ?? "").trim();
  if (!trimmed) return {};
  if (name === "code-review") {
    const words = trimmed.split(/\s+/u).filter(Boolean);
    for (const [index, word] of words.entries()) {
      const userOnly = USER_ONLY_ARGUMENTS[word.toLowerCase()];
      if (userOnly) return { error: `/code-review doesn't take "${word}" here: ${userOnly}` };
      if (word === "--max-findings" && !/^(?:\d+|all|default)$/u.test(words[index + 1] ?? "")) {
        return { error: "/code-review's --max-findings needs a number, all or default after it" };
      }
      const ok = CODE_REVIEW_LEVELS.includes(word) || CODE_REVIEW_FLAGS.includes(word) || TARGET_TOKEN.test(word);
      if (!ok) {
        return {
          error: `/code-review doesn't take "${word}" here: use a level (${CODE_REVIEW_LEVELS.join(", ")}), --fix, --max-findings, --include-nits, --include-pre-existing, --stack or a PR number, branch or path`,
        };
      }
    }
    return { args: words.join(" ") };
  }
  if (name === "simplify") {
    const words = trimmed.split(/\s+/u).filter(Boolean);
    for (const word of words) {
      if (!TARGET_TOKEN.test(word)) {
        return { error: `/simplify doesn't take "${word}" here: pass a plain path, branch, or target` };
      }
    }
    return { args: words.join(" ") };
  }
  if (FREE_TEXT_ARG_SKILLS.has(name)) {
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(trimmed) || trimmed.includes("!`")) {
      return { error: `/${name} arguments cannot contain control characters or shell-expansion syntax` };
    }
    return { args: trimmed.replace(/\s+/gu, " ") };
  }
  return { error: `/${name} takes no arguments` };
}

const OPEN_REMINDER = "<system-reminder>";
const CLOSE_REMINDER = "</system-reminder>";

/**
 * A text block of the command, or null for one of Claude Code's reminders. Claude
 * Code (2.1.355, recorded for each command) sends each reminder as a text block of
 * its own, with one opening and one closing tag, and never puts one in the
 * command's blocks; a command's text (a diff, say) may quote the tags anywhere
 * else. Any other layout is refused rather than guessed at, since a wrong guess
 * would send the account's e-mail to the model or cut the command short.
 */
function commandBlock(text: string): string | null {
  const block = text.trim();
  const opens = block.startsWith(OPEN_REMINDER);
  const closes = block.endsWith(CLOSE_REMINDER);
  if (!opens && !closes) return block;
  const single = block.indexOf(OPEN_REMINDER, 1) === -1 && block.indexOf(CLOSE_REMINDER) === block.length - CLOSE_REMINDER.length;
  if (opens && closes && single) return null;
  throw new Error("Claude Code's request put a reminder and other text in one block, which this extension doesn't read; update the extension for this Claude Code version");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * The expanded command from a request Claude Code made for `typed` (`/name args`):
 * the text of its first user message without Claude Code's reminders, which carry
 * the account's e-mail and other session details.
 */
export function parseCapturedCommand(payload: unknown, typed: string): string {
  if (!isRecord(payload) || !Array.isArray(payload.messages)) throw new Error("Claude Code's request had no messages");
  // Claude Code's side requests (a title, a quota check) carry no tools; the command's request does.
  if (!Array.isArray(payload.tools) || !payload.tools.length) throw new Error("Claude Code's request had no tools");
  const first = payload.messages.find((message) => isRecord(message) && message.role === "user");
  const content = isRecord(first) ? first.content : undefined;
  const blocks = typeof content === "string" ? [content] : Array.isArray(content) ? content : [];
  const texts = blocks
    .map((block) => (typeof block === "string" ? block : isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .map(commandBlock)
    .filter((text): text is string => !!text);
  const body = texts.join("\n\n");
  if (!body) throw new Error("Claude Code's request had no command text");
  // An unknown command reaches the model as the typed text.
  const command = typed.trim().split(/\s/u)[0]!;
  if (body === typed.trim()) throw new Error(`this Claude Code has no ${command} command`);
  // A prompt command arrives under its own name tag; code-review, which Claude Code runs
  // as a subagent, arrives as its bare prompt (its first request with tools, recorded).
  if (command !== "/code-review" && !body.includes(`<command-name>${command}</command-name>`)) {
    throw new Error(`Claude Code's request wasn't ${command}`);
  }
  return body;
}

/**
 * Settings for expanding a command. A command's `!` lines run through Claude
 * Code's Bash permissions while it builds the prompt (security-review runs
 * `git status`, `git diff` and `git log`), so those read-only git commands are
 * allowed; under `dontAsk` every other command is refused. Claude Code checks
 * the files such a command reads against Read rules, so Bash and the read-only
 * tools have no deny rule, and the deny-everything hook is left out; every
 * other tool stays denied. The recorder never answers, so Claude Code calls no
 * tool itself.
 */
const EXPANSION_TOOLS = new Set<string>(["Bash", "Read", "Glob", "Grep"]);
export function commandSettings(): Record<string, unknown> {
  const { hooks: _hooks, ...settings } = workerSettings({}, CLAUDE_CODE_TOOL_NAMES.filter((name) => !EXPANSION_TOOLS.has(name)));
  const permissions = (settings.permissions ?? {}) as Record<string, unknown>;
  return { ...settings, permissions: { ...permissions, allow: ["Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)"] } };
}

export interface ExpandedCommand {
  prompt: string;
  /** The effort Claude Code runs it at: /code-review's level, or else the session's. */
  effort?: string;
}

function requestEffort(payload: unknown): string | undefined {
  const config = isRecord(payload) ? payload.output_config : undefined;
  return isRecord(config) && typeof config.effort === "string" ? config.effort : undefined;
}

/** Ask the local Claude Code to expand `/name args`, without sending anything to Anthropic. */
export async function expandClaudeCodeCommand(input: CaptureInput & { name: ClaudeCodeSkillName; args?: string }): Promise<ExpandedCommand> {
  const { name, args, ...capture } = input;
  const typed = `/${name}${args?.trim() ? ` ${args.trim()}` : ""}`;
  if (name === "code-review" && parseReviewArguments(args ?? "").cloud) throw new Error(CLOUD_REVIEW);
  try {
    return await captureClaudeCodeRequest({
      ...capture,
      what: `Claude Code's /${name}`,
      prompt: typed,
      parse: (payload) => {
        const effort = requestEffort(payload);
        return { prompt: parseCapturedCommand(payload, typed), ...(effort ? { effort } : {}) };
      },
      settings: commandSettings(),
      // security-review runs git diff and git log first, which takes a while on a big branch.
      timeoutMs: capture.timeoutMs ?? 180_000,
    });
  } catch (error) {
    throw shellLineFailure(name, error) ?? error;
  }
}

export async function captureClaudeCodeCommand(input: CaptureInput & { name: ClaudeCodeSkillName; args?: string }): Promise<string> {
  return (await expandClaudeCodeCommand(input)).prompt;
}

/**
 * Why `/code-review ultra` isn't run here. Expanding it would start it: `claude -p` launches
 * the cloud review and exits without the findings, having used one of the plan's free runs
 * or its usage credits (https://code.claude.com/docs/en/ultrareview).
 */
const CLOUD_REVIEW =
  "/code-review ultra runs in Anthropic's cloud and can use a free run or usage credits, so it isn't started from Pi. " +
  "Run `claude ultrareview` in your terminal (with a PR number or base branch if you like); it waits for the findings and prints them.";

/** What Claude gets for a Skill call: the tool's result, and the instructions that follow it. */
export interface SkillLaunch {
  result: string;
  isError: boolean;
  instructions: string;
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : "")).join("\n");
}

/** Read what Claude Code answered the Skill call `callId` with from its next request. */
export function parseSkillLaunch(payload: unknown, callId: string): SkillLaunch {
  const messages = isRecord(payload) && Array.isArray(payload.messages) ? payload.messages : [];
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "user" || !Array.isArray(message.content)) continue;
    const at = message.content.findIndex((block) => isRecord(block) && block.type === "tool_result" && block.tool_use_id === callId);
    if (at < 0) continue;
    const result = message.content[at] as Record<string, unknown>;
    const instructions = message.content
      .slice(at + 1)
      .map((block) => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? commandBlock(block.text) : null))
      .filter((text): text is string => !!text)
      .join("\n\n");
    return { result: blockText(result.content), isError: result.is_error === true, instructions };
  }
  throw new Error("Claude Code's request had no answer to the Skill call");
}

/**
 * Have the local Claude Code load a built-in skill the way it does for Claude: the recorder
 * answers its first request with a `Skill` call, and the next request holds what Claude Code
 * tells Claude. That is worded differently from a typed command, and says so when Claude
 * may not start the skill. Nothing reaches Anthropic.
 */
export async function launchClaudeCodeSkill(input: CaptureInput & { skill: string; name: ClaudeCodeSkillName; args?: string }): Promise<SkillLaunch> {
  const { skill, name, args, ...capture } = input;
  const settings = commandSettings();
  const permissions = settings.permissions as { allow: string[] };
  const callId = `toolu_pi${randomBytes(12).toString("hex")}`;
  try {
    return await captureClaudeCodeRequest({
      ...capture,
      what: `Claude Code's ${name} skill`,
      prompt: "Load the skill.",
      settings: { ...settings, permissions: { ...permissions, allow: [...permissions.allow, "Skill"] } },
      // Side requests (a title, say) have no tools.
      answer: (payload) =>
        Array.isArray(payload.tools) && payload.tools.length
          ? { type: "tool_use", id: callId, name: "Skill", input: { skill, ...(args ? { args } : {}) } }
          : undefined,
      parse: (payload) => parseSkillLaunch(payload, callId),
      timeoutMs: capture.timeoutMs ?? 180_000,
    });
  } catch (error) {
    throw shellLineFailure(name, error) ?? error;
  }
}

/**
 * When one of a command's `!` lines failed (security-review's `git log origin/HEAD...`
 * in a repository without an origin, say), an error that names it, ahead of
 * the warnings Claude Code prints first.
 */
function shellLineFailure(name: ClaudeCodeSkillName, error: unknown): Error | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const failed = /Shell command failed for pattern "!`([^`]+)`":\s*(?:\[stderr\]\s*)?([^\n]*)/u.exec(message);
  if (!failed) return undefined;
  return new Error(`/${name} couldn't start: Claude Code ran \`${failed[1]}\` for it, which failed: ${failed[2]!.trim() || "no output"}`);
}

/** Pi's thinking level as Claude Code's effort, whose lowest level is `low`. */
function captureEffort(level: string | undefined): string | undefined {
  if (!level) return undefined;
  return level === "off" || level === "minimal" ? "low" : level;
}

/** The capture input for the session's model, effort, folder and Claude Code installation. */
export function commandCaptureInput(ctx: { model?: { id: string; baseUrl?: string }; cwd: string; signal?: AbortSignal; thinkingLevel?: string }): CaptureInput {
  const id = ctx.model && resolvedModelId(ctx.model);
  const model = id && /claude/iu.test(id) ? claudeCodeModelId(id) : undefined;
  const effort = captureEffort(ctx.thinkingLevel);
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), cwd: ctx.cwd, env: claudeCodeEnv(), signal: ctx.signal };
}

/** Why a queued /code-review didn't run on the model that got its turn. */
const CODE_REVIEW_UNRUN = `the model was switched before its turn, and only ${PROVIDER_ID} models run it this way. Run /code-review again.`;

/** The custom message type a finished /code-review is posted as. */
export const CODE_REVIEW_MESSAGE = "code-review";

/** A finished review as the conversation keeps it, so Claude can act on it later. */
export function codeReviewMessage(args: string | undefined, result: string): string {
  return `Result of /code-review${args?.trim() ? ` ${args.trim()}` : ""}:\n\n${result.trim()}`;
}

/**
 * The typed command, which the conversation keeps before the review that answers it.
 * It must not start with `/`: replayed into a Claude Code worker on a later turn, such a
 * user message is not kept as text, and the request no longer matches Pi's history.
 */
export function codeReviewPrompt(args: string | undefined): string {
  return `<command-name>/code-review</command-name>\n<command-args>${args?.trim() ?? ""}</command-args>`;
}

/**
 * The command as a user message. Pi shows a `<skill>` block collapsed, as it does
 * for `/skill:name`, instead of the whole prompt.
 */
export function commandMessage(name: string, body: string): string {
  // A diff may hold `</skill>`, which would end the block early and show it whole.
  const safe = body.replaceAll("</skill>", "<\\/skill>");
  return `<skill name="${name}" location="Claude Code">\n${safe}\n</skill>`;
}

const COMMAND_MESSAGE = /^<skill name="[\w-]+" location="Claude Code">\n([\s\S]*)\n<\/skill>$/u;

/** The command inside {@link commandMessage}: the block is only for Pi's display. */
export function unwrapCommandMessage(text: string): string | undefined {
  return COMMAND_MESSAGE.exec(text)?.[1]?.replaceAll("<\\/skill>", "</skill>");
}

type ContextMessage = { role: string; content?: unknown };

/** Pi's messages with each command as Claude Code sends it, or undefined when there is none. */
export function withPlainCommands<T extends ContextMessage>(messages: readonly T[]): T[] | undefined {
  let changed = false;
  const result = messages.map((message) => {
    if (message.role !== "user") return message;
    const { content } = message;
    if (typeof content === "string") {
      const plain = unwrapCommandMessage(content);
      if (plain === undefined) return message;
      changed = true;
      return { ...message, content: plain };
    }
    if (!Array.isArray(content)) return message;
    const blocks = content.map((block) => {
      const plain = isRecord(block) && block.type === "text" && typeof block.text === "string" ? unwrapCommandMessage(block.text) : undefined;
      if (plain === undefined) return block;
      changed = true;
      return { ...block, text: plain };
    });
    return { ...message, content: blocks };
  });
  return changed ? result : undefined;
}

function codeReviewCompletions(prefix: string) {
  const words = prefix.split(/\s+/u);
  const last = words.pop() ?? "";
  // After --max-findings comes a number; a level comes once.
  if (words.at(-1) === "--max-findings") return null;
  const hasLevel = words.some((word) => CODE_REVIEW_LEVELS.includes(word));
  const offered = [...(hasLevel ? [] : CODE_REVIEW_LEVELS), ...CODE_REVIEW_FLAGS];
  const items = offered.filter((word) => word.startsWith(last) && !words.includes(word)).map((word) => {
    const value = [...words, word].join(" ");
    return { value, label: word };
  });
  return items.length ? items : null;
}

/**
 * Run `work` under a loader that Escape cancels, in Pi's terminal UI; elsewhere
 * (print, JSON, RPC) just run it. Returns undefined when the user cancelled.
 */
export async function withLoader<T>(ctx: ExtensionCommandContext, message: string, work: (signal?: AbortSignal) => Promise<T>): Promise<T | undefined> {
  if (ctx.mode !== "tui" || !ctx.hasUI) return work();
  let cancelled = false;
  let failure: { error: unknown } | undefined;
  const result = await ctx.ui.custom<T | undefined>((tui, theme, _keys, done) => {
    const loader = new BorderedLoader(tui, theme, message);
    loader.onAbort = () => {
      cancelled = true;
      done(undefined);
    };
    work(loader.signal).then(done, (error: unknown) => {
      failure = { error };
      done(undefined);
    });
    return loader;
  });
  if (cancelled) return undefined;
  if (failure) throw failure.error;
  return result;
}

/**
 * Wait for the run a just-sent message starts, then for Pi to be idle again. Pi
 * marks the run active only after checking the model and its login, so give it
 * up to 30 seconds to start; a message that never starts one (Pi reports why)
 * doesn't keep the command waiting.
 */
export async function untilRunEnds(ctx: ExtensionCommandContext): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (ctx.isIdle() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  await ctx.waitForIdle();
}

/** Whether `ctx` is still the session `id`: after a switch, Pi's old ctx throws. */
function sameSession(ctx: ExtensionCommandContext, id: string): boolean {
  try {
    return ctx.sessionManager.getSessionId() === id;
  } catch {
    return false;
  }
}

/** Whether /code-review can be a turn of its own, which the provider answers (command-reply.ts). */
function canRunReviewTurn(pi: ExtensionAPI, ctx: Partial<ExtensionContext>): boolean {
  return ctx.model?.provider === PROVIDER_ID && pi.getActiveTools().includes("Skill");
}

/**
 * Run /code-review as a turn: the provider has the Skill tool run the review, so hosts show it
 * as work with its duration (and stopping the turn stops it), then answers with the findings
 * as a normal reply. A running turn finishes first. `typed` is what the user sees the command
 * as, `args` what it runs with. Returns false when this session can't.
 */
export function startReviewTurn(pi: ExtensionAPI, ctx: Partial<ExtensionContext>, args: string, typed = args): boolean {
  if (!canRunReviewTurn(pi, ctx) || !ctx.sessionManager) return false;
  const prompt = codeReviewPrompt(typed);
  const toolArgs: Record<string, string> = { skill: "code-review" };
  if (args.trim()) toolArgs.args = args.trim();
  queueCommand(ctx.sessionManager.getSessionId(), prompt, args, { id: commandToolCallId(), name: "Skill", arguments: toolArgs });
  pi.sendMessage(
    { customType: CODE_REVIEW_MESSAGE, content: prompt, display: false, details: { args: typed.trim() } },
    ctx.isIdle?.() === false ? { deliverAs: "followUp", triggerTurn: true } : { triggerTurn: true },
  );
  announceBackgroundEvent();
  return true;
}

const REVIEW_STATUS = "claude-code-review";

/** Reviews that run in the background, by session. */
function runningReviews(ctx: Partial<ExtensionContext>): SubagentRecord[] {
  return [...getSessionState(ctx).agents.values()].filter((agent) => agent.subagentType === "code-review" && agent.status === "running");
}

/**
 * Run a typed /code-review as Claude Code's terminal does: in a background subagent, while the
 * user goes on. Claude is told that it runs, and gets the findings as a notification that
 * starts a turn once the review ends.
 */
async function startBackgroundReview(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  args: string,
  typed: string,
  notices: readonly string[],
): Promise<void> {
  const state = getSessionState(ctx);
  const cwd = activePrimaryCwd(ctx);
  const description = `/code-review${typed.trim() ? ` ${typed.trim()}` : ""}`;
  const number = [...state.agents.values()].filter((agent) => agent.subagentType === "code-review").length + 1;
  const name = number === 1 ? "code-review" : `code-review-${number}`;
  const id = `a${randomBytes(8).toString("hex")}`;
  const startedAt = Date.now();
  const record: SubagentRecord = {
    id,
    name,
    description,
    subagentType: "code-review",
    cwd,
    sessionFile: await ensureSubagentSessionPath(ctx, id),
    status: "running",
    history: [],
    launch: { ...(ctx.model ? { model: `${ctx.model.provider}/${ctx.model.id}` } : {}) },
  };
  const input = commandCaptureInput({ model: ctx.model, cwd, thinkingLevel: ctx.thinkingLevel });
  const fallbackEffort = ctx.thinkingLevel;
  const running = `Running in the background as @${name}`;
  await startBackgroundAgent(ctx, {
    record,
    prompt: async (signal) => {
      const expanded = await expandClaudeCodeCommand({ ...input, signal, name: "code-review", args });
      const effort = expanded.effort ?? fallbackEffort;
      if (effort) record.launch = { ...record.launch, effort };
      return expanded.prompt;
    },
    run: reviewSubagentRunner(),
    onEnd: () => {
      try {
        if (!runningReviews(ctx).length) ctx.ui.setStatus(REVIEW_STATUS, undefined);
        const how = record.status === "completed" ? "finished" : record.status;
        ctx.ui.notify(`Agent "${description}" ${how} · ${Math.round((Date.now() - startedAt) / 1000)}s`, "info");
      } catch {
        // The session, and its UI, are gone.
      }
    },
  });
  ctx.ui.setStatus(REVIEW_STATUS, `◯ ${name}  ${description}`);
  // In one notice: Pi replaces a notice that directly follows another.
  ctx.ui.notify([description, ...notices.map((notice) => `∷ ${notice}`), `  ⎿  ${running}`].join("\n"), "info");
  // What Claude Code keeps of the command in the conversation, so Claude knows of the review.
  pi.sendMessage(
    {
      customType: CODE_REVIEW_MESSAGE,
      content: [
        "<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user. It's recorded here as context for later messages.</local-command-caveat>",
        description,
        `<local-command-stdout>${running}</local-command-stdout>\n<forked-skill-launch>${JSON.stringify({ agentId: id, skillName: "code-review", description })}</forked-skill-launch>`,
      ].join("\n\n"),
      display: false,
      details: { args: typed.trim() },
    },
    { triggerTurn: false },
  );
}

/** Expand a command, with /debug pointed at a log of this Pi session. */
async function expandForSession(ctx: ExtensionCommandContext, input: CaptureInput, name: ClaudeCodeCommandName, args: string): Promise<ExpandedCommand> {
  if (name !== "debug") return expandClaudeCodeCommand({ ...input, name, args });
  // Claude Code turns its own log on too; keep that out of the user's ~/.claude/debug.
  const scratch = join(tmpdir(), `pi-claude-code-debug-${randomBytes(8).toString("hex")}.txt`);
  try {
    const expanded = await expandClaudeCodeCommand({ ...input, env: { ...input.env, CLAUDE_CODE_DEBUG_LOGS_DIR: scratch }, name, args });
    return { ...expanded, prompt: debugPromptForPi(expanded.prompt, enableDebugLog(ctx), input.cwd) };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Register Claude Code's commands. They need Claude Code mode, since Claude Code's prompts
 * call its tools by name. code-review runs as in Claude Code: a subagent reviews, in the
 * background in Pi's terminal, and as a turn of its own in other hosts (command-reply.ts),
 * where Claude Code waits for it too. The others go to Claude as a user message.
 */
export function registerClaudeCodeCommands(pi: ExtensionAPI, modeOn: (ctx: ExtensionCommandContext) => boolean): void {
  pi.on("context", (event, ctx) => {
    // On this extension's provider Claude gets commands as Claude Code sends them.
    if (ctx.model?.provider === PROVIDER_ID) {
      const messages = withPlainCommands(event.messages);
      return messages ? { messages } : undefined;
    }
    // A queued /code-review whose turn went to another provider, which can't run it (see
    // command-reply.ts): that model is told it didn't run, and so is the user.
    const unrun = withUnrunCommands(ctx.sessionManager.getSessionId(), event.messages, (args) =>
      `The user typed /code-review${args.trim() ? ` ${args.trim()}` : ""}, but it didn't run: ${CODE_REVIEW_UNRUN}`,
    );
    if (!unrun) return undefined;
    if (ctx.hasUI) ctx.ui.notify(`/code-review didn't run: ${CODE_REVIEW_UNRUN}`, "warning");
    return { messages: unrun.messages };
  });

  const register = (command: string, name: ClaudeCodeCommandName, description: string) => {
    pi.registerCommand(command, {
      description,
      ...(name === "code-review" ? { getArgumentCompletions: codeReviewCompletions } : {}),
      handler: async (args, ctx) => {
        const session = ctx.sessionManager.getSessionId();
        if (!modeOn(ctx)) {
          ctx.ui.notify(`/${command} needs Claude Code mode: select a ${PROVIDER_ID} model (and leave PI_CLAUDE_CODE_TOOLS on).`, "warning");
          return;
        }
        if (name === "code-review") {
          await runTypedReview(pi, ctx, args, session);
          return;
        }
        // The command isn't part of a running turn, so stopping that turn doesn't drop it.
        // It runs where Claude's tools do: in the worktree, after EnterWorktree.
        const input = commandCaptureInput({ model: ctx.model, cwd: activePrimaryCwd(ctx), thinkingLevel: ctx.thinkingLevel });
        let expanded: ExpandedCommand | undefined;
        try {
          expanded = await withLoader(ctx, `Claude Code is expanding /${name}…`, (signal) => expandForSession(ctx, { ...input, signal }, name, args));
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
          return;
        }
        if (!expanded) {
          ctx.ui.notify(`/${name} cancelled.`, "info");
          return;
        }
        // Expanding can take minutes. The user may have moved to another session meanwhile
        // (Pi's old ctx then throws), or left Claude Code mode.
        if (!stillHere(ctx, session, name, "Claude Code expanded it")) return;
        if (!modeOn(ctx)) {
          ctx.ui.notify(`/${name} wasn't sent: Claude Code mode was turned off while Claude Code expanded it.`, "warning");
          return;
        }
        const message = commandMessage(name, expanded.prompt);
        if (ctx.isIdle()) pi.sendUserMessage(message);
        else pi.sendUserMessage(message, { deliverAs: "followUp" });
        // `pi -p /init` ends the session once the command returns, before the run it
        // started; there, return only after the run.
        if (ctx.mode === "print" || ctx.mode === "json") await untilRunEnds(ctx);
      },
    });
  };
  for (const [name, description] of Object.entries(CLAUDE_CODE_COMMANDS) as Array<[ClaudeCodeCommandName, string]>) {
    register(name, name, description);
  }
  // Pi renames both commands when two share a name, so an alias only takes a free one.
  const aliased = new Set<string>();
  pi.on("session_start", () => {
    const taken = new Set((pi.getCommands?.() ?? []).map((command) => command.name));
    for (const [alias, name] of Object.entries(COMMAND_ALIASES)) {
      if (aliased.has(alias) || taken.has(alias)) continue;
      aliased.add(alias);
      register(alias, name, `Alias of /${name}`);
    }
  });
}

/** Whether the user is still in the session a command was typed in; says so when not. */
function stillHere(ctx: ExtensionCommandContext, session: string, name: string, meanwhile: string): boolean {
  if (sameSession(ctx, session)) return true;
  try {
    ctx.ui.notify(`/${name} wasn't sent: the session changed while ${meanwhile}.`, "warning");
  } catch {
    // The old session's UI is gone.
  }
  return false;
}

async function runTypedReview(pi: ExtensionAPI, ctx: ExtensionCommandContext, typed: string, session: string): Promise<void> {
  if (parseReviewArguments(typed).cloud) {
    ctx.ui.notify(CLOUD_REVIEW, "warning");
    return;
  }
  const watched = ctx.mode !== "print" && ctx.mode !== "json";
  const { args, notices } = applyReviewChoices(typed, { remember: watched });

  if (watched && canRunReviewTurn(pi, ctx)) {
    // Claude Code's terminal reviews in the background, unless a review already runs there or
    // background tasks are off. Other hosts wait for the review, as its SDK does.
    if (ctx.mode === "tui" && !backgroundTasksDisabled() && !runningReviews(ctx).length) {
      const start = () => startBackgroundReview(pi, ctx, args, typed, notices);
      if (ctx.isIdle()) await start();
      // A running turn finishes first, and may still change what there is to review.
      else void ctx.waitForIdle().then(() => (sameSession(ctx, session) ? start() : undefined)).catch(() => undefined);
      return;
    }
    if (notices.length) ctx.ui.notify(notices.join(" "), "info");
    startReviewTurn(pi, ctx, args, typed);
    return;
  }
  if (watched && notices.length) ctx.ui.notify(notices.join(" "), "info");

  const input = commandCaptureInput({ model: ctx.model, cwd: activePrimaryCwd(ctx), thinkingLevel: ctx.thinkingLevel });
  const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  let findings: string | undefined;
  try {
    findings = await withLoader(ctx, "Reviewing your changes with Claude Code's /code-review…", async (signal) => {
      const expanded = await expandClaudeCodeCommand({ ...input, signal, name: "code-review", args });
      const report = await runReviewSubagent({ prompt: expanded.prompt, cwd: input.cwd, model, effort: expanded.effort ?? ctx.thinkingLevel, signal });
      // `claude -p` prints the findings as the review wrote them, for scripts to read.
      if (ctx.mode === "print") return report;
      return formatCodeReview({ ...input, signal, args, report });
    });
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    return;
  }
  if (findings === undefined) {
    ctx.ui.notify("/code-review cancelled.", "info");
    return;
  }
  if (!stillHere(ctx, session, "code-review", "it ran")) return;
  // As in Claude Code, the findings are the command's output; Claude sees them from the next turn on.
  pi.sendMessage({ customType: CODE_REVIEW_MESSAGE, content: codeReviewMessage(typed, findings), display: true, details: { args: typed.trim() } }, { triggerTurn: false });
  // `pi -p` prints only an assistant reply, and Pi sends other stdout writes to stderr.
  if (ctx.mode === "print") writeSync(1, `${findings.trim()}\n`);
}
