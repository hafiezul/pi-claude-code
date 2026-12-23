import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAutoCompact } from "./auto-compact.ts";
import { registerCachedCompaction } from "./cached-compaction.ts";
import { registerClaudeCodeCommands } from "./claude-commands.ts";
import { isClaudeModel, registerClaudeCodeMode } from "./claude-mode.ts";
import { registerEffort } from "./claude-effort.ts";
import { registerGoal } from "./claude-goal.ts";
import { registerDebugLog } from "./debug-log.ts";
import { registerClaudeSessionCommands } from "./claude-session-options.ts";
import { isKnownClaudeCodeToolName } from "./claude-tools/names.ts";
import { registerScheduleRestore } from "./claude-tools/schedule.ts";
import { registerPeers } from "./claude-tools/peers.ts";
import { registerWorkflowsCommand } from "./claude-tools/workflow.ts";
import { claudeCodeEnv } from "./env.ts";
import { createClaudeCodeProvider } from "./provider.ts";
import { formatSelfCheck, runSelfCheck } from "./self-check.ts";

/**
 * The extension only serves its own `claude-code` provider (the user's Claude Code
 * subscription). It registers no request, header, system-prompt or cache-warming hooks,
 * so other providers stay on normal Pi. (Its one `context` hook only rewrites its own
 * commands: as Claude Code sends them on this provider, and a queued /code-review as not
 * run if that turn lands on another one; see claude-commands.ts.)
 */
export default function claudeCodeExtension(pi: ExtensionAPI): void {
  const provider = createClaudeCodeProvider();
  pi.registerProvider(provider);
  registerAutoCompact(pi, provider);
  registerDebugLog(pi);
  registerCachedCompaction(pi);
  registerClaudeCodeMode(pi);

  const modeOn = (ctx: { model?: Parameters<typeof isClaudeModel>[0] }) =>
    isClaudeModel(ctx.model) && pi.getActiveTools().some(isKnownClaudeCodeToolName);
  // Claude Code's prompts call its tools by name, so they run only in Claude Code mode.
  registerClaudeCodeCommands(pi, modeOn);
  registerClaudeSessionCommands(pi, modeOn);
  registerWorkflowsCommand(pi);
  registerPeers(pi, modeOn);
  registerScheduleRestore(pi, modeOn);
  registerEffort(pi, modeOn);
  // After Claude Code mode, whose wait for background work comes before a goal's check.
  registerGoal(pi, modeOn);

  pi.registerCommand("claude-code-status", {
    description: "Check that Claude Code and this extension are set up and working",
    handler: async (_args, ctx) => {
      try {
        const checks = await runSelfCheck({
          env: claudeCodeEnv(),
          cwd: ctx.cwd,
          model: ctx.model,
          activeTools: pi.getActiveTools(),
          signal: ctx.signal,
        });
        const { text, level } = formatSelfCheck(checks);
        ctx.ui.notify(text, level);
      } catch (error) {
        if (ctx.signal?.aborted) {
          ctx.ui.notify("pi-claude-code self-check: cancelled", "info");
          return;
        }
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-claude-code self-check: couldn't finish: ${detail}`, "error");
      }
    },
  });
}

export { createClaudeCodeProvider } from "./provider.ts";
export { streamClaudeCode } from "./stream.ts";
