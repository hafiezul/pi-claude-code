import { writeSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getBoundPi, getSessionState, onBackgroundEvent, type BgTask, type ClaudeSessionState } from "./state.ts";
import { isForegroundSubagent, isSubagent, SUBAGENT_INBOX_ENV } from "./subagent-env.ts";
import { remindOfStructuredOutput } from "./structured-output.ts";
import { deliverInbox } from "./subagent-inbox.ts";

/**
 * What `claude -p` does with background work, for Pi's print and JSON modes.
 *
 * Pi ends such a session as soon as Claude's turn does, which would stop every subagent,
 * command and watch Claude left running and lose its result. Claude Code keeps the run
 * open instead, and Claude takes another turn with each result
 * (https://code.claude.com/docs/en/headless#background-tasks-at-exit). Subagents run in
 * JSON mode, so a subagent that starts subagents of its own waits for them the same way.
 */

export const PRINT_WAIT_CEILING_ENV = "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS";
const DEFAULT_WAIT_CEILING_MS = 600_000;
const WAIT_NOTICE_AFTER_MS = 5_000;
const POLL_MS = 200;

/** Marks, in a background subagent's JSON output, an answer it gave while its own commands still run. */
export const SUBAGENT_INTERIM_ENTRY = "claude-code-subagent-interim";

export function printWaitCeilingMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[PRINT_WAIT_CEILING_ENV]?.trim() ?? "";
  return /^\d+$/u.test(raw) ? Number(raw) : DEFAULT_WAIT_CEILING_MS;
}

function describe(task: BgTask): string {
  const label = task.description ?? task.command;
  const kind = task.type === "agent" ? "subagent" : task.type === "local_bash" ? "background command" : task.type;
  return `${kind} "${label}"`;
}

/** Running work that holds this run open. */
function heldBy(state: ClaudeSessionState, ctx?: Partial<ExtensionContext>): BgTask[] {
  const running = [...state.bgTasks.values()].filter((task) => task.status === "running" || task.noticeDue);
  // A subagent its parent waits for ends with its answer, and its commands with it.
  return isForegroundSubagent(ctx) ? running.filter((task) => task.type === "agent" || task.type === "workflow") : running;
}

export type WaitOutcome = "event" | "done" | "ceiling";

/**
 * Wait until background work queues a message for Claude, ends without one, or reaches
 * the ceiling. A command the main conversation started and a pending /loop wakeup are
 * waited for without a ceiling, and so is all of a subagent's own work: its parent can
 * stop it.
 */
export async function waitForBackgroundWork(
  ctx: Partial<ExtensionContext>,
  options: { ceilingMs?: number; onWaiting?: (tasks: BgTask[]) => void } = {},
): Promise<WaitOutcome> {
  const state = getSessionState(ctx);
  const nested = isSubagent(ctx);
  const pollInbox = nested && !state.subagent && Boolean(process.env[SUBAGENT_INBOX_ENV]);
  const ceiling = options.ceilingMs ?? printWaitCeilingMs();
  const startedAt = Date.now();
  let noticed = false;
  state.waitingForBackground = true;
  try {
    return await new Promise<WaitOutcome>((resolve) => {
      // The timer also keeps the process alive: scheduled wakeups don't.
      const timer = setInterval(() => check(), POLL_MS);
      const unsubscribeSession = onBackgroundEvent(() => end("event"), ctx);
      const unsubscribeDefault = state.subagent ? undefined : onBackgroundEvent(() => end("event"));
      const end = (outcome: WaitOutcome) => {
        clearInterval(timer);
        unsubscribeSession();
        unsubscribeDefault?.();
        resolve(outcome);
      };
      const check = () => {
        // Subprocess fallback: a message left in the inbox file wakes it via the event above.
        if (pollInbox && deliverInbox()) return;
        const tasks = heldBy(state, ctx);
        const wakeup = !!state.wakeup;
        if (!tasks.length && !wakeup) return end("done");
        const waited = Date.now() - startedAt;
        if (!noticed && waited >= WAIT_NOTICE_AFTER_MS) {
          noticed = true;
          options.onWaiting?.(tasks);
        }
        const uncapped = nested || ceiling === 0 || wakeup || tasks.some((task) => task.type === "local_bash");
        if (!uncapped && waited >= ceiling) end("ceiling");
      };
      check();
    });
  } finally {
    state.waitingForBackground = false;
  }
}

function answerText(message: unknown): string | undefined {
  const { role, stopReason, content } = message as { role?: string; stopReason?: string; content?: unknown };
  if (role !== "assistant" || stopReason !== "stop" || !Array.isArray(content)) return undefined;
  return content.flatMap((block: { type?: string; text?: string }) => (block.type === "text" && block.text ? [block.text] : [])).join("\n");
}

/**
 * Claude Code prints the answer of every turn a run takes. Pi prints only the last one, so
 * the earlier ones go out here (past Pi's guard, which sends other stdout writes to stderr).
 */
function registerEarlierAnswers(pi: ExtensionAPI, modeOn: () => boolean): void {
  let last: string | undefined;
  pi.on("message_end", (event, ctx) => {
    const text = ctx.mode === "print" && modeOn() ? answerText(event.message) : undefined;
    if (text === undefined) return undefined;
    const state = getSessionState(ctx);
    if (last?.trim() && !state.dropAnswer) writeSync(1, `${last}\n\n`);
    state.dropAnswer = false;
    last = text;
    return undefined;
  });
  pi.on("agent_settled", () => {
    last = undefined;
  });
}

/** Keep print and JSON runs, subagents among them, open for the background work Claude started. */
export function registerBackgroundWait(pi: ExtensionAPI, modeOn: () => boolean): void {
  registerEarlierAnswers(pi, modeOn);
  pi.on("agent_before_settle", async (event, ctx) => {
    if (!modeOn() || (ctx.mode !== "print" && ctx.mode !== "json") || event.outcome !== "completed") return undefined;
    // A result that arrived while Claude was still answering already starts the next turn.
    if (event.context.pendingMessages.length) return undefined;
    const state = getSessionState(ctx);
    const held = heldBy(state, ctx);
    if (!held.length && !state.wakeup) {
      remindOfStructuredOutput(ctx);
      return undefined;
    }
    // As Claude Code: a background subagent waits for its own subagents before it reports, but
    // reports at once when only its commands and watches run on, and again if they wake it.
    const nested = isSubagent(ctx);
    if (nested && !held.some((task) => task.type === "agent" || task.type === "workflow")) {
      if (state.subagent?.onInterim) state.subagent.onInterim();
      else getBoundPi(ctx)?.appendEntry(SUBAGENT_INTERIM_ENTRY, {});
    }
    const outcome = await waitForBackgroundWork(ctx, {
      onWaiting: (tasks) => {
        if (nested || !process.stderr.isTTY || (ctx.mode === "json" && process.stdout.isTTY)) return;
        const names = [...tasks.map(describe), ...(state.wakeup ? ["a scheduled wakeup"] : [])];
        process.stderr.write(`Waiting for background work to finish: ${names.join(", ")}\n`);
      },
    });
    state.wokenByEvent = outcome === "event";
    if (outcome === "done") remindOfStructuredOutput(ctx);
    if (outcome !== "ceiling") return undefined;
    const left = heldBy(state, ctx);
    process.stderr.write(
      `Background tasks still running ${Math.round(printWaitCeilingMs() / 1000)}s after the last turn (${left.map(describe).join(", ")}); stopping them. ` +
        `Set ${PRINT_WAIT_CEILING_ENV}=0 to wait indefinitely.\n`,
    );
    for (const task of left) {
      task.status = "stopped";
      void task.stop();
    }
    return undefined;
  });
}
