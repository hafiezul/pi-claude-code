import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defineTool, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import { envFlagEnabled } from "../env.ts";
import { AUTONOMOUS_LOOP, AUTONOMOUS_LOOP_DYNAMIC, deliverScheduledPrompt } from "./scheduled-prompt.ts";
import { emitWithNextPrompt, getBoundPi, getSessionState, sessionIdle, type CronJob } from "./state.ts";
import { isSubagent } from "./subagent-env.ts";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const IDLE_RETRY_MS = 2_000;
const MAX_CRON_JOBS = 50;
const MINUTE_MS = 60_000;
const FIVE_MINUTES_MS = 5 * MINUTE_MS;
const MAX_LATE_MS = 30 * MINUTE_MS;
const MAX_EARLY_MS = 90_000;
/** A run exactly five minutes after the last would find a five-minute prompt cache just expired. */
const FIVE_MINUTE_LEAD_MS = 15_000;

const cronCreateParameters = Type.Object(
  {
    cron: Type.String({ description: 'Standard 5-field cron expression in local time: "M H DoM Mon DoW" (e.g. "*/5 * * * *").' }),
    prompt: Type.String({ description: "The prompt to enqueue at each fire time." }),
    recurring: Type.Optional(Type.Boolean({ description: "true (default) = fire on every cron match until deleted or auto-expired after 30 days. false = fire once then delete." })),
    durable: Type.Optional(Type.Boolean({ description: "true = keep the job when this session ends; the next session in this project takes it over. Only when the user asks for that." })),
  },
  { additionalProperties: false },
);

const cronDeleteParameters = Type.Object(
  {
    id: Type.String({ description: "Job ID returned by CronCreate" }),
  },
  { additionalProperties: false },
);

const cronListParameters = Type.Object({}, { additionalProperties: false });

const scheduleWakeupParameters = Type.Object(
  {
    delaySeconds: Type.Optional(Type.Number({ description: "Seconds from now to wake up. Clamped to [60, 3600] by the runtime." })),
    reason: Type.Optional(Type.String({ description: "One short sentence explaining the chosen delay." })),
    prompt: Type.Optional(Type.String({ description: "The /loop input to fire on wake-up." })),
    stop: Type.Optional(Type.Boolean({ description: "Set to true to end the dynamic loop immediately." })),
    noop: Type.Optional(Type.Boolean({ description: "true = nothing changed; false = something happened worth keeping." })),
  },
  { additionalProperties: false },
);

interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function parseField(field: string, min: number, max: number, mapSevenToZero = false): Set<number> {
  const result = new Set<number>();
  for (const part of field.split(",")) {
    const [rangePart, stepPart] = part.trim().split("/");
    if (!rangePart) throw new Error(`Invalid cron field "${field}"`);
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) throw new Error(`Invalid cron step "${part}"`);

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-");
      start = Number(a);
      end = Number(b);
    } else {
      start = Number(rangePart);
      end = stepPart !== undefined ? max : start;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`Invalid cron range "${part}" (expected ${min}-${max})`);
    }
    for (let value = start; value <= end; value += step) {
      result.add(mapSevenToZero && value === 7 ? 0 : value);
    }
  }
  if (result.size === 0) throw new Error(`Empty cron field "${field}"`);
  return result;
}

export function parseCronExpression(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/u);
  try {
    if (fields.length !== 5) throw new Error("5 fields are needed");
    return {
      minutes: parseField(fields[0]!, 0, 59),
      hours: parseField(fields[1]!, 0, 23),
      daysOfMonth: parseField(fields[2]!, 1, 31),
      months: parseField(fields[3]!, 1, 12),
      daysOfWeek: parseField(fields[4]!, 0, 7, true),
      domWildcard: fields[2] === "*",
      dowWildcard: fields[4] === "*",
    };
  } catch {
    throw new Error(`<tool_use_error>Invalid cron expression '${expr}'. Expected 5 fields: M H DoM Mon DoW.</tool_use_error>`);
  }
}

/** Compute the next local time strictly after `after` that matches `expr`. */
export function nextCronDate(expr: string, after: Date = new Date()): Date {
  const parsed = parseCronExpression(expr);
  const candidate = new Date(after.getTime());
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  const limit = after.getTime() + 366 * 24 * 60 * 60 * 1000;
  while (candidate.getTime() <= limit) {
    if (!parsed.months.has(candidate.getMonth() + 1)) {
      candidate.setMonth(candidate.getMonth() + 1, 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }
    const domMatch = parsed.daysOfMonth.has(candidate.getDate());
    const dowMatch = parsed.daysOfWeek.has(candidate.getDay());
    const dayMatches =
      parsed.domWildcard && parsed.dowWildcard
        ? true
        : parsed.domWildcard
          ? dowMatch
          : parsed.dowWildcard
            ? domMatch
            : domMatch || dowMatch;
    if (!dayMatches) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.hours.has(candidate.getHours())) {
      candidate.setHours(candidate.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!parsed.minutes.has(candidate.getMinutes())) {
      candidate.setMinutes(candidate.getMinutes() + 1, 0, 0);
      continue;
    }
    return candidate;
  }
  throw new Error(`<tool_use_error>Cron expression '${expr}' does not match any calendar date in the next year.</tool_use_error>`);
}

export function describeCron(expr: string): string {
  const fields = expr.trim().split(/\s+/u);
  if (fields.length !== 5) return expr;
  const [m, h, dom, mon, dow] = fields as [string, string, string, string, string];
  if (dom === "*" && mon === "*" && dow === "*") {
    const stepMin = /^\*\/(\d+)$/u.exec(m);
    if (stepMin && h === "*") return `Every ${stepMin[1]} minutes`;
    if (m === "*" && h === "*") return "Every minute";
    if (/^\d+$/u.test(m) && /^\d+$/u.test(h)) {
      const hour = Number(h);
      const ampm = hour >= 12 ? "PM" : "AM";
      const h12 = hour % 12 || 12;
      return `Every day at ${h12}:${String(Number(m)).padStart(2, "0")} ${ampm}`;
    }
  }
  return expr;
}

function formatRunDate(ts: number): string {
  const d = new Date(ts);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const h = d.getHours();
  const ampm = h >= 12 ? "pm" : "am";
  const h12 = h % 12 || 12;
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${months[d.getMonth()]} ${d.getDate()} ${h12}:${min}${ampm}`;
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

/** A job's place within its spread: the same share between 0 and 1 every time. */
function jobShare(id: string): number {
  return createHash("sha256").update(id).digest().readUInt32BE(0) / 2 ** 32;
}

/**
 * When a job really runs next. Claude Code spreads scheduled runs, so that many sessions
 * don't call the API in the same second
 * (https://code.claude.com/docs/en/scheduled-tasks#jitter): recurring jobs run late by up
 * to half the gap to the next run and at most 30 minutes, always by the same amount;
 * every-five-minutes jobs run 4:45 after the last run instead; and one-shot jobs set for
 * :00 or :30 run up to 90 seconds early.
 */
export function nextRunTime(job: Pick<CronJob, "id" | "cron" | "recurring">, after: Date = new Date()): number {
  const now = after.getTime();
  const share = jobShare(job.id);
  const match = nextCronDate(job.cron, after);
  if (!job.recurring) {
    const early = match.getMinutes() % 30 === 0 ? share * MAX_EARLY_MS : 0;
    return Math.max(now, match.getTime() - early);
  }
  if (job.cron.trim().split(/\s+/u).join(" ") === "*/5 * * * *") return now + FIVE_MINUTES_MS - FIVE_MINUTE_LEAD_MS;
  const gap = nextCronDate(job.cron, match).getTime() - match.getTime();
  return Math.round(match.getTime() + share * Math.min(gap / 2, MAX_LATE_MS));
}

function scheduleCronTimer(ctx: Partial<ExtensionContext>, state: ReturnType<typeof getSessionState>, job: CronJob): void {
  if (job.timer) clearTimeout(job.timer);
  const wait = Math.min(Math.max(0, job.nextRunAt - Date.now()), MAX_TIMEOUT_MS);
  job.timer = setTimeout(() => {
    if (!state.cronJobs.has(job.id)) return;
    if (Date.now() < job.nextRunAt) {
      scheduleCronTimer(ctx, state, job);
      return;
    }
    // Jobs only fire between turns. One that comes due during a turn runs once after it.
    if (!sessionIdle(state)) {
      job.timer = setTimeout(() => scheduleCronTimer(ctx, state, job), IDLE_RETRY_MS);
      job.timer.unref();
      return;
    }
    if (job.durable && !stillOurs(ctx, job)) {
      state.cronJobs.delete(job.id);
      return;
    }
    const isFinal = !job.recurring || Date.now() >= job.expiresAt;
    const note =
      isFinal && job.recurring
        ? `\n\n[Note: this recurring job (${job.id}) has reached its 30-day session limit and will not fire again.]`
        : "";
    void deliverScheduledPrompt(ctx, "claude-code-cron", job.prompt, note);
    if (isFinal) {
      state.cronJobs.delete(job.id);
      saveJobs(ctx);
      return;
    }
    try {
      job.nextRunAt = nextRunTime(job);
      scheduleCronTimer(ctx, state, job);
    } catch {
      state.cronJobs.delete(job.id);
      saveJobs(ctx);
    }
  }, wait);
  job.timer.unref();
}

// ---------------------------------------------------------------- jobs that outlive a process

/** The session's own jobs, for when it is resumed. */
export const CRON_ENTRY_TYPE = "claude-code-cron-jobs";

type SavedJob = Pick<CronJob, "id" | "cron" | "prompt" | "recurring" | "createdAt">;
interface DurableJob extends SavedJob {
  /** The process that runs it. */
  owner?: number;
}

const savedJob = ({ id, cron, prompt, recurring, createdAt }: SavedJob): SavedJob => ({ id, cron, prompt, recurring, createdAt });

/** Durable jobs of a project. Not Claude Code's own file: both programs would run what it holds. */
function durableFile(ctx: Partial<ExtensionContext>): string {
  const project = createHash("sha256").update(ctx.cwd ?? process.cwd()).digest("hex").slice(0, 16);
  return join(getAgentDir(), "claude-code-schedules", `${project}.json`);
}

function readDurable(file: string): DurableJob[] {
  try {
    const jobs = (JSON.parse(readFileSync(file, "utf8")) as { tasks?: DurableJob[] }).tasks;
    return (Array.isArray(jobs) ? jobs : []).filter((job) => typeof job?.id === "string" && typeof job.cron === "string" && typeof job.prompt === "string" && Number.isFinite(job.createdAt));
  } catch {
    return [];
  }
}

function writeDurable(file: string, project: string, tasks: DurableJob[]): void {
  if (!tasks.length) return rmSync(file, { force: true });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${process.pid}.tmp`;
  writeFileSync(next, JSON.stringify({ project, tasks }, null, 2), { encoding: "utf8", mode: 0o600 });
  renameSync(next, file);
}

const running = (pid: number | undefined): boolean => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Another session may have deleted the job, or taken it over. */
function stillOurs(ctx: Partial<ExtensionContext>, job: CronJob): boolean {
  return readDurable(durableFile(ctx)).some((saved) => saved.id === job.id && saved.owner === process.pid);
}

function saveJobs(ctx: Partial<ExtensionContext>): void {
  const jobs = [...getSessionState(ctx).cronJobs.values()];
  try {
    getBoundPi()?.appendEntry(CRON_ENTRY_TYPE, { jobs: jobs.filter((job) => !job.durable).map(savedJob) });
  } catch {
    // Only resuming the session needs it.
  }
  const file = durableFile(ctx);
  const others = readDurable(file).filter((job) => job.owner !== process.pid);
  const ours = jobs.filter((job) => job.durable).map((job) => ({ ...savedJob(job), owner: process.pid }));
  if (ours.length || others.length || existsSync(file)) writeDurable(file, ctx.cwd ?? process.cwd(), [...others, ...ours]);
}

function addJob(ctx: Partial<ExtensionContext>, saved: SavedJob, durable: boolean): CronJob {
  const state = getSessionState(ctx);
  const job: CronJob = {
    ...savedJob(saved),
    humanSchedule: describeCron(saved.cron),
    expiresAt: saved.createdAt + THIRTY_DAYS_MS,
    nextRunAt: nextRunTime(saved),
    ...(durable ? { durable } : {}),
  };
  state.cronJobs.set(job.id, job);
  scheduleCronTimer(ctx, state, job);
  return job;
}

/**
 * Bring back the jobs of a resumed session, and the project's durable ones no running session
 * has. Runs missed meanwhile aren't made up for; a one-shot job that was is reported instead.
 */
export function restoreJobs(ctx: Partial<ExtensionContext>, session: readonly SavedJob[]): SavedJob[] {
  if (envFlagEnabled(process.env.CLAUDE_CODE_DISABLE_CRON)) return [];
  const missed: SavedJob[] = [];
  const take = (job: SavedJob, durable: boolean) => {
    if (job.recurring) {
      if (Date.now() < job.createdAt + THIRTY_DAYS_MS) addJob(ctx, job, durable);
      return;
    }
    const due = nextCronDate(job.cron, new Date(job.createdAt)).getTime();
    if (due > Date.now()) addJob(ctx, job, durable);
    else if (durable) missed.push(job);
  };
  const durable = readDurable(durableFile(ctx)).filter((job) => !running(job.owner));
  for (const [jobs, kept] of [[session, false], [durable, true]] as const) {
    for (const job of jobs) {
      try {
        take(job, kept);
      } catch {
        // A schedule this version can't read.
      }
    }
  }
  if (!session.length && !durable.length) return [];
  // The missed ones have had their say, so they go.
  const file = durableFile(ctx);
  const gone = new Set(durable.map((job) => job.id));
  const others = readDurable(file).filter((job) => !gone.has(job.id));
  const ours = [...getSessionState(ctx).cronJobs.values()].filter((job) => job.durable).map((job) => ({ ...savedJob(job), owner: process.pid }));
  if (existsSync(file)) writeDurable(file, ctx.cwd ?? process.cwd(), [...others, ...ours]);
  return missed;
}

export function registerScheduleRestore(pi: ExtensionAPI, modeOn: (ctx: ExtensionContext) => boolean): void {
  pi.on("session_start", (_event, ctx) => {
    if (isSubagent() || !modeOn(ctx)) return;
    const saved = [...(ctx.sessionManager?.getBranch?.() ?? [])].reverse().find((entry) => entry.type === "custom" && entry.customType === CRON_ENTRY_TYPE) as
      | { data?: { jobs?: SavedJob[] } }
      | undefined;
    for (const job of restoreJobs(ctx, saved?.data?.jobs ?? [])) {
      const text = `A task scheduled for ${formatRunDate(nextCronDate(job.cron, new Date(job.createdAt)).getTime())} was missed while no session was open: ${job.prompt}`;
      if (ctx.hasUI) ctx.ui.notify(text, "warning");
      // Claude hears of it with the user's next message; it starts nothing by itself.
      emitWithNextPrompt("claude-code-cron-missed", `<system-reminder>\n${text}\nAsk the user whether to do it now.\n</system-reminder>`);
    }
  });
}

export const claudeCronCreateTool = defineTool({
  name: "CronCreate",
  label: "CronCreate",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.CronCreate,
  parameters: cronCreateParameters,
  defaultActive: false,
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    if (envFlagEnabled(process.env.CLAUDE_CODE_DISABLE_CRON)) {
      throw new Error("<tool_use_error>Scheduled tasks are turned off (CLAUDE_CODE_DISABLE_CRON).</tool_use_error>");
    }
    if (getSessionState(ctx).cronJobs.size >= MAX_CRON_JOBS) {
      throw new Error(`<tool_use_error>Too many scheduled jobs (max ${MAX_CRON_JOBS}). Cancel one first.</tool_use_error>`);
    }
    const recurring = params.recurring ?? true;
    const now = new Date();
    nextCronDate(params.cron, now);
    const id = randomBytes(4).toString("hex");
    // A subagent's jobs end with it.
    const durable = params.durable === true && !isSubagent();
    const job = addJob(ctx, { id, cron: params.cron, prompt: params.prompt, recurring, createdAt: now.getTime() }, durable);
    saveJobs(ctx);
    const { humanSchedule } = job;
    const kept = durable ? `Persisted to ${durableFile(ctx)}.` : "Session-only (not written to disk, dies when Claude exits).";

    const nextText = formatRunDate(job.nextRunAt);
    const text = recurring
      ? `Scheduled recurring job ${id} (${humanSchedule}). Next run: ${nextText}. ${kept} Auto-expires after 30 days. Use CronDelete to cancel sooner.`
      : `Scheduled one-shot task ${id} (${humanSchedule}). Next run: ${nextText}. ${kept} It will fire once then auto-delete.`;
    return { content: [{ type: "text", text }], details: { id, nextRunAt: job.nextRunAt, recurring } };
  },
});

export const claudeCronListTool = defineTool({
  name: "CronList",
  label: "CronList",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.CronList,
  parameters: cronListParameters,
  defaultActive: false,
  async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
    const jobs = [...getSessionState(ctx).cronJobs.values()];
    if (jobs.length === 0) {
      return { content: [{ type: "text", text: "No scheduled jobs." }], details: undefined };
    }
    const lines = jobs.map(
      (job) =>
        `${job.id} — ${job.humanSchedule} (${job.recurring ? "recurring" : "one-shot"})${job.durable ? "" : " [session-only]"}, next run ${formatRunDate(job.nextRunAt)}: ${job.prompt}`,
    );
    return { content: [{ type: "text", text: lines.join("\n") }], details: { count: jobs.length } };
  },
});

export const claudeCronDeleteTool = defineTool({
  name: "CronDelete",
  label: "CronDelete",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.CronDelete,
  parameters: cronDeleteParameters,
  defaultActive: false,
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    const state = getSessionState(ctx);
    const job = state.cronJobs.get(params.id);
    if (!job) {
      throw new Error(`<tool_use_error>No scheduled job with id '${params.id}'</tool_use_error>`);
    }
    if (job.timer) clearTimeout(job.timer);
    state.cronJobs.delete(params.id);
    saveJobs(ctx);
    return { content: [{ type: "text", text: `Deleted scheduled job ${params.id}.` }], details: { id: params.id } };
  },
});

/** Whether a wakeup continues a /loop, rather than being a reminder of its own. */
function isLoopPrompt(prompt: string): boolean {
  return prompt === AUTONOMOUS_LOOP || prompt === AUTONOMOUS_LOOP_DYNAMIC || /^\/(?:loop|proactive)\b/u.test(prompt.trim());
}

export const claudeScheduleWakeupTool = defineTool({
  name: "ScheduleWakeup",
  label: "ScheduleWakeup",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.ScheduleWakeup,
  parameters: scheduleWakeupParameters,
  defaultActive: false,
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    const state = getSessionState(ctx);
    if (params.stop) {
      const had = state.wakeup ? 1 : 0;
      if (state.wakeup?.timer) clearTimeout(state.wakeup.timer);
      const loop = !had || isLoopPrompt(state.wakeup!.prompt);
      state.wakeup = undefined;
      if (!loop) return { content: [{ type: "text", text: "Cancelled the pending wakeup." }], details: { cancelled: had } };
      return {
        content: [
          {
            type: "text",
            text:
              (had
                ? `Loop stopped — cancelled ${had} pending wakeup(s); no further dynamic-loop wakeups scheduled. `
                : "Loop stopped — any dynamic loop in this session is ended; there was no pending wakeup to cancel. ") +
              "If you are running a fixed-interval /loop (a recurring cron), it is NOT stopped by this call — cancel it with CronDelete. " +
              "If you armed a Monitor for this loop, TaskStop it now. Then write the loop's outcome for the user as ordinary visible response text — and end the turn.",
          },
        ],
        details: { cancelled: had },
      };
    }

    if (params.delaySeconds === undefined || !Number.isFinite(params.delaySeconds)) {
      throw new Error("<tool_use_error>delaySeconds is required unless stop is true.</tool_use_error>");
    }
    const clamped = Math.max(60, Math.min(3600, Math.round(params.delaySeconds)));
    // Wakeups share cron's one-minute steps: the first whole minute after the delay.
    const now = Date.now();
    const fireAt = Math.ceil((now + clamped * 1000) / MINUTE_MS) * MINUTE_MS;
    const seconds = Math.round((fireAt - now) / 1000);
    const prompt = params.prompt ?? AUTONOMOUS_LOOP_DYNAMIC;

    if (state.wakeup?.timer) clearTimeout(state.wakeup.timer);

    const fire = () => {
      if (!state.wakeup || state.wakeup.fireAt !== fireAt) return;
      if (!sessionIdle(state)) {
        state.wakeup.timer = setTimeout(fire, IDLE_RETRY_MS);
        state.wakeup.timer.unref();
        return;
      }
      const wakeup = state.wakeup;
      // Cleared once its message is on the way: a waiting print run ends when nothing is left.
      void deliverScheduledPrompt(ctx, "claude-code-wakeup", wakeup.prompt).finally(() => {
        if (state.wakeup === wakeup) state.wakeup = undefined;
      });
    };

    const timer = setTimeout(fire, fireAt - now);
    timer.unref();
    state.wakeup = { prompt, reason: params.reason, fireAt, timer };

    const loops = isLoopPrompt(prompt);
    const text =
      `Next wakeup scheduled for ${formatClock(fireAt)} (in ${seconds}s). ` +
      "If you owe the user a status update this tick, write it now as ordinary response text; then end the turn — the harness re-invokes you when the wakeup fires or a task-notification arrives." +
      (loops
        ? ""
        : " If the wakeup is only a fallback for background work, cancel it with `stop: true` when that work finishes, before you report. Keep it if it's also for anything else, such as a reminder the user asked for.");
    return { content: [{ type: "text", text }], details: { fireAt, delaySeconds: seconds } };
  },
});
