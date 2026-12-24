import { createBashToolDefinition, defineTool, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  CLAUDE_CODE_LEAN_NAMESPACE,
  CLAUDE_CODE_NAMESPACE,
  CLAUDE_CODE_TOOL_DESCRIPTIONS,
  CLAUDE_CODE_TOOL_NAMES,
  CLAUDE_CODE_TOOL_REGISTRY,
  isDeferredTool,
  isKnownClaudeCodeToolName,
  rememberClaudeCodeDescription,
  type ClaudeCodeToolName,
} from "./names.ts";
import { readOutputSchema } from "./read-output.ts";
import { bindToolRuntime } from "./state.ts";
import { loadModule } from "../load-module.ts";

type ToolLoader = () => Promise<ToolDefinition<any, any, any>>;

const TOOL_LOADERS: Record<ClaudeCodeToolName, ToolLoader> = {
  Read: async () => (await loadModule(() => import("./core.ts"))).claudeReadTool,
  Edit: async () => (await loadModule(() => import("./core.ts"))).claudeEditTool,
  Write: async () => (await loadModule(() => import("./core.ts"))).claudeWriteTool,
  Bash: async () => (await loadModule(() => import("./core.ts"))).claudeBashTool,
  Glob: async () => (await loadModule(() => import("./search.ts"))).claudeGlobTool,
  Grep: async () => (await loadModule(() => import("./search.ts"))).claudeGrepTool,
  NotebookEdit: async () => (await loadModule(() => import("./notebook.ts"))).claudeNotebookEditTool,
  WebFetch: async () => (await loadModule(() => import("./web.ts"))).claudeWebFetchTool,
  WebSearch: async () => (await loadModule(() => import("./web.ts"))).claudeWebSearchTool,
  Skill: async () => (await loadModule(() => import("./skill.ts"))).claudeSkillTool,
  TaskStop: async () => (await loadModule(() => import("./tasks.ts"))).claudeTaskStopTool,
  Monitor: async () => (await loadModule(() => import("./monitor.ts"))).claudeMonitorTool,
  CronCreate: async () => (await loadModule(() => import("./schedule.ts"))).claudeCronCreateTool,
  CronDelete: async () => (await loadModule(() => import("./schedule.ts"))).claudeCronDeleteTool,
  CronList: async () => (await loadModule(() => import("./schedule.ts"))).claudeCronListTool,
  ScheduleWakeup: async () => (await loadModule(() => import("./schedule.ts"))).claudeScheduleWakeupTool,
  EnterWorktree: async () => (await loadModule(() => import("./worktree.ts"))).claudeEnterWorktreeTool,
  ExitWorktree: async () => (await loadModule(() => import("./worktree.ts"))).claudeExitWorktreeTool,
  Agent: async () => (await loadModule(() => import("./agents.ts"))).claudeAgentTool,
  SendMessage: async () => (await loadModule(() => import("./agents.ts"))).claudeSendMessageTool,
  ListAgents: async () => (await loadModule(() => import("./agents.ts"))).claudeListAgentsTool,
  Workflow: async () => (await loadModule(() => import("./workflow.ts"))).claudeWorkflowTool,
  PushNotification: async () => (await loadModule(() => import("./misc.ts"))).claudePushNotificationTool,
  ReportFindings: async () => (await loadModule(() => import("./misc.ts"))).claudeReportFindingsTool,
  EnterPlanMode: async () => (await loadModule(() => import("./plan.ts"))).claudeEnterPlanModeTool,
  ExitPlanMode: async () => (await loadModule(() => import("./plan.ts"))).claudeExitPlanModeTool,
  AskUserQuestion: async () => (await loadModule(() => import("./plan.ts"))).claudeAskUserQuestionTool,
};

const resolvedTools = new Map<ClaudeCodeToolName, ToolDefinition<any, any, any>>();
const lazyParameters = Type.Object({}, { additionalProperties: true });
const bashOutputSchema = createBashToolDefinition(process.cwd()).outputSchema;

function createLazyTool(name: ClaudeCodeToolName): ToolDefinition<any, any, any> {
  return defineTool({
    name,
    label: name,
    description: CLAUDE_CODE_TOOL_DESCRIPTIONS[name],
    parameters: lazyParameters,
    ...(name === "Bash" && bashOutputSchema ? { outputSchema: bashOutputSchema } : {}),
    ...(name === "Read" ? { outputSchema: readOutputSchema } : {}),
    defaultActive: false,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      let tool = resolvedTools.get(name);
      if (!tool) {
        tool = await TOOL_LOADERS[name]();
        resolvedTools.set(name, tool);
      }
      return tool.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });
}

/**
 * Lightweight lazy tool shells for all 27 Claude Code tools. Each area module
 * (`core.ts`, `agents.ts`, `workflow.ts`, etc.) is imported only on first tool
 * execution, keeping Pi startup lean while captured definitions supply exact schemas.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const CLAUDE_CODE_TOOLS: readonly ToolDefinition<any, any, any>[] = CLAUDE_CODE_TOOL_NAMES.map(createLazyTool);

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
  private readonly lean: boolean;
  private interactive = false;
  private workflows = false;
  private captured = new Map<ClaudeCodeToolName, CapturedToolOverride>();
  /** Last registered exposure+namespace+captured signature per tool to skip no-op registerTool() rebuilds. */
  private registered = new Map<ClaudeCodeToolName, { exposure: string | undefined; hasNamespace: boolean; captured: CapturedToolOverride | undefined }>();

  constructor(private readonly pi: ExtensionAPI, options: { bindGlobal?: boolean; lean?: boolean } = {}) {
    this.lean = options.lean === true;
    if (options.bindGlobal !== false) bindToolRuntime(pi);
  }

  private register(tool: ToolDefinition<any, any, any>): void {
    const name = tool.name as ClaudeCodeToolName;
    const spec = CLAUDE_CODE_TOOL_REGISTRY[name];
    const captured = this.captured.get(name);
    const forcedDirect = this.directOverrides.has(name);
    const hidden = (spec.interactive && !this.interactive) || (name === "Workflow" && !this.workflows);
    const canDefer = isDeferredTool(name, this.lean);
    const deferred = canDefer && !forcedDirect && this.deferredMode !== "direct" ? this.deferredMode : undefined;
    const exposure = hidden ? "hidden" : deferred;
    const hasNamespace = canDefer && !forcedDirect;
    const prev = this.registered.get(name);
    if (prev && prev.exposure === exposure && prev.hasNamespace === hasNamespace && prev.captured === captured) {
      return;
    }
    this.registered.set(name, { exposure, hasNamespace, captured });
    this.pi.registerTool({
      ...tool,
      ...(captured
        ? { description: captured.description, parameters: Type.Unsafe(sanitizeCapturedSchema(captured.input_schema)) }
        : {}),
      exposure,
      ...(hasNamespace ? { namespace: this.lean ? CLAUDE_CODE_LEAN_NAMESPACE : CLAUDE_CODE_NAMESPACE } : {}),
    });
  }

  registerAll(): void {
    for (const tool of CLAUDE_CODE_TOOLS) this.register(tool);
  }

  private registerWhere(matches: (name: ClaudeCodeToolName) => boolean | undefined): void {
    for (const tool of CLAUDE_CODE_TOOLS) if (matches(tool.name as ClaudeCodeToolName)) this.register(tool);
  }

  setDeferredMode(mode: DeferredExposureMode, directOverrides: readonly string[] = []): void {
    const nextOverrides = new Set(directOverrides);
    if (this.deferredMode === mode && sameStringSet(this.directOverrides, nextOverrides)) return;
    this.deferredMode = mode;
    this.directOverrides = nextOverrides;
    this.registerWhere((name) => isDeferredTool(name, this.lean));
  }

  /** Offer the tools that ask the user something, or hide them where nobody can answer. */
  setInteractive(interactive: boolean): void {
    if (this.interactive === interactive) return;
    this.interactive = interactive;
    this.registerWhere((name) => CLAUDE_CODE_TOOL_REGISTRY[name].interactive);
  }

  get offersWorkflows(): boolean {
    return this.workflows;
  }

  /** Offer Workflow when Claude Code itself does: that depends on the plan and on its settings. */
  setWorkflows(workflows: boolean): boolean {
    if (this.workflows === workflows) return false;
    this.workflows = workflows;
    this.register(TOOL_BY_NAME.get("Workflow")!);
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

/** Register Claude Code's tools and optionally bind the global fallback runtime. */
export function registerClaudeCodeTools(
  pi: ExtensionAPI,
  options: { bindGlobal?: boolean; lean?: boolean } = {},
): ClaudeCodeToolRegistrar {
  const registrar = new ClaudeCodeToolRegistrar(pi, options);
  registrar.registerAll();
  return registrar;
}
