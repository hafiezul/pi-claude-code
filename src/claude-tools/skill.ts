import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defineTool, stripFrontmatter, type Skill } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatCodeReview, forkedSkillResult, runReviewSubagent } from "../claude-code-review.ts";
import { captureClaudeCodeCommand, commandCaptureInput, resolveClaudeCodeSkillName, skillArguments } from "../claude-commands.ts";
import { claudeConfigDir } from "../claude-md.ts";
import { queuedCommandCall } from "../command-reply.ts";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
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

export const claudeSkillTool = defineTool({
  name: "Skill",
  label: "Skill",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Skill,
  parameters: skillParameters,
  defaultActive: false,
  async execute(toolCallId, params, signal, _onUpdate, ctx) {
    const state = getSessionState(ctx);
    const cwd = activePrimaryCwd(ctx);
    // A typed /code-review, which the provider called this for (see command-reply.ts).
    // Claude chooses the arguments of its own calls, so only those are limited.
    const typed = params.skill === "code-review" ? queuedCommandCall(toolCallId) : undefined;
    const resolved = typed ? undefined : await resolveSkillFile(params.skill, cwd, state.skills);
    if (!resolved) {
      // Claude Code's built-in commands and skills (code-review, simplify, loop, claude-api, ...) come from the local Claude Code.
      const name = resolveClaudeCodeSkillName(params.skill);
      if (!name) {
        throw new Error(`<tool_use_error>Unknown skill: ${params.skill}</tool_use_error>`);
      }
      const { args, error } = typed ? { args: typed.args.trim() || undefined, error: undefined } : skillArguments(name, params.args);
      if (error) throw new Error(`<tool_use_error>${error}</tool_use_error>`);
      let body: string;
      let report: string | undefined;
      try {
        const input = commandCaptureInput({ model: ctx.model, cwd, signal });
        body = await captureClaudeCodeCommand({ ...input, name, args });
        // Claude Code forks code-review into a subagent and hands Claude its final text.
        if (name === "code-review") {
          const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
          report = await runReviewSubagent({ prompt: body, cwd, model, effort: ctx.thinkingLevel, signal });
          // Typed, its findings are the command's result, as Claude Code formats them for the user.
          if (typed) typed.finish(await formatCodeReview({ ...input, args, report }));
        }
      } catch (failure) {
        if (signal?.aborted) throw failure;
        const detail = failure instanceof Error ? failure.message : String(failure);
        throw new Error(`<tool_use_error>${detail.length > 600 ? `${detail.slice(0, 600)}…` : detail}</tool_use_error>`);
      }
      if (report !== undefined) {
        return { content: [{ type: "text", text: forkedSkillResult(name, report) }], details: { skill: name, baseDir: "Claude Code" } };
      }
      emitSteerMessage(SKILL_INSTRUCTIONS_MESSAGE, body);
      return {
        content: [{ type: "text", text: `Launching skill: ${name}` }],
        details: { skill: name, baseDir: "Claude Code" },
      };
    }
    const raw = await readFile(resolved.filePath, "utf8");
    const expanded = expandSkillBody(raw, params.args);
    const instructions = `Base directory for this skill: ${resolved.baseDir}\n\n${expanded}`;
    // Deliver as a user-role follow-up message, matching Claude Code's skill invocation
    // (and keeping instructions out of untrusted tool output).
    emitSteerMessage(SKILL_INSTRUCTIONS_MESSAGE, instructions);
    return {
      content: [{ type: "text", text: `Launching skill: ${resolved.name}` }],
      details: { skill: resolved.name, baseDir: resolved.baseDir },
    };
  },
});
