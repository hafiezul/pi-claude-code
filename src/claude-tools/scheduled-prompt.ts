import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  captureClaudeCodeCommand,
  commandCaptureInput,
  isUserOnlySkill,
  resolveClaudeCodeSkillName,
  startReviewTurn,
} from "../claude-commands.ts";
import { claudeConfigDir } from "../claude-md.ts";
import { activePrimaryCwd, emitBackgroundMessage, getBoundPi, getSessionState } from "./state.ts";
import { localSkillInstructions } from "./skill.ts";

/**
 * What a cron job or /loop wakeup sends when it fires. Claude Code treats the prompt like
 * one the user typed, but only runs commands Claude may start on its own; others, and
 * unknown ones, reach Claude as plain text
 * (https://code.claude.com/docs/en/scheduled-tasks#run-a-prompt-repeatedly-with-loop).
 */

/** What a bare `/loop <interval>` schedules with CronCreate. */
export const AUTONOMOUS_LOOP = "<<autonomous-loop>>";
/** What a bare `/loop` schedules with ScheduleWakeup. */
export const AUTONOMOUS_LOOP_DYNAMIC = "<<autonomous-loop-dynamic>>";

/** Headings of the part of an expanded bare /loop that holds for every run. */
const LOOP_INSTRUCTIONS = /^## (?:Autonomous-loop instructions[^\n]*|Loop tasks[^\n]*)\n+/mu;

/** The short reminder of a run whose instructions are already in the conversation. */
function loopReminder(sentinel: string): string {
  const dynamic = sentinel === AUTONOMOUS_LOOP_DYNAMIC;
  return [
    `# Autonomous loop tick${dynamic ? " (dynamic pacing)" : ""}`,
    "Run the autonomous check using the loop instructions established earlier in this conversation. If you cannot find them, treat this as a no-op tick.",
    ...(dynamic
      ? [
          `You scheduled this tick with ScheduleWakeup, not a recurring cron. To keep the loop alive, call ScheduleWakeup again this turn with \`prompt\` set to \`${AUTONOMOUS_LOOP_DYNAMIC}\` and \`noop\` set to whether this tick changed nothing; otherwise the loop ends here. ` +
            "While a Monitor is armed, keep `delaySeconds` at 1200–1800s: it is only the fallback. To stop the loop, call ScheduleWakeup with `stop: true` and TaskStop the monitor. " +
            "End the turn with a brief status update as ordinary visible text.",
        ]
      : []),
  ].join("\n\n");
}

const loopStatCache = new Map<string, { mtimes: string; digest: string }>();

async function loopFileMtimes(cwd: string): Promise<string> {
  const candidates = [
    join(cwd, "loop.md"),
    join(cwd, ".claude", "loop.md"),
    join(claudeConfigDir(), "loop.md"),
  ];
  const stats = await Promise.all(
    candidates.map(async (p) => {
      const info = await stat(p).catch(() => undefined);
      return info ? `${info.mtimeMs}:${info.size}` : "-";
    }),
  );
  return stats.join("|");
}

/**
 * The autonomous loop's instructions: in full the first time and after `loop.md` or the
 * conversation's compaction changed what Claude has, as a short reminder otherwise.
 */
async function loopPrompt(ctx: Partial<ExtensionContext>, sentinel: string): Promise<string> {
  const state = getSessionState(ctx);
  const cwd = activePrimaryCwd(ctx);
  const mtimes = await loopFileMtimes(cwd);
  const cached = loopStatCache.get(cwd);
  if (cached && cached.mtimes === mtimes && state.autonomousLoopSent === cached.digest) {
    return loopReminder(sentinel);
  }
  const expanded = await captureClaudeCodeCommand({ ...commandCaptureInput({ model: ctx.model, cwd }), name: "loop" });
  const start = LOOP_INSTRUCTIONS.exec(expanded);
  const instructions = start ? expanded.slice(start.index + start[0].length).trim() : expanded;
  const digest = createHash("sha256").update(instructions).digest("hex");
  loopStatCache.set(cwd, { mtimes, digest });
  if (state.autonomousLoopSent === digest) return loopReminder(sentinel);
  state.autonomousLoopSent = digest;
  return instructions;
}

async function expand(ctx: Partial<ExtensionContext>, prompt: string): Promise<string | undefined> {
  const text = prompt.trim();
  if (text === AUTONOMOUS_LOOP || text === AUTONOMOUS_LOOP_DYNAMIC) return loopPrompt(ctx, text);
  const typed = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/u.exec(text);
  if (!typed) return prompt;
  const [, command, rest] = typed as unknown as [string, string, string | undefined];
  const args = rest?.trim() || undefined;
  const local = await localSkillInstructions(ctx, command, args);
  if (local !== undefined) return local;
  const name = resolveClaudeCodeSkillName(command);
  if (!name || isUserOnlySkill(name)) return prompt;
  if (name === "code-review") {
    // A cloud review is the user's to start.
    if (/(?:^|\s)ultra(?:\s|$)/iu.test(args ?? "")) return prompt;
    const pi = getBoundPi(ctx);
    if (pi && startReviewTurn(pi, ctx, args ?? "")) return undefined;
  }
  return captureClaudeCodeCommand({ ...commandCaptureInput({ model: ctx.model, cwd: activePrimaryCwd(ctx) }), name, ...(args ? { args } : {}) });
}

/** Send a scheduled prompt to Claude, expanded if it is a command. */
export async function deliverScheduledPrompt(ctx: Partial<ExtensionContext>, customType: string, prompt: string, note = ""): Promise<void> {
  let content: string | undefined;
  try {
    content = await expand(ctx, prompt);
  } catch (error) {
    // Claude still gets the prompt, and why it isn't expanded.
    const detail = error instanceof Error ? error.message : String(error);
    content = `${prompt}\n\n[${detail.slice(0, 600)}]`;
  }
  if (content !== undefined) emitBackgroundMessage(customType, `${content}${note}`, { ctx });
}
