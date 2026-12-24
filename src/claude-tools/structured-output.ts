import { readFileSync, writeFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { emitBackgroundMessage, getSubagentConfig } from "./state.ts";

/**
 * A workflow's `agent(prompt, { schema })` gets an object of that shape: its subagent has one
 * more tool, StructuredOutput, whose input is the schema and whose accepted call is the
 * answer. In-process subagents pass the tool directly via `customTools` with an in-memory
 * callback; subprocess fallback subagents exchange schema and answer through files.
 */

export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
/** File holding the schema; the answer goes next to it (subprocess fallback). */
export const STRUCTURED_OUTPUT_ENV = "PI_CLAUDE_CODE_STRUCTURED_OUTPUT";
/** Failed calls after which the subagent is given up (Claude Code's own variable and default). */
export function structuredOutputRetries(env: Record<string, string | undefined> = process.env): number {
  const text = env.MAX_STRUCTURED_OUTPUT_RETRIES?.trim() ?? "";
  return /^[1-9]\d*$/u.test(text) ? Number(text) : 5;
}

export const structuredAnswerFile = (schemaFile: string): string => `${schemaFile}.answer`;

/** What is wrong with an answer, or undefined when it fits the schema. */
export function schemaMismatch(schema: unknown, value: unknown): string | undefined {
  const [error] = Value.Errors(schema as TSchema, value);
  if (!error) return undefined;
  const { instancePath, message } = error as { instancePath?: string; message: string };
  const where = instancePath ? instancePath.replace(/^\//u, "") : "root";
  return `Output does not match required schema: ${where}: ${message.replace(/^must have required properties (.+)$/u, "must have required property '$1'")}`;
}

/** Create a per-session StructuredOutput tool definition backed by an in-memory callback. */
export function createStructuredOutputTool(
  schema: Record<string, unknown>,
  onAnswer: (value: unknown) => void,
): ToolDefinition<any, any> {
  return {
    name: STRUCTURED_OUTPUT_TOOL,
    label: STRUCTURED_OUTPUT_TOOL,
    description:
      "Returns your final answer in the shape its input schema defines. Call it exactly once, when your work is done; nothing you write as text reaches whoever asked.",
    parameters: Type.Unsafe<Record<string, unknown>>(schema),
    // Scripts can't call it: the call itself is the answer.
    exposure: "model-only",
    prepareArguments: (args) => {
      const problem = schemaMismatch(schema, args);
      if (problem) throw new Error(problem);
      return args as Record<string, unknown>;
    },
    async execute(_toolCallId, params) {
      onAnswer(params);
      return { content: [{ type: "text", text: "Structured output provided successfully" }], details: undefined, terminate: true };
    },
  };
}

const STRUCTURED_OUTPUT_NUDGE =
  "[structured-output-enforce] You MUST call the StructuredOutput tool to complete this request. Call this tool now.";

let answered = false;
let reminded = false;

/** In a subagent that owes an object: remind it once if it is about to end without one. */
export function remindOfStructuredOutput(ctx?: Partial<ExtensionContext>): boolean {
  const perSession = ctx ? getSubagentConfig(ctx)?.structuredOutput : undefined;
  if (perSession) {
    if (perSession.answered || perSession.reminded) return false;
    perSession.reminded = true;
    emitBackgroundMessage("claude-code-structured-output", STRUCTURED_OUTPUT_NUDGE, { ctx });
    return true;
  }
  if (!process.env[STRUCTURED_OUTPUT_ENV] || answered || reminded) return false;
  reminded = true;
  emitBackgroundMessage("claude-code-structured-output", STRUCTURED_OUTPUT_NUDGE, { ctx });
  return true;
}

export function registerStructuredOutput(pi: ExtensionAPI): void {
  const schemaFile = process.env[STRUCTURED_OUTPUT_ENV];
  if (!schemaFile) return;
  let schema: Record<string, unknown>;
  try {
    schema = JSON.parse(readFileSync(schemaFile, "utf8")) as Record<string, unknown>;
  } catch {
    // The parent finds no answer and says so.
    return;
  }
  pi.registerTool(
    createStructuredOutputTool(schema, (params) => {
      writeFileSync(structuredAnswerFile(schemaFile), JSON.stringify(params), { encoding: "utf8", mode: 0o600 });
      answered = true;
    }),
  );
}
