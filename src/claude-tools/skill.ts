import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defineTool, parseFrontmatter, stripFrontmatter, type ExtensionContext, type Skill } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatCodeReview, forkedSkillResult, runReviewSubagent } from "../claude-code-review.ts";
import {
  commandCaptureInput,
  expandClaudeCodeCommand,
  isUserOnlySkill,
  launchClaudeCodeSkill,
  resolveClaudeCodeSkillName,
  skillArguments,
  userOnlySkillError,
} from "../claude-commands.ts";
import { claudeConfigDir } from "../claude-md.ts";
import { queuedCommandCall } from "../command-reply.ts";
import { applyReviewChoices } from "../review-arguments.ts";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import { workflowPrompt } from "./workflow.ts";
import { isProjectTrusted } from "./subagent-env.ts";
import { activePrimaryCwd, emitSteerMessage, getSessionState, SKILL_INSTRUCTIONS_MESSAGE } from "./state.ts";

const skillParameters = Type.Object(
  {
    skill: Type.String({ description: 'The skill name. E.g., "commit", "review-pr", or "pdf"' }),
    args: Type.Optional(Type.String({ description: "Optional arguments for the skill" })),
  },
  { additionalProperties: false },
);

/** Substitute Claude Code skill argument placeholders ($ARGUMENTS, $ARGUMENTS[i], $i). */
export function expandSkillBody(rawMarkdown: string, args: string | undefined): string {
  const body = stripFrontmatter(rawMarkdown).replace(/^\r?\n/u, "");
  const argText = args ?? "";
  const hasPlaceholder = /\$ARGUMENTS(?:\[\d+\])?|\$\d+/u.test(body);
  if (!hasPlaceholder) {
    return argText ? `${body.trimEnd()}\n\n\nARGUMENTS: ${argText}` : body;
  }
  const tokens = argText ? argText.trim().split(/\s+/u) : [];
  return body
    .replace(/\$ARGUMENTS\[(\d+)\]/gu, (_m, idx) => tokens[Number(idx)] ?? "")
    .replace(/\$ARGUMENTS\b/gu, () => argText)
    .replace(/\$(\d+)\b/gu, (_m, idx) => tokens[Number(idx)] ?? "");
}

async function resolveSkillFile(
  name: string,
  cwd: string,
  loadedSkills: readonly Skill[],
): Promise<{ name: string; filePath: string; baseDir: string } | undefined> {
  const clean = name.trim().replace(/^\//u, "");
  // 1. Exact match in Pi's loaded skills.
  const exact = loadedSkills.find((s) => s.name === clean);
  if (exact) return { name: exact.name, filePath: exact.filePath, baseDir: exact.baseDir };

  // 2. Scoped suffix match (e.g. "plugin:demo" or "apps/web:deploy" -> match basename).
  const colon = clean.lastIndexOf(":");
  if (colon >= 0) {
    const scope = clean.slice(0, colon);
    const shortName = clean.slice(colon + 1);
    const scoped = loadedSkills.find(
      (s) => s.name === shortName && (s.baseDir.includes(scope) || s.filePath.includes(scope)),
    );
    if (scoped) return { name: clean, filePath: scoped.filePath, baseDir: scoped.baseDir };
  }

  // 3. Fallback: .claude/skills/<name>/SKILL.md in cwd or ~/.claude/skills/<name>/SKILL.md
  const candidates = [
    join(cwd, ".claude", "skills", clean, "SKILL.md"),
    join(claudeConfigDir(), "skills", clean, "SKILL.md"),
  ];
  for (const candidate of candidates) {
    if (await stat(candidate).catch(() => undefined)) {
      return { name: clean, filePath: candidate, baseDir: dirname(candidate) };
    }
  }
  return undefined;
}

interface LocalSkill {
  name: string;
  baseDir: string;
  instructions: string;
}

/** A skill of the user's or project's own, or undefined when `name` isn't one. */
async function loadLocalSkill(ctx: Partial<ExtensionContext>, name: string, args: string | undefined): Promise<LocalSkill | undefined> {
  const resolved = await resolveSkillFile(name, activePrimaryCwd(ctx), getSessionState(ctx).skills);
  if (!resolved) return undefined;
  const raw = await readFile(resolved.filePath, "utf8");
  if (parseFrontmatter<{ "disable-model-invocation"?: unknown }>(raw).frontmatter["disable-model-invocation"] === true) {
    throw new Error(`<tool_use_error>${userOnlySkillError(resolved.name)}</tool_use_error>`);
  }
  return {
    name: resolved.name,
    baseDir: resolved.baseDir,
    instructions: `Base directory for this skill: ${resolved.baseDir}\n\n${expandSkillBody(raw, args)}`,
  };
}

/** For a scheduled `/name args`: a local skill's instructions, or undefined when there is none Claude may start. */
export async function localSkillInstructions(ctx: Partial<ExtensionContext>, name: string, args: string | undefined): Promise<string | undefined> {
  return (await loadLocalSkill(ctx, name, args).catch(() => undefined))?.instructions;
}

/** Commands of this extension and of Pi that only the user can run, by what Claude Code calls them. */
const UI_COMMANDS: Record<string, string> = {
  goal: "UI command",
  fast: "UI command",
  model: "UI command",
  effort: "UI command",
  "output-style": "built-in CLI command",
};

export const claudeSkillTool = defineTool({
  name: "Skill",
  label: "Skill",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Skill,
  parameters: skillParameters,
  defaultActive: false,
  async execute(toolCallId, params, signal, _onUpdate, ctx) {
    // A typed /code-review, which the provider called this for (see command-reply.ts).
    // Claude chooses the arguments of its own calls, so only those are limited.
    const typed = params.skill === "code-review" ? queuedCommandCall(toolCallId) : undefined;
    const local = typed ? undefined : await loadLocalSkill(ctx, params.skill, params.args);
    if (local) {
      // Deliver as a user-role follow-up message, matching Claude Code's skill invocation
      // (and keeping instructions out of untrusted tool output).
      emitSteerMessage(SKILL_INSTRUCTIONS_MESSAGE, local.instructions, ctx);
      return {
        content: [{ type: "text", text: `Launching skill: ${local.name}` }],
        details: { skill: local.name, baseDir: local.baseDir },
      };
    }

    // Claude Code's built-in commands and skills (code-review, simplify, loop, claude-api, ...) come from the local Claude Code.
    const skill = params.skill.trim().replace(/^\//u, "");
    const uiCommand = Object.hasOwn(UI_COMMANDS, skill) ? UI_COMMANDS[skill] : undefined;
    if (uiCommand) {
      throw new Error(`<tool_use_error>${skill} is a ${uiCommand}, not a skill. Ask the user to run /${skill} themselves — it cannot be invoked via the Skill tool.</tool_use_error>`);
    }
    if (getSessionState(ctx).workflowsOn) {
      const started = await workflowPrompt(skill, params.args?.trim() || undefined, activePrimaryCwd(ctx));
      if (started) {
        emitSteerMessage(SKILL_INSTRUCTIONS_MESSAGE, started, ctx);
        return { content: [{ type: "text", text: `Launching skill: ${skill}` }], details: { skill, baseDir: "workflow" } };
      }
    }
    const name = resolveClaudeCodeSkillName(skill);
    if (!name) throw new Error(`<tool_use_error>Unknown skill: ${params.skill}</tool_use_error>`);
    if (isUserOnlySkill(name)) throw new Error(`<tool_use_error>${userOnlySkillError(skill)}</tool_use_error>`);
    const { args, error } = typed ? { args: typed.args.trim() || undefined, error: undefined } : skillArguments(name, params.args);
    if (error) throw new Error(`<tool_use_error>${error}</tool_use_error>`);
    const cwd = activePrimaryCwd(ctx);
    const input = commandCaptureInput({ model: ctx.model, cwd, signal, thinkingLevel: ctx.thinkingLevel });
    const details = { skill: name, baseDir: "Claude Code" };
    try {
      if (name === "code-review") {
        // Claude Code forks code-review into a subagent and hands Claude its final text. Without a
        // level it reuses the one the user typed last (a typed review has it already).
        const reviewArgs = typed ? args : applyReviewChoices(args ?? "", { remember: false }).args || undefined;
        const expanded = await expandClaudeCodeCommand({ ...input, name, args: reviewArgs });
        const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
        const report = await runReviewSubagent({ prompt: expanded.prompt, cwd, model, effort: expanded.effort ?? ctx.thinkingLevel, projectTrusted: isProjectTrusted(ctx), signal });
        // Typed, its findings are the command's result, as Claude Code formats them for the user.
        if (typed) typed.finish(await formatCodeReview({ ...input, args: reviewArgs, report }));
        return { content: [{ type: "text", text: forkedSkillResult(skill, report) }], details };
      }
      const launch = await launchClaudeCodeSkill({ ...input, skill, name, args });
      if (launch.isError) throw new Error(launch.result);
      if (launch.instructions) emitSteerMessage(SKILL_INSTRUCTIONS_MESSAGE, launch.instructions, ctx);
      return { content: [{ type: "text", text: launch.result }], details };
    } catch (failure) {
      if (signal?.aborted) throw failure;
      const detail = failure instanceof Error ? failure.message : String(failure);
      if (detail.startsWith("<tool_use_error>")) throw failure;
      throw new Error(`<tool_use_error>${detail.length > 600 ? `${detail.slice(0, 600)}…` : detail}</tool_use_error>`);
    }
  },
});
