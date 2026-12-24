import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { defineTool, type ExtensionContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { claudeConfigDir } from "../claude-md.ts";
import { captureClaudeCodeRequest } from "../claude-prompt.ts";
import { commandCaptureInput } from "../claude-commands.ts";
import { resolveToolPath } from "./core.ts";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import { activePrimaryCwd, emitSteerMessage, emitWithNextPrompt, getSessionState, type PlanModeState } from "./state.ts";

/**
 * Claude Code's plan mode and questions, which /batch plans with and /loop asks with. They
 * need someone to answer, so they are only there in Pi's terminal and in hosts that show
 * Pi's dialogs, and never in subagents.
 *
 * What plan mode asks of Claude is Claude Code's own text, read from the local `claude`
 * like its commands. Pi has no permission modes: while plan mode is on, an edit to any file
 * but the plan needs the user's OK.
 */

export const PLAN_MODE_MESSAGE = "claude-code-plan-mode";
const PLAN_STATUS = "claude-code-plan";
const PLAN_MODE_START = "Plan mode is active.";
/** Lines of a plan a dialog shows; the editor shows all of it. */
const PLAN_PREVIEW_LINES = 40;

const REJECTED =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
const STOP_AND_WAIT = `${REJECTED} STOP what you are doing and wait for the user to tell you how to proceed.`;

function reminder(text: string): string {
  return `<system-reminder>\n${text}\n</system-reminder>`;
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

const USER_CHOICE_MESSAGE = "claude-code-user-choice";

/**
 * The user turned a tool call down. Without a reason Claude stops, as in Claude Code, which
 * also repeats the choice in the user's own part of the conversation.
 */
function rejection(ctx: Partial<ExtensionContext>, feedback?: string) {
  if (feedback) emitSteerMessage(USER_CHOICE_MESSAGE, `[Tool call refused by user] ${feedback}`, ctx);
  else emitWithNextPrompt(USER_CHOICE_MESSAGE, "[Request interrupted by user for tool use]", ctx);
  const text = feedback ? `${REJECTED} To tell you how to proceed, the user said:\n${feedback}` : STOP_AND_WAIT;
  return { ...textResult(text), isError: true, ...(feedback ? {} : { terminate: true }) };
}

function requireUser(ctx: Partial<ExtensionContext>, tool: string): void {
  if (!ctx.hasUI) throw new Error(`<tool_use_error>${tool} needs a user who can answer, and this session has none.</tool_use_error>`);
}

// ---------------------------------------------------------------- Plan mode

/** Claude Code's plan mode instructions and the plan file they name, from its request. */
export function parsePlanMode(payload: unknown): { text: string; file: string } {
  const messages = (payload as { messages?: Array<{ content?: unknown }> } | undefined)?.messages ?? [];
  for (const { content } of messages) {
    const blocks = typeof content === "string" ? [content] : Array.isArray(content) ? content.map((block) => String(block?.text ?? "")) : [];
    for (const block of blocks) {
      const start = block.indexOf(PLAN_MODE_START);
      if (start < 0) continue;
      const text = block.slice(start).replace(/\n+Today's date is [^\n]*\s*$/u, "").trim();
      const file = /plan at (\S+\.md)\b/u.exec(text)?.[1];
      if (file) return { text, file };
    }
  }
  throw new Error("Claude Code's request had no plan mode instructions");
}

/** Used when the local Claude Code's own text can't be read. */
function fallbackPlanMode(): { text: string; file: string } {
  const file = join(claudeConfigDir(), "plans", `pi-${randomBytes(6).toString("hex")}.md`);
  return {
    file,
    text:
      `${PLAN_MODE_START} Explore and plan only: change nothing except the plan file, and run only read-only commands.\n\n` +
      `No plan file exists yet. You should create your plan at ${file} using the Write tool.\n\n` +
      "Ask the user with AskUserQuestion where their answer decides the approach. When the plan is complete, call ExitPlanMode to ask for approval; don't ask for it any other way.",
  };
}

async function planModeInstructions(ctx: ExtensionToolContext, signal: AbortSignal | undefined): Promise<{ text: string; file: string }> {
  try {
    return await captureClaudeCodeRequest({
      ...commandCaptureInput({ model: ctx.model, cwd: activePrimaryCwd(ctx), signal }),
      what: "Claude Code's plan mode",
      prompt: "Plan.",
      permissionMode: "plan",
      args: async () => ["--permission-prompt-tool", "stdio"],
      parse: parsePlanMode,
      timeoutMs: 30_000,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return fallbackPlanMode();
  }
}

/** The instructions for a session that already has a plan file. */
function returningToPlan(text: string, named: string, file: string): string {
  const again = text
    .replace(/No plan file exists yet\.[^\n]*/u, `A plan file already exists at ${named}. You can read it and make incremental edits using the Edit tool.`)
    .replaceAll(named, file);
  return (
    `## Re-entering Plan Mode\n\nYou are returning to plan mode, and ${file} holds the plan from before. Read it first. ` +
    "If the user now wants something else, start over and overwrite it; if this continues the same task, revise it and remove what no longer applies. " +
    `Either way, edit the plan file before you present the plan.\n\n${again}`
  );
}

function setPlanStatus(ctx: Partial<ExtensionContext>, on: boolean): void {
  ctx.ui?.setStatus?.(PLAN_STATUS, on ? "⏸ plan mode on" : undefined);
}

function leavePlanMode(ctx: Partial<ExtensionContext>, plan: PlanModeState): void {
  plan.active = false;
  setPlanStatus(ctx, false);
  emitSteerMessage(
    PLAN_MODE_MESSAGE,
    reminder(
      "## Exited Plan Mode\n\nYou have exited plan mode. You can now make edits, run tools, and take actions. " +
        `The plan file is located at ${plan.file} if you need to reference it.`,
    ),
    ctx,
  );
}

export const claudeEnterPlanModeTool = defineTool({
  name: "EnterPlanMode",
  label: "EnterPlanMode",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.EnterPlanMode,
  parameters: Type.Object({}, { additionalProperties: false }),
  defaultActive: false,
  async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
    requireUser(ctx, "EnterPlanMode");
    const state = getSessionState(ctx);
    const { text, file } = await planModeInstructions(ctx, signal);
    const before = state.planMode;
    state.planMode = { active: true, file: before?.file ?? file };
    setPlanStatus(ctx, true);
    emitSteerMessage(PLAN_MODE_MESSAGE, reminder(before ? returningToPlan(text, file, before.file) : text), ctx);
    return textResult(
      "Entered plan mode. You should now focus on exploring the codebase and designing an implementation approach.\n\n" +
        "Remember: DO NOT write or edit any files yet. This is a read-only exploration and planning phase.",
    );
  },
});

const YES = "Yes";
const NO = "No";
const EDIT_PLAN = "View or edit the plan";
const CHANGE_PLAN = "Tell Claude what to change";

function planPreview(plan: string): string {
  const lines = plan.trim().split("\n");
  if (lines.length <= PLAN_PREVIEW_LINES) return lines.join("\n");
  return `${lines.slice(0, PLAN_PREVIEW_LINES).join("\n")}\n… ${lines.length - PLAN_PREVIEW_LINES} more lines: choose "${EDIT_PLAN}" to read them`;
}

export const claudeExitPlanModeTool = defineTool({
  name: "ExitPlanMode",
  label: "ExitPlanMode",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.ExitPlanMode,
  parameters: Type.Object({ allowedPrompts: Type.Optional(Type.Array(Type.Unknown(), { description: "Deprecated: no longer used." })) }),
  defaultActive: false,
  async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
    requireUser(ctx, "ExitPlanMode");
    const planMode = getSessionState(ctx).planMode;
    if (!planMode?.active) {
      throw new Error(
        "<tool_use_error>You are not in plan mode. This tool is only for leaving plan mode after writing a plan. If your plan was already approved, go on with the implementation.</tool_use_error>",
      );
    }
    for (;;) {
      const plan = await readFile(planMode.file, "utf8").catch(() => "");
      if (!plan.trim()) {
        const choice = await ctx.ui.select("Exit plan mode?\n\nClaude wants to exit plan mode without a plan.", [YES, NO], { signal });
        if (choice !== YES) return rejection(ctx);
        leavePlanMode(ctx, planMode);
        return textResult("User has approved exiting plan mode. You can now proceed.");
      }
      const title = `Ready to code? Here is Claude's plan:\n\n${planPreview(plan)}\n\nWould you like to proceed? (${planMode.file})`;
      const choice = await ctx.ui.select(title, [YES, EDIT_PLAN, CHANGE_PLAN], { signal });
      if (choice === undefined) return rejection(ctx);
      if (choice === EDIT_PLAN) {
        const edited = await ctx.ui.editor("Claude's plan", plan);
        if (edited !== undefined && edited !== plan) await writeFile(planMode.file, edited, "utf8");
        continue;
      }
      if (choice === CHANGE_PLAN) {
        const feedback = (await ctx.ui.input(CHANGE_PLAN, undefined, { signal }))?.trim();
        if (!feedback) continue;
        return rejection(ctx, feedback);
      }
      emitSteerMessage(USER_CHOICE_MESSAGE, `[Plan written by Claude and approved by user]\n${plan.trim()}`, ctx);
      leavePlanMode(ctx, planMode);
      return textResult(
        "User has approved your plan. You can now start coding. Start with updating your todo list if applicable\n\n" +
          `Your plan has been saved to: ${planMode.file}\nYou can refer back to it if needed during implementation.\n\n## Approved Plan:\n${plan}`,
      );
    }
  },
});

const EDITING_TOOLS = new Set(["Edit", "Write", "NotebookEdit"]);

/** While plan mode is on, ask the user before Claude changes any file but the plan. */
export async function guardPlanMode(
  toolName: string,
  input: Record<string, unknown>,
  ctx: ExtensionContext,
): Promise<{ block: true; reason: string; terminate: true } | undefined> {
  const planMode = getSessionState(ctx).planMode;
  if (!planMode?.active || !EDITING_TOOLS.has(toolName)) return undefined;
  const named = input.file_path ?? input.notebook_path;
  if (typeof named !== "string") return undefined;
  const path = resolve(resolveToolPath(activePrimaryCwd(ctx), named));
  if (path === resolve(planMode.file)) return undefined;
  const leave = "Yes, and leave plan mode";
  const choice = ctx.hasUI ? await ctx.ui.select(`Plan mode is on. Let Claude change this file?\n\n${path}`, [YES, leave, NO], { signal: ctx.signal }) : undefined;
  if (choice === leave) leavePlanMode(ctx, planMode);
  return choice === YES || choice === leave ? undefined : { block: true, reason: STOP_AND_WAIT, terminate: true };
}

// ---------------------------------------------------------------- Questions

const questionParameters = Type.Object(
  {
    questions: Type.Array(
      Type.Object(
        {
          question: Type.String({ description: "The complete question to ask the user." }),
          header: Type.String({ description: "Very short label (max 12 chars)." }),
          options: Type.Array(
            Type.Object(
              {
                label: Type.String({ description: "The option as the user sees it (1-5 words)." }),
                description: Type.String({ description: "What this option means or leads to." }),
              },
              { additionalProperties: false },
            ),
            { minItems: 2, maxItems: 4 },
          ),
          multiSelect: Type.Optional(Type.Boolean({ description: "Let the user pick several options." })),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 4, description: "Questions to ask the user (1-4 questions)" },
    ),
    answers: Type.Optional(Type.Record(Type.String(), Type.String())),
    annotations: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);

interface Question {
  question: string;
  header: string;
  options: Array<{ label: string; description: string }>;
  multiSelect?: boolean;
}

interface Answer {
  text: string;
  /** Whether any of it is in the user's own words. */
  own: boolean;
}

const OWN_ANSWER = "Type something else";
const NEXT = "Next";

/** Ask one question. Undefined when the user backs out. */
async function ask(ctx: ExtensionContext, question: Question, signal: AbortSignal | undefined): Promise<Answer | undefined> {
  const title = `[${question.header}] ${question.question}`;
  const lines = question.options.map((option) => (option.description ? `${option.label} — ${option.description}` : option.label));
  const ownWords = async () => (await ctx.ui.input(question.question, undefined, { signal }))?.trim();

  if (!question.multiSelect) {
    for (;;) {
      const choice = await ctx.ui.select(title, [...lines, OWN_ANSWER], { signal });
      if (choice === undefined) return undefined;
      const index = lines.indexOf(choice);
      if (index >= 0) return { text: question.options[index]!.label, own: false };
      const text = await ownWords();
      if (text) return { text, own: true };
    }
  }

  const picked = new Set<number>();
  let own: string | undefined;
  for (;;) {
    const boxes = lines.map((line, index) => `[${picked.has(index) ? "x" : " "}] ${line}`);
    const ownBox = own ? `[x] ${own}` : `[ ] ${OWN_ANSWER}`;
    const choice = await ctx.ui.select(`${title}\nPick any that apply, then ${NEXT}.`, [...boxes, ownBox, NEXT], { signal });
    if (choice === undefined) return undefined;
    if (choice === NEXT) {
      const chosen = question.options.filter((_, index) => picked.has(index)).map((option) => option.label);
      if (own) chosen.push(own);
      if (chosen.length) return { text: chosen.join(", "), own: own !== undefined };
      continue;
    }
    const index = boxes.indexOf(choice);
    if (index >= 0) {
      if (!picked.delete(index)) picked.add(index);
    } else own = own ? undefined : (await ownWords()) || undefined;
  }
}

export const claudeAskUserQuestionTool = defineTool({
  name: "AskUserQuestion",
  label: "AskUserQuestion",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.AskUserQuestion,
  parameters: questionParameters,
  defaultActive: false,
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    requireUser(ctx, "AskUserQuestion");
    const questions = params.questions as Question[];
    const answers: Answer[] = [];
    for (const question of questions) {
      const answer = await ask(ctx, question, signal);
      if (!answer) return rejection(ctx);
      answers.push(answer);
    }
    if (questions.length > 1) {
      const review = questions.map((question, index) => `${question.header}: ${answers[index]!.text}`).join("\n");
      const submit = "Submit answers";
      if ((await ctx.ui.select(`Your answers:\n\n${review}`, [submit, "Cancel"], { signal })) !== submit) return rejection(ctx);
    }
    const given = questions.map((question, index) => `"${question.question}"="${answers[index]!.text}"`).join(", ");
    return textResult(
      answers.some((answer) => answer.own)
        ? `The user answered: ${given}. Read the answers carefully — they may request clarification, changes, or that you not proceed — and follow what they actually say.`
        : `Your questions have been answered: ${given}. You can now continue with these answers in mind.`,
    );
  },
});
