import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerClaudeCodeCommands } from "./claude-commands.ts";
import { isClaudeModel, registerClaudeCodeMode } from "./claude-mode.ts";
import { registerClaudeSessionCommands } from "./claude-session-options.ts";
import { isKnownClaudeCodeToolName } from "./claude-tools/names.ts";
import { claudeCodeEnv, createClaudeCodeProvider } from "./provider.ts";
import { formatSelfCheck, runSelfCheck } from "./self-check.ts";

export default function claudeCodeExtension(pi: ExtensionAPI): void {
  pi.registerProvider(createClaudeCodeProvider());
  registerClaudeCodeMode(pi);

  // GitHub Copilot bills per premium request (`X-Initiator: user`) rather than by cached
  // tokens, so idle cache warming can charge premium requests for no quota savings.
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (ctx.model?.provider === "github-copilot" && isClaudeModel(ctx.model)) {
      return { action: "stop" };
    }
    return undefined;
  });

  const modeOn = (ctx: { model?: Parameters<typeof isClaudeModel>[0] }) =>
    isClaudeModel(ctx.model) && pi.getActiveTools().some(isKnownClaudeCodeToolName);
  // Claude Code's prompts call its tools by name, so they run only in Claude Code mode.
  registerClaudeCodeCommands(pi, modeOn);
  registerClaudeSessionCommands(pi, modeOn);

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
