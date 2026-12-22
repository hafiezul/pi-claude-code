import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/**
 * A typed /code-review's arguments, and the choices Claude Code carries over between
 * reviews (https://code.claude.com/docs/en/code-review-local#tune-effort-and-arguments):
 * without a level the review reuses the last one typed, even in an earlier session, and
 * the same goes for `--max-findings`.
 */

export const CODE_REVIEW_LEVELS = ["low", "medium", "high", "xhigh", "max"];

const FLAG = /^--[a-z][a-z-]*$/u;

export interface ReviewArguments {
  level?: string;
  /** A count, `all` or `default`. */
  maxFindings?: string;
  /** `ultra`: a review in Anthropic's cloud. */
  cloud: boolean;
}

/** Read the level and flags, which come before the target. */
export function parseReviewArguments(args: string): ReviewArguments {
  const words = args.trim().split(/\s+/u).filter(Boolean);
  const parsed: ReviewArguments = { cloud: false };
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (word.toLowerCase() === "ultra") parsed.cloud = true;
    else if (!parsed.level && CODE_REVIEW_LEVELS.includes(word)) parsed.level = word;
    else if (word === "--max-findings") parsed.maxFindings = words[++index];
    else if (!FLAG.test(word)) break;
  }
  return parsed;
}

interface ReviewChoices {
  level?: string;
  maxFindings?: string;
}

function choicesFile(): string {
  return join(getAgentDir(), "claude-code-review.json");
}

function readChoices(): ReviewChoices {
  try {
    const { level, maxFindings } = JSON.parse(readFileSync(choicesFile(), "utf8")) as Record<string, unknown>;
    return {
      ...(typeof level === "string" && CODE_REVIEW_LEVELS.includes(level) ? { level } : {}),
      ...(typeof maxFindings === "string" && /^(?:\d+|all)$/u.test(maxFindings) ? { maxFindings } : {}),
    };
  } catch {
    return {};
  }
}

function writeChoices(choices: ReviewChoices): void {
  try {
    mkdirSync(dirname(choicesFile()), { recursive: true });
    writeFileSync(choicesFile(), `${JSON.stringify(choices)}\n`, "utf8");
  } catch {
    // The review runs all the same.
  }
}

/**
 * The arguments a typed review runs with, and what to tell the user about them. A run
 * nobody watches (`remember: false`) reuses the choices but doesn't change them.
 */
export function applyReviewChoices(args: string, options: { remember: boolean }): { args: string; notices: string[] } {
  const typed = parseReviewArguments(args);
  const before = readChoices();
  if (options.remember && (typed.level || typed.maxFindings)) {
    const maxFindings = typed.maxFindings === "default" ? undefined : (typed.maxFindings ?? before.maxFindings);
    const level = typed.level ?? before.level;
    writeChoices({ ...(level ? { level } : {}), ...(maxFindings ? { maxFindings } : {}) });
  }
  const added: string[] = [];
  const notices: string[] = [];
  if (!typed.level && before.level) {
    added.push(before.level);
    notices.push(`Reusing ${before.level} effort, the level you typed last time. Type a level like \`/code-review high\` to change it.`);
  }
  if (!typed.maxFindings && before.maxFindings) {
    added.push("--max-findings", before.maxFindings);
    const count = before.maxFindings === "all" ? "every finding" : `up to ${before.maxFindings} finding${before.maxFindings === "1" ? "" : "s"}`;
    notices.push(`Reporting ${count}, the limit you set last time with \`--max-findings\`. Pass \`--max-findings default\` to go back to the usual limit.`);
  }
  return { args: [...added, args.trim()].filter(Boolean).join(" "), notices };
}
