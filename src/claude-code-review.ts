import { parseCapturedCommand, commandSettings } from "./claude-commands.ts";
import { replayClaudeCodeRequest, type CaptureInput } from "./claude-prompt.ts";
import { NO_SUBAGENT_OUTPUT, runPiSubagent, type SubagentResult, type SubagentRunInput } from "./claude-tools/agents.ts";

/**
 * Claude Code's /code-review, run as Claude Code runs it.
 *
 * Claude Code gives the expanded review prompt to a subagent with a fresh context
 * and shows the user what the subagent ends with, after its own code reads it: a
 * findings array becomes a numbered list ("2 findings (1 nit): ..."), `[]` becomes
 * "Code review found no issues.", and other text (a --fix summary) stays as it is.
 * Through the Skill tool, Claude gets the subagent's text as it is instead.
 *
 * Here a Pi subagent runs the prompt, and the local Claude Code formats its answer:
 * the extension replays the command against the local recorder, answers the review
 * request with the subagent's text, and keeps what Claude Code prints. The format
 * stays Claude Code's own, whatever its version.
 */

export interface ReviewSubagentInput {
  prompt: string;
  cwd: string;
  /** `provider/id` of the model the subagent runs on. */
  model?: string;
  effort?: string;
  /** Tools forced direct inside the review subagent (defaults to `["ReportFindings"]`). */
  directTools?: string[];
  projectTrusted?: boolean;
  signal?: AbortSignal;
}

export type ReviewSubagentRunner = (input: ReviewSubagentInput & SubagentRunInput) => Promise<SubagentResult>;

let runner: ReviewSubagentRunner = runPiSubagent;

/** Tests replace the Pi subagent; no argument restores it. */
export function setReviewSubagentRunner(next?: ReviewSubagentRunner): void {
  runner = next ?? runPiSubagent;
}

/** What runs a review's subagent: a Pi subagent, or a test's stand-in. */
export function reviewSubagentRunner(): ReviewSubagentRunner {
  return runner;
}

/** Run the expanded review prompt in a Pi subagent with a fresh context, and return its final text. */
export async function runReviewSubagent(input: ReviewSubagentInput): Promise<string> {
  const result = await runner({ ...input, directTools: input.directTools ?? ["ReportFindings"] });
  if (input.signal?.aborted) throw input.signal.reason ?? new Error("Aborted");
  if (result.exitCode !== 0) throw new Error(`/code-review's subagent failed: ${result.report.trim() || `exit code ${result.exitCode}`}`);
  if (!result.report.trim() || result.report === NO_SUBAGENT_OUTPUT) throw new Error("/code-review's subagent finished without an answer");
  return result.report;
}

/**
 * Claude Code's presentation of a review's final text, read from the local Claude
 * Code. Falls back to the text as it is when Claude Code can't format it.
 */
export async function formatCodeReview(input: CaptureInput & { args?: string; report: string }): Promise<string> {
  const { args, report, ...capture } = input;
  // Claude Code only reformats JSON findings arrays; prose (such as a `--fix` summary)
  // is always returned unchanged, so skip the redundant `claude -p` replay subprocess.
  if (!report.trimStart().startsWith("[")) return report;
  const typed = `/code-review${args?.trim() ? ` ${args.trim()}` : ""}`;
  try {
    return await replayClaudeCodeRequest({
      ...capture,
      what: "Claude Code's /code-review result",
      prompt: typed,
      answer: (payload) => {
        try {
          parseCapturedCommand(payload, typed);
          return { type: "text", text: report };
        } catch {
          return undefined;
        }
      },
      settings: commandSettings(),
      // Claude Code rebuilds the command first, as when it expanded it.
      timeoutMs: capture.timeoutMs ?? 180_000,
    });
  } catch (error) {
    if (capture.signal?.aborted) throw error;
    return report;
  }
}

/** What the Skill tool returns for a review, as Claude Code words a forked skill's result. */
export function forkedSkillResult(name: string, report: string): string {
  return `Skill "${name}" completed (forked execution).\n\nResult:\n${report}`;
}
