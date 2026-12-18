import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { workerSettings } from "./claude-cli.ts";
import { captureClaudeCodeRequest, claudeCodeModelId, type CaptureInput } from "./claude-prompt.ts";
import { CLAUDE_CODE_TOOL_NAMES } from "./claude-tools/names.ts";
import { claudeCodeEnv } from "./provider.ts";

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
  "code-review": "Review your changes for bugs with Claude Code's /code-review (optional level, target, --fix)",
  simplify: "Clean up your changed code with Claude Code's /simplify",
  "security-review": "Review your branch's changes for security problems with Claude Code's /security-review",
  init: "Write a CLAUDE.md for this project with Claude Code's /init",
} as const;

export type ClaudeCodeCommandName = keyof typeof CLAUDE_CODE_COMMANDS;

export function isClaudeCodeCommandName(name: string): name is ClaudeCodeCommandName {
  return Object.hasOwn(CLAUDE_CODE_COMMANDS, name);
}

const CODE_REVIEW_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const CODE_REVIEW_FLAGS = ["--fix", "--comment", "--max-findings"];

/**
 * The arguments Claude may pass when it starts a command with the Skill tool.
 * Claude chooses them, and they go into Claude Code's command line, where a
 * command's `!` lines may use them, so only code-review's level, flags and a
 * plain target (a PR number, branch or path that can't read as an option) pass.
 * Returns an error message, or the arguments.
 */
export function skillArguments(name: ClaudeCodeCommandName, args: string | undefined): { args?: string; error?: string } {
  const words = (args ?? "").trim().split(/\s+/u).filter(Boolean);
  if (!words.length) return {};
  if (name !== "code-review") return { error: `/${name} takes no arguments` };
  for (const [index, word] of words.entries()) {
    const ok =
      CODE_REVIEW_LEVELS.includes(word) ||
      CODE_REVIEW_FLAGS.includes(word) ||
      (words[index - 1] === "--max-findings" && /^(?:\d+|all|default)$/u.test(word)) ||
      /^[\w#][\w#./@+-]*$/u.test(word);
    if (!ok) return { error: `/code-review doesn't take "${word}" here: use a level (${CODE_REVIEW_LEVELS.join(", ")}), ${CODE_REVIEW_FLAGS.join(", ")} or a PR number, branch or path` };
  }
  return { args: words.join(" ") };
}

/** Claude Code sends each reminder as a text block of its own. */
const REMINDER_BLOCK = /^<system-reminder>[\s\S]*<\/system-reminder>$/u;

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
    .map((text) => text.trim())
    // Only whole blocks: a command's own text (a diff, say) may mention reminders.
    .filter((text) => text && !REMINDER_BLOCK.test(text));
  const body = texts.join("\n\n");
  if (!body) throw new Error("Claude Code's request had no command text");
  // An unknown command reaches the model as the typed text.
  const command = typed.trim().split(/\s/u)[0]!;
  if (body === typed.trim()) throw new Error(`this Claude Code has no ${command} command`);
  // A prompt command arrives under its own name tag; code-review, which Claude Code runs
  // as a subagent, arrives as its bare prompt.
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

/** Ask the local Claude Code to expand `/name args`, without sending anything to Anthropic. */
export function captureClaudeCodeCommand(input: CaptureInput & { name: ClaudeCodeCommandName; args?: string }): Promise<string> {
  const { name, args, ...capture } = input;
  const typed = `/${name}${args?.trim() ? ` ${args.trim()}` : ""}`;
  return captureClaudeCodeRequest({
    ...capture,
    what: `Claude Code's /${name}`,
    prompt: typed,
    parse: (payload) => parseCapturedCommand(payload, typed),
    settings: commandSettings(),
    // security-review runs git diff and git log first, which takes a while on a big branch.
    timeoutMs: capture.timeoutMs ?? 180_000,
  });
}

/** The capture input for the session's model, folder and Claude Code installation. */
export function commandCaptureInput(ctx: { model?: { id: string }; cwd: string; signal?: AbortSignal }): CaptureInput {
  const model = ctx.model && /claude/iu.test(ctx.model.id) ? claudeCodeModelId(ctx.model.id) : undefined;
  return { ...(model ? { model } : {}), cwd: ctx.cwd, env: claudeCodeEnv(), signal: ctx.signal };
}

/**
 * The command as a user message. Pi shows a `<skill>` block collapsed, as it does
 * for `/skill:name`, instead of the whole prompt.
 */
export function commandMessage(name: ClaudeCodeCommandName, body: string): string {
  // A diff may hold `</skill>`, which would end the block early and show it whole.
  const safe = body.replaceAll("</skill>", "<\\/skill>");
  return `<skill name="${name}" location="Claude Code">\n${safe}\n</skill>`;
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
 * Register `/code-review`, `/simplify`, `/security-review` and `/init`. They need
 * Claude Code mode, since Claude Code's prompts call its tools by name.
 */
export function registerClaudeCodeCommands(pi: ExtensionAPI, modeOn: (ctx: ExtensionCommandContext) => boolean): void {
  for (const [name, description] of Object.entries(CLAUDE_CODE_COMMANDS) as Array<[ClaudeCodeCommandName, string]>) {
    pi.registerCommand(name, {
      description,
      ...(name === "code-review" ? { getArgumentCompletions: codeReviewCompletions } : {}),
      handler: async (args, ctx) => {
        if (!modeOn(ctx)) {
          ctx.ui.notify(`/${name} needs Claude Code mode: select a Claude model (and leave PI_CLAUDE_CODE_TOOLS on).`, "warning");
          return;
        }
        // The command isn't part of the running turn, so stopping that turn doesn't drop it.
        const { signal: _turn, ...input } = commandCaptureInput(ctx);
        let body: string;
        try {
          body = await captureClaudeCodeCommand({ ...input, name, args });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(detail, "error");
          return;
        }
        const message = commandMessage(name, body);
        if (ctx.isIdle()) pi.sendUserMessage(message);
        else pi.sendUserMessage(message, { deliverAs: "followUp" });
      },
    });
  }
}
