import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { registerAutoCompact } from "./auto-compact.ts";
import { registerCachedCompaction } from "./cached-compaction.ts";
import { isClaudeModel, registerClaudeCodeMode } from "./claude-mode.ts";
import { registerDebugLog } from "./debug-log.ts";
import { isKnownClaudeCodeToolName } from "./claude-tools/names.ts";
import { isSubagent } from "./claude-tools/subagent-env.ts";
import { claudeCodeEnv } from "./env.ts";
import { createClaudeCodeProvider, getSharedClaudeCodeProvider, lazyStreamClaudeCode } from "./provider.ts";
import { loadModule } from "./load-module.ts";

export interface ClaudeCodeExtensionOptions {
  /** Skip interactive slash commands, daemons, and global runtime binding for in-process subagents. */
  subagent?: boolean;
  /** Skip provider registration when the caller's shared ModelRuntime already registered it. */
  registerProvider?: boolean;
}

/**
 * Build a Claude Code extension factory. In-process subagents pass `{ subagent: true, registerProvider: false }`
 * to avoid registering interactive slash commands, daemons, or clobbering the parent's provider/global runtime.
 */
export function createClaudeCodeExtension(options: ClaudeCodeExtensionOptions = {}): ExtensionFactory {
  return (pi: ExtensionAPI) => registerClaudeCodeExtension(pi, options);
}

function registerClaudeCodeExtension(pi: ExtensionAPI, options: ClaudeCodeExtensionOptions): void {
  const subagent = options.subagent ?? isSubagent();
  if (options.registerProvider !== false) {
    const provider = subagent ? getSharedClaudeCodeProvider() : createClaudeCodeProvider();
    pi.registerProvider(provider);
    if (!subagent) registerAutoCompact(pi, provider);
  }
  registerDebugLog(pi);
  registerCachedCompaction(pi);
  registerClaudeCodeMode(pi, { subagent });

  const modeOn = (ctx: { model?: Parameters<typeof isClaudeModel>[0] }) =>
    isClaudeModel(ctx.model) && pi.getActiveTools().some(isKnownClaudeCodeToolName);

  // Skip interactive slash commands and cross-session daemons inside subagents.
  if (!subagent) {
    const commandHandlers = new Map<string, (args: string, ctx: Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]) => Promise<void> | void>();
    const capturingPi: ExtensionAPI = new Proxy(pi, {
      get(target, prop, receiver) {
        if (prop === "registerCommand") {
          return (name: string, def: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
            commandHandlers.set(name, def.handler);
            return target.registerCommand(name, def);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    let interactiveWired: Promise<void> | undefined;
    const ensureInteractiveFeatures = (initialCtx?: ExtensionContext) => {
      interactiveWired ??= Promise.all([
        loadModule(() => import("./claude-commands.ts")),
        loadModule(() => import("./claude-session-options.ts")),
        loadModule(() => import("./claude-tools/workflow.ts")),
        loadModule(() => import("./claude-tools/peers.ts")),
        loadModule(() => import("./claude-tools/schedule.ts")),
        loadModule(() => import("./claude-effort.ts")),
        loadModule(() => import("./claude-goal.ts")),
      ]).then(
        ([
          { registerClaudeCodeCommands },
          { registerClaudeSessionCommands },
          { registerWorkflowsCommand },
          { registerPeers },
          { registerScheduleRestore },
          { registerEffort },
          { registerGoal },
        ]) => {
          registerClaudeCodeCommands(capturingPi, modeOn);
          registerClaudeSessionCommands(capturingPi, modeOn);
          registerWorkflowsCommand(capturingPi);
          registerPeers(capturingPi, modeOn, initialCtx);
          registerScheduleRestore(capturingPi, modeOn, initialCtx);
          registerEffort(capturingPi, modeOn);
          // After Claude Code mode, whose wait for background work comes before a goal's check.
          registerGoal(capturingPi, modeOn, initialCtx);
        },
      );
      return interactiveWired;
    };

    // Register lightweight command shells synchronously so Pi's command menu sees all
    // slash commands immediately without eagerly parsing ~10K LOC of feature modules.
    const lazyCommands: Array<[string, string]> = [
      ["code-review", "Review your changes for bugs with Claude Code's /code-review"],
      ["simplify", "Clean up your changed code with Claude Code's /simplify"],
      ["security-review", "Review your branch's changes for security problems with Claude Code's /security-review"],
      ["init", "Write a CLAUDE.md for this project with Claude Code's /init"],
      ["loop", "Run a prompt or command on a recurring interval with Claude Code's /loop"],
      ["verify", "Verify your code change end-to-end with Claude Code's /verify"],
      ["batch", "Plan and run a large-scale change across parallel worktree agents with Claude Code's /batch"],
      ["debug", "Investigate and diagnose an issue with Claude Code's /debug"],
      ["doctor", "Check your Claude Code setup for problems with Claude Code's /doctor"],
      ["run-skill-generator", "Write a skill that launches this project's app with Claude Code's /run-skill-generator"],
      ["fast", "Toggle Claude Code fast mode (speed: fast) for this session"],
      ["advisor", "Removed: choose a stronger model with /model instead"],
      ["output-style", "List Claude Code output styles or switch to one (/output-style [style])"],
      ["workflows", "Watch, stop or save the dynamic workflows of this session"],
      ["effort", "Set how much Claude thinks: low, medium, high, xhigh, max, or ultracode [on|off]"],
      ["goal", "Keep working until a condition is met (/goal <condition>)"],
    ];
    for (const [name, description] of lazyCommands) {
      pi.registerCommand(name, {
        description,
        handler: async (args, ctx) => {
          await ensureInteractiveFeatures(ctx);
          const real = commandHandlers.get(name);
          if (real) await real(args, ctx);
        },
      });
    }

    const maybeWire = async (ctx: ExtensionContext) => {
      if (isClaudeModel(ctx.model)) await ensureInteractiveFeatures(ctx);
    };
    pi.on("session_start", (_event, ctx) => maybeWire(ctx));
    pi.on("model_select", (_event, ctx) => maybeWire(ctx));

    pi.registerCommand("claude-code-status", {
      description: "Check that Claude Code and this extension are set up and working",
      handler: async (_args, ctx) => {
        try {
          const { formatSelfCheck, runSelfCheck } = await loadModule(() => import("./self-check.ts"));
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
}

/**
 * The extension only serves its own `claude-code` provider (the user's Claude Code
 * subscription). It loads behind a thin startup shell and dynamically imports heavy
 * feature modules (transport, tools, commands, workflows, goals, peers, self-check)
 * only when invoked or when a `claude-code` model is active, keeping boot time and
 * idle RAM minimal for non-`claude-code` sessions and subagents.
 */
export default function claudeCodeExtension(pi: ExtensionAPI): void {
  registerClaudeCodeExtension(pi, {});
}

export { createClaudeCodeProvider, getSharedClaudeCodeProvider, lazyStreamClaudeCode as streamClaudeCode };
