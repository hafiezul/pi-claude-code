import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { claudeAgentTool, claudeListAgentsTool, claudeSendMessageTool } from "./agents.ts";
import { claudeBashTool, claudeEditTool, claudeReadTool, claudeWriteTool } from "./core.ts";
import { claudeDesignSyncTool, claudePushNotificationTool, claudeReportFindingsTool } from "./misc.ts";
import { claudeMonitorTool } from "./monitor.ts";
import {
  CLAUDE_CODE_NAMESPACE,
  CLAUDE_CODE_TOOL_REGISTRY,
  isKnownClaudeCodeToolName,
  rememberClaudeCodeDescription,
  type ClaudeCodeToolName,
} from "./names.ts";
import { claudeNotebookEditTool } from "./notebook.ts";
import { claudeAskUserQuestionTool, claudeEnterPlanModeTool, claudeExitPlanModeTool } from "./plan.ts";
import { claudeCronCreateTool, claudeCronDeleteTool, claudeCronListTool, claudeScheduleWakeupTool } from "./schedule.ts";
import { claudeGlobTool, claudeGrepTool } from "./search.ts";
import { claudeSkillTool } from "./skill.ts";
import { bindToolRuntime } from "./state.ts";
import {
  claudeTaskCreateTool,
  claudeTaskGetTool,
  claudeTaskListTool,
  claudeTaskStopTool,
  claudeTaskUpdateTool,
} from "./tasks.ts";
import { claudeWebFetchTool, claudeWebSearchTool } from "./web.ts";
import { claudeWorkflowTool } from "./workflow.ts";
import { claudeEnterWorktreeTool, claudeExitWorktreeTool } from "./worktree.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const CLAUDE_CODE_TOOLS: readonly ToolDefinition<any, any, any>[] = [
  claudeReadTool,
  claudeEditTool,
  claudeWriteTool,
  claudeBashTool,
  claudeGlobTool,
  claudeGrepTool,
  claudeNotebookEditTool,
  claudeWebFetchTool,
  claudeWebSearchTool,
  claudeSkillTool,
  claudeTaskCreateTool,
  claudeTaskGetTool,
  claudeTaskListTool,
  claudeTaskUpdateTool,
  claudeTaskStopTool,
  claudeMonitorTool,
  claudeCronCreateTool,
  claudeCronDeleteTool,
  claudeCronListTool,
  claudeScheduleWakeupTool,
  claudeEnterWorktreeTool,
  claudeExitWorktreeTool,
  claudeAgentTool,
  claudeSendMessageTool,
  claudeListAgentsTool,
  claudeWorkflowTool,
  claudePushNotificationTool,
  claudeReportFindingsTool,
  claudeDesignSyncTool,
  claudeEnterPlanModeTool,
  claudeExitPlanModeTool,
  claudeAskUserQuestionTool,
];

const TOOL_BY_NAME = new Map<ClaudeCodeToolName, ToolDefinition<any, any, any>>(
  CLAUDE_CODE_TOOLS.map((tool) => [tool.name as ClaudeCodeToolName, tool]),
);

export interface CapturedToolOverride {
  description: string;
  input_schema: Record<string, unknown>;
}

export type DeferredExposureMode = "hidden" | "deferred" | "direct";

function sanitizeCapturedSchema(inputSchema: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(inputSchema);
  delete copy.$schema;
  return copy;
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

/**
 * Manages registration of all Claude Code tools for one ExtensionAPI instance,
 * keeping captured Claude Code definitions and deferred tool exposure in sync.
 */
export class ClaudeCodeToolRegistrar {
  private deferredMode: DeferredExposureMode = "hidden";
  private directOverrides = new Set<string>();
  private interactive = false;
  private workflows = false;
  private captured = new Map<ClaudeCodeToolName, CapturedToolOverride>();

  constructor(private readonly pi: ExtensionAPI) {
    bindToolRuntime(pi);
  }

  private register(tool: ToolDefinition<any, any, any>): void {
    const name = tool.name as ClaudeCodeToolName;
    const spec = CLAUDE_CODE_TOOL_REGISTRY[name];
    const captured = this.captured.get(name);
    const forcedDirect = this.directOverrides.has(name);
    const hidden = spec.unavailable || (spec.interactive && !this.interactive) || (name === "Workflow" && !this.workflows);
    const deferred = spec.deferred && !forcedDirect && this.deferredMode !== "direct" ? this.deferredMode : undefined;
    this.pi.registerTool({
      ...tool,
      ...(captured
        ? { description: captured.description, parameters: Type.Unsafe(sanitizeCapturedSchema(captured.input_schema)) }
        : {}),
      exposure: hidden ? "hidden" : deferred,
      ...(spec.deferred && !forcedDirect ? { namespace: CLAUDE_CODE_NAMESPACE } : {}),
    });
  }

  registerAll(): void {
    for (const tool of CLAUDE_CODE_TOOLS) this.register(tool);
  }

  private registerWith(property: "deferred" | "interactive"): void {
    for (const tool of CLAUDE_CODE_TOOLS) {
      if (CLAUDE_CODE_TOOL_REGISTRY[tool.name as ClaudeCodeToolName][property]) this.register(tool);
    }
  }

  setDeferredMode(mode: DeferredExposureMode, directOverrides: readonly string[] = []): void {
    const nextOverrides = new Set(directOverrides);
    if (this.deferredMode === mode && sameStringSet(this.directOverrides, nextOverrides)) return;
    this.deferredMode = mode;
    this.directOverrides = nextOverrides;
    this.registerWith("deferred");
  }

  /** Offer the tools that ask the user something, or hide them where nobody can answer. */
  setInteractive(interactive: boolean): void {
    if (this.interactive === interactive) return;
    this.interactive = interactive;
    this.registerWith("interactive");
  }

  get offersWorkflows(): boolean {
    return this.workflows;
  }

  /** Offer Workflow when Claude Code itself does: that depends on the plan and on its settings. */
  setWorkflows(workflows: boolean): boolean {
    if (this.workflows === workflows) return false;
    this.workflows = workflows;
    this.register(claudeWorkflowTool);
    return true;
  }

  applyCapturedDefinitions(tools: Partial<Record<ClaudeCodeToolName, CapturedToolOverride>>): void {
    for (const [name, def] of Object.entries(tools)) {
      if (!def || !isKnownClaudeCodeToolName(name)) continue;
      const tool = TOOL_BY_NAME.get(name);
      if (!tool) continue;
      rememberClaudeCodeDescription(name, def.description);
      const prev = this.captured.get(name);
      if (prev && prev.description === def.description && JSON.stringify(prev.input_schema) === JSON.stringify(def.input_schema)) {
        continue;
      }
      this.captured.set(name, def);
      this.register(tool);
    }
  }
}

/** Register Claude Code's tools and bind the runtime. */
export function registerClaudeCodeTools(pi: ExtensionAPI): ClaudeCodeToolRegistrar {
  const registrar = new ClaudeCodeToolRegistrar(pi);
  registrar.registerAll();
  return registrar;
}
