import { writeSync } from "node:fs";
import { BorderedLoader, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { workerSettings } from "./claude-cli.ts";
import { formatCodeReview, runReviewSubagent } from "./claude-code-review.ts";
import { captureClaudeCodeRequest, claudeCodeModelId, type CaptureInput } from "./claude-prompt.ts";
import { CLAUDE_CODE_TOOL_NAMES } from "./claude-tools/names.ts";
import { activePrimaryCwd } from "./claude-tools/state.ts";
import { commandToolCallId, queueCommand, withUnrunCommands } from "./command-reply.ts";
import { PROVIDER_ID, resolvedModelId } from "./model-catalog.ts";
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
  "code-review":
    "Review your changes for bugs with Claude Code's /code-review (optional level, target, --fix, --stack, --include-nits, --include-pre-existing)",
  simplify: "Clean up your changed code with Claude Code's /simplify (optional target)",
  "security-review": "Review your branch's changes for security problems with Claude Code's /security-review",
  init: "Write a CLAUDE.md for this project with Claude Code's /init",
  loop: "Run a prompt or command on a recurring interval with Claude Code's /loop (e.g. /loop 5m check CI)",
  verify: "Verify your code change end-to-end with Claude Code's /verify",
  batch: "Plan and run a large-scale change across parallel worktree agents with Claude Code's /batch",
  debug: "Investigate and diagnose an issue with Claude Code's /debug",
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
  "run-skill-generator",
  "eval-builder",
  "claude-approvals",
  "doctor",
  "fewer-permission-prompts",
  "update-config",
  "plugin-authoring",
  "schedule",
] as const;

export type ClaudeCodeSkillName = ClaudeCodeCommandName | (typeof CLAUDE_CODE_EXTRA_SKILLS)[number];

/** Built-in aliases Claude Code accepts for its commands/skills. */
const SKILL_ALIASES: Record<string, ClaudeCodeSkillName> = {
  review: "code-review",
  proactive: "loop",
};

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

const CODE_REVIEW_LEVELS = ["low", "medium", "high", "xhigh", "max"];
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
  "batch",
  "debug",
  "eval-builder",
  "claude-approvals",
  "doctor",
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

/** Ask the local Claude Code to expand `/name args`, without sending anything to Anthropic. */
export async function captureClaudeCodeCommand(input: CaptureInput & { name: ClaudeCodeSkillName; args?: string }): Promise<string> {
  const { name, args, ...capture } = input;
  const typed = `/${name}${args?.trim() ? ` ${args.trim()}` : ""}`;
  try {
    return await captureClaudeCodeRequest({
      ...capture,
      what: `Claude Code's /${name}`,
      prompt: typed,
      parse: (payload) => parseCapturedCommand(payload, typed),
      settings: commandSettings(),
      // security-review runs git diff and git log first, which takes a while on a big branch.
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

/** The capture input for the session's model, folder and Claude Code installation. */
export function commandCaptureInput(ctx: { model?: { id: string; baseUrl?: string }; cwd: string; signal?: AbortSignal }): CaptureInput {
  const id = ctx.model && resolvedModelId(ctx.model);
  const model = id && /claude/iu.test(id) ? claudeCodeModelId(id) : undefined;
  return { ...(model ? { model } : {}), cwd: ctx.cwd, env: claudeCodeEnv(), signal: ctx.signal };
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
export function commandMessage(name: ClaudeCodeSkillName, body: string): string {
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
 * Run `work` under a loader that Escape cancels, in Pi's terminal UI; elsewhere
 * (print, JSON, RPC) just run it. Returns undefined when the user cancelled.
 */
async function withLoader<T>(ctx: ExtensionCommandContext, message: string, work: (signal?: AbortSignal) => Promise<T>): Promise<T | undefined> {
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
async function untilRunEnds(ctx: ExtensionCommandContext): Promise<void> {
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

/**
 * Register `/code-review`, `/simplify`, `/security-review` and `/init`. They need
 * Claude Code mode, since Claude Code's prompts call its tools by name. code-review
 * runs as in Claude Code: a subagent reviews, and the findings, as Claude Code
 * formats them, are the command's result (a turn of its own on this extension's
 * provider, see command-reply.ts; otherwise a notice). The others go to Claude as a
 * user message.
 */
export function registerClaudeCodeCommands(pi: ExtensionAPI, modeOn: (ctx: ExtensionCommandContext) => boolean): void {
  // A queued /code-review whose turn went to another provider, which can't run it (see
  // command-reply.ts): that model is told it didn't run, and so is the user.
  pi.on("context", (event, ctx) => {
    if (ctx.model?.provider === PROVIDER_ID) return undefined;
    const unrun = withUnrunCommands(ctx.sessionManager.getSessionId(), event.messages, (args) =>
      `The user typed /code-review${args.trim() ? ` ${args.trim()}` : ""}, but it didn't run: ${CODE_REVIEW_UNRUN}`,
    );
    if (!unrun) return undefined;
    if (ctx.hasUI) ctx.ui.notify(`/code-review didn't run: ${CODE_REVIEW_UNRUN}`, "warning");
    return { messages: unrun.messages };
  });
  for (const [name, description] of Object.entries(CLAUDE_CODE_COMMANDS) as Array<[ClaudeCodeCommandName, string]>) {
    pi.registerCommand(name, {
      description,
      ...(name === "code-review" ? { getArgumentCompletions: codeReviewCompletions } : {}),
      handler: async (args, ctx) => {
        const session = ctx.sessionManager.getSessionId();
        if (!modeOn(ctx)) {
          ctx.ui.notify(`/${name} needs Claude Code mode: select a ${PROVIDER_ID} model (and leave PI_CLAUDE_CODE_TOOLS on).`, "warning");
          return;
        }
        const review = name === "code-review";
        // On this extension's provider, /code-review is a turn of its own: the provider has
        // the Skill tool run the review, so hosts show it as work with its duration (and
        // stopping the turn stops it), then answers with the findings as a normal reply
        // (command-reply.ts). A running turn finishes first.
        if (
          review &&
          ctx.mode !== "print" &&
          ctx.mode !== "json" &&
          ctx.model?.provider === PROVIDER_ID &&
          pi.getActiveTools().includes("Skill")
        ) {
          const prompt = codeReviewPrompt(args);
          const toolArgs: Record<string, string> = { skill: "code-review" };
          if (args.trim()) toolArgs.args = args.trim();
          queueCommand(session, prompt, args, { id: commandToolCallId(), name: "Skill", arguments: toolArgs });
          pi.sendMessage(
            { customType: CODE_REVIEW_MESSAGE, content: prompt, display: false, details: { args: args.trim() } },
            ctx.isIdle() ? { triggerTurn: true } : { deliverAs: "followUp", triggerTurn: true },
          );
          return;
        }
        // Otherwise the command isn't part of the running turn, so stopping that turn doesn't
        // drop it. It runs where Claude's tools do: in the worktree, after EnterWorktree.
        const input = commandCaptureInput({ model: ctx.model, cwd: activePrimaryCwd(ctx) });
        const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
        let body: string | undefined;
        try {
          body = await withLoader(ctx, review ? "Reviewing your changes with Claude Code's /code-review…" : `Claude Code is expanding /${name}…`, async (signal) => {
            const expanded = await captureClaudeCodeCommand({ ...input, signal, name, args });
            if (!review) return expanded;
            const report = await runReviewSubagent({ prompt: expanded, cwd: input.cwd, model, effort: ctx.thinkingLevel, signal });
            return formatCodeReview({ ...input, signal, args, report });
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(detail, "error");
          return;
        }
        if (body === undefined) {
          ctx.ui.notify(`/${name} cancelled.`, "info");
          return;
        }
        // Expanding (and reviewing) can take minutes. The user may have moved to another
        // session meanwhile (Pi's old ctx then throws), or left Claude Code mode.
        if (!sameSession(ctx, session)) {
          try {
            ctx.ui.notify(`/${name} wasn't sent: the session changed while ${review ? "it ran" : "Claude Code expanded it"}.`, "warning");
          } catch {
            // The old session's UI is gone.
          }
          return;
        }
        if (review) {
          // As in Claude Code, the findings are the command's output; Claude sees them from the next turn on.
          pi.sendMessage({ customType: CODE_REVIEW_MESSAGE, content: codeReviewMessage(args, body), display: true, details: { args: args.trim() } }, { triggerTurn: false });
          // `pi -p` prints only an assistant reply, and Pi sends other stdout writes to stderr.
          if (ctx.mode === "print") writeSync(1, `${body.trim()}\n`);
          return;
        }
        if (!modeOn(ctx)) {
          ctx.ui.notify(`/${name} wasn't sent: Claude Code mode was turned off while Claude Code expanded it.`, "warning");
          return;
        }
        const message = commandMessage(name, body);
        if (ctx.isIdle()) pi.sendUserMessage(message);
        else pi.sendUserMessage(message, { deliverAs: "followUp" });
        // `pi -p /init` ends the session once the command returns, before the run it
        // started; there, return only after the run.
        if (ctx.mode === "print" || ctx.mode === "json") await untilRunEnds(ctx);
      },
    });
  }
}
