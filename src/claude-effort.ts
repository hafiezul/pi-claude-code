import { writeSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { commandCaptureInput, launchClaudeCodeSkill } from "./claude-commands.ts";
import { activePrimaryCwd, emitWithNextPrompt, getSessionState } from "./claude-tools/state.ts";
import { isAttended, isSubagent } from "./claude-tools/subagent-env.ts";
import { PROVIDER_ID } from "./model-catalog.ts";
import { workflowSettings } from "./workflow-settings.ts";

/**
 * Claude Code's /effort, and ultracode with it: Claude then plans a workflow for every
 * substantive task (https://code.claude.com/docs/en/workflows#let-claude-decide-with-ultracode).
 * The word `ultracode` in a prompt asks for one workflow, for that prompt.
 */

const REFERENCE_HEAD = "<command-message>workflow-authoring</command-message>\n<command-name>workflow-authoring</command-name>\n<skill-format>true</skill-format>";

const LEVELS = {
  low: "Quick, straightforward implementation with minimal overhead",
  medium: "Balanced approach with standard implementation and testing",
  high: "Comprehensive implementation with extensive testing and documentation",
  xhigh: "Deeper reasoning than high, just below maximum (on supported models)",
  max: "Maximum capability with deepest reasoning. May use excessive tokens resulting in long response times or overthinking. Use sparingly for the hardest tasks.",
} as const;
type Level = keyof typeof LEVELS;

const ULTRACODE_ON =
  "Ultracode is on: optimize for the most exhaustive, correct answer — not the fastest or cheapest. Use the Workflow tool on every substantive task; token cost is not a constraint. " +
  "See the **Ultracode** section and quality patterns in the workflow authoring reference. Solo only on conversational/trivial turns.";
const LOCAL_COMMAND =
  "<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user. It's recorded here as context for later messages.</local-command-caveat>";
const ULTRACODE_OFF = "Ultracode is off — the Workflow tool's standard opt-in rule applies again.";

function answer(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" = "info"): void {
  if (ctx.mode === "print") writeSync(1, `${text}\n`);
  else ctx.ui.notify(text, level);
}

/** Whether a prompt asks for a workflow by the keyword. */
export function hasUltracodeKeyword(prompt: string): boolean {
  return /(?:^|[^\w/.-])ultracode(?![\w/-])/iu.test(prompt) && !prompt.trimStart().startsWith("/");
}

export function registerEffort(pi: ExtensionAPI, modeOn: (ctx: ExtensionContext) => boolean): void {
  pi.registerCommand("effort", {
    description: "Set how much Claude thinks: low, medium, high, xhigh, max, or ultracode [on|off]",
    getArgumentCompletions: (prefix) => {
      const items = [...Object.keys(LEVELS), "ultracode", "ultracode off"].filter((word) => word.startsWith(prefix.trim().toLowerCase()));
      return items.length ? items.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      if (!modeOn(ctx)) {
        ctx.ui.notify(`/effort needs Claude Code mode: select a ${PROVIDER_ID} model.`, "warning");
        return;
      }
      const state = getSessionState(ctx);
      await state.workflowsKnown;
      const [word = "", more = ""] = args.trim().toLowerCase().split(/\s+/u);
      const options = `low, medium, high, xhigh, max${state.workflowsOn ? ", ultracode [on|off]" : ""}`;
      if (!word) return answer(ctx, `Effort level: ${pi.getThinkingLevel()}${state.ultracode ? " · ultracode on" : ""}\nUsage: /effort <low|medium|high|xhigh|max|ultracode [on|off]>`);
      if (word === "ultracode" && ["", "on", "off"].includes(more)) {
        if (!state.workflowsOn) return answer(ctx, `Ultracode needs dynamic workflows turned on (enableWorkflows in Claude Code's settings). Options: ${options}`, "warning");
        state.ultracode = more !== "off";
        const text = `Ultracode ${state.ultracode ? "on (this session only): dynamic workflows on every task" : "off"}. Effort stays ${pi.getThinkingLevel()}.`;
        const typed = `<command-name>/effort</command-name>\n            <command-message>effort</command-message>\n            <command-args>${args.trim()}</command-args>`;
        emitWithNextPrompt("claude-code-command", `${LOCAL_COMMAND}\n\n${typed}\n\n<local-command-stdout>${text}</local-command-stdout>`);
        return answer(ctx, text);
      }
      if (!Object.hasOwn(LEVELS, word)) return answer(ctx, `Unknown option: ${word}. Options: ${options}`, "warning");
      pi.setThinkingLevel(word as Level);
      const now = pi.getThinkingLevel();
      answer(ctx, now === word ? `Set effort level to ${word} (this session only): ${LEVELS[word as Level]}` : `This model has no ${word} effort; it runs at ${now}.`, now === word ? "info" : "warning");
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const state = getSessionState(ctx);
    if (!modeOn(ctx) || isSubagent() || !state.workflowsOn) return undefined;
    const settings = workflowSettings(activePrimaryCwd(ctx));
    state.ultracode ??= settings.ultracode === true;
    const changed = state.ultracode !== (state.ultracodeTold ?? false);
    const keyword =
      !state.ultracode && settings.workflowKeywordTriggerEnabled !== false && isAttended(ctx.mode) && "prompt" in event && hasUltracodeKeyword(event.prompt);
    const parts: string[] = [];
    if ((keyword || (changed && state.ultracode)) && !state.workflowReferenceSent) {
      // The reference for writing workflows, which Claude would otherwise have to load first.
      const input = commandCaptureInput({ model: ctx.model, cwd: activePrimaryCwd(ctx), thinkingLevel: ctx.thinkingLevel });
      const loaded = await launchClaudeCodeSkill({ ...input, skill: "workflow-authoring", name: "workflow-authoring" }).catch(() => undefined);
      if (loaded && !loaded.isError) {
        state.workflowReferenceSent = true;
        parts.push(`${REFERENCE_HEAD}\n\n${loaded.instructions}`);
      }
    }
    if (keyword && ctx.hasUI) ctx.ui.notify("Dynamic workflow requested for this turn", "info");
    if (changed) {
      state.ultracodeTold = state.ultracode;
      parts.push(`<system-reminder>\n${state.ultracode ? ULTRACODE_ON : ULTRACODE_OFF}\n</system-reminder>`);
    }
    return parts.length ? { message: { customType: "claude-code-ultracode", content: parts.join("\n\n"), display: false } } : undefined;
  });
}
