import { defineTool, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import { getBoundPi, getSessionState, TASKS_ENTRY_TYPE, type TaskItem } from "./state.ts";

interface PersistedTasksSnapshot {
  nextTaskId: number;
  tasks: TaskItem[];
}

function hydrateTasks(ctx: Partial<ExtensionContext>): void {
  const state = getSessionState(ctx);
  if (state.tasksHydrated) return;
  state.tasksHydrated = true;
  try {
    const branch = ctx.sessionManager?.getBranch?.();
    if (!Array.isArray(branch)) return;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i] as { type?: string; customType?: string; data?: PersistedTasksSnapshot };
      if (entry?.type === "custom" && entry.customType === TASKS_ENTRY_TYPE && entry.data) {
        state.tasks = new Map((entry.data.tasks ?? []).map((t) => [t.id, structuredClone(t)]));
        state.nextTaskId = Math.max(1, entry.data.nextTaskId ?? state.tasks.size + 1);
        return;
      }
    }
  } catch {
    // Ignore if sessionManager mock lacks getBranch.
  }
}

function persistTasks(ctx: Partial<ExtensionContext>): void {
  const pi = getBoundPi();
  if (!pi) return;
  const state = getSessionState(ctx);
  try {
    pi.appendEntry<PersistedTasksSnapshot>(TASKS_ENTRY_TYPE, {
      nextTaskId: state.nextTaskId,
      tasks: [...state.tasks.values()].map((t) => structuredClone(t)),
    });
  } catch {
    // Ignore in unit tests without session persistence.
  }
}

const taskCreateParameters = Type.Object(
  {
    subject: Type.String({ description: "A brief title for the task" }),
    description: Type.String({ description: "What needs to be done" }),
    activeForm: Type.Optional(Type.String({ description: 'Present continuous form shown in spinner when in_progress (e.g., "Running tests")' })),
    metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Arbitrary metadata to attach to the task" })),
  },
  { additionalProperties: false },
);

const taskGetParameters = Type.Object(
  {
    taskId: Type.String({ description: "The ID of the task to retrieve" }),
  },
  { additionalProperties: false },
);

const taskListParameters = Type.Object({}, { additionalProperties: false });

const taskUpdateParameters = Type.Object(
  {
    taskId: Type.String({ description: "The ID of the task to update" }),
    subject: Type.Optional(Type.String({ description: "New subject for the task" })),
    description: Type.Optional(Type.String({ description: "New description for the task" })),
    activeForm: Type.Optional(Type.String({ description: "Present continuous form shown in spinner when in_progress" })),
    status: Type.Optional(
      Type.Union([
        Type.Literal("pending"),
        Type.Literal("in_progress"),
        Type.Literal("completed"),
        Type.Literal("deleted"),
      ]),
    ),
    addBlocks: Type.Optional(Type.Array(Type.String(), { description: "Task IDs that this task blocks" })),
    addBlockedBy: Type.Optional(Type.Array(Type.String(), { description: "Task IDs that block this task" })),
    owner: Type.Optional(Type.String({ description: "New owner for the task" })),
    metadata: Type.Optional(
      Type.Record(Type.String(), Type.Unknown(), { description: "Metadata keys to merge into the task. Set a key to null to delete it." }),
    ),
  },
  { additionalProperties: false },
);

const taskStopParameters = Type.Object(
  {
    task_id: Type.Optional(Type.String({ description: "The ID of the background task to stop." })),
    shell_id: Type.Optional(Type.String({ description: "Deprecated: use task_id instead" })),
  },
  { additionalProperties: false },
);

export const claudeTaskCreateTool = defineTool({
  name: "TaskCreate",
  label: "TaskCreate",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.TaskCreate,
  parameters: taskCreateParameters,
  defaultActive: false,
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    hydrateTasks(ctx);
    const state = getSessionState(ctx);
    const id = String(state.nextTaskId++);
    const task: TaskItem = {
      id,
      subject: params.subject,
      description: params.description,
      ...(params.activeForm ? { activeForm: params.activeForm } : {}),
      status: "pending",
      blocks: [],
      blockedBy: [],
      metadata: params.metadata ? { ...params.metadata } : {},
    };
    state.tasks.set(id, task);
    persistTasks(ctx);
    return {
      content: [{ type: "text", text: `Task #${id} created successfully: ${task.subject}` }],
      details: { task },
    };
  },
});

export const claudeTaskGetTool = defineTool({
  name: "TaskGet",
  label: "TaskGet",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.TaskGet,
  parameters: taskGetParameters,
  defaultActive: false,
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    hydrateTasks(ctx);
    const task = getSessionState(ctx).tasks.get(params.taskId);
    if (!task) {
      return { content: [{ type: "text", text: "Task not found" }], details: undefined };
    }
    const lines = [
      `Task #${task.id}: ${task.subject}`,
      `Status: ${task.status}`,
      `Description: ${task.description}`,
    ];
    if (task.owner) lines.push(`Owner: ${task.owner}`);
    if (task.blocks.length) lines.push(`Blocks: ${task.blocks.map((b) => `#${b}`).join(", ")}`);
    if (task.blockedBy.length) lines.push(`Blocked by: ${task.blockedBy.map((b) => `#${b}`).join(", ")}`);
    if (Object.keys(task.metadata).length) lines.push(`Metadata: ${JSON.stringify(task.metadata)}`);
    return { content: [{ type: "text", text: lines.join("\n") }], details: { task } };
  },
});

export const claudeTaskListTool = defineTool({
  name: "TaskList",
  label: "TaskList",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.TaskList,
  parameters: taskListParameters,
  defaultActive: false,
  async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
    hydrateTasks(ctx);
    const state = getSessionState(ctx);
    const items = [...state.tasks.values()];
    if (items.length === 0) {
      return { content: [{ type: "text", text: "No tasks found" }], details: undefined };
    }
    const lines = items.map((task) => {
      const openBlockers = task.blockedBy.filter((b) => {
        const blocker = state.tasks.get(b);
        return blocker && blocker.status !== "completed";
      });
      const ownerPart = task.owner ? ` (${task.owner})` : "";
      const blockerPart = openBlockers.length ? ` [blocked by ${openBlockers.map((b) => `#${b}`).join(", ")}]` : "";
      return `#${task.id} [${task.status}] ${task.subject}${ownerPart}${blockerPart}`;
    });
    return { content: [{ type: "text", text: lines.join("\n") }], details: { count: items.length } };
  },
});

export const claudeTaskUpdateTool = defineTool({
  name: "TaskUpdate",
  label: "TaskUpdate",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.TaskUpdate,
  parameters: taskUpdateParameters,
  defaultActive: false,
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    hydrateTasks(ctx);
    const state = getSessionState(ctx);
    const task = state.tasks.get(params.taskId);
    if (!task) {
      return { content: [{ type: "text", text: "Task not found" }], details: undefined };
    }

    if (params.status === "deleted") {
      state.tasks.delete(params.taskId);
      for (const other of state.tasks.values()) {
        other.blocks = other.blocks.filter((id) => id !== params.taskId);
        other.blockedBy = other.blockedBy.filter((id) => id !== params.taskId);
      }
      persistTasks(ctx);
      return { content: [{ type: "text", text: `Updated task #${params.taskId} deleted` }], details: undefined };
    }

    const updatedFields: string[] = [];
    if (params.subject !== undefined) {
      task.subject = params.subject;
      updatedFields.push("subject");
    }
    if (params.description !== undefined) {
      task.description = params.description;
      updatedFields.push("description");
    }
    if (params.activeForm !== undefined) {
      task.activeForm = params.activeForm;
      updatedFields.push("activeForm");
    }
    if (params.status !== undefined) {
      task.status = params.status;
      updatedFields.push("status");
    }
    if (params.owner !== undefined) {
      task.owner = params.owner;
      updatedFields.push("owner");
    }
    if (params.addBlocks?.length) {
      for (const targetId of params.addBlocks) {
        if (!task.blocks.includes(targetId)) task.blocks.push(targetId);
        const target = state.tasks.get(targetId);
        if (target && !target.blockedBy.includes(task.id)) target.blockedBy.push(task.id);
      }
      updatedFields.push("blocks");
    }
    if (params.addBlockedBy?.length) {
      for (const blockerId of params.addBlockedBy) {
        if (!task.blockedBy.includes(blockerId)) task.blockedBy.push(blockerId);
        const blocker = state.tasks.get(blockerId);
        if (blocker && !blocker.blocks.includes(task.id)) blocker.blocks.push(task.id);
      }
      updatedFields.push("blockedBy");
    }
    if (params.metadata) {
      for (const [key, value] of Object.entries(params.metadata)) {
        if (value === null) delete task.metadata[key];
        else task.metadata[key] = value;
      }
      updatedFields.push("metadata");
    }

    persistTasks(ctx);
    const suffix = updatedFields.length ? ` ${updatedFields.join(", ")}` : "";
    return { content: [{ type: "text", text: `Updated task #${task.id}${suffix}` }], details: { task } };
  },
});

export const claudeTaskStopTool = defineTool({
  name: "TaskStop",
  label: "TaskStop",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.TaskStop,
  parameters: taskStopParameters,
  defaultActive: false,
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    const id = params.task_id ?? params.shell_id;
    if (!id) throw new Error("<tool_use_error>task_id is required</tool_use_error>");
    const state = getSessionState(ctx);
    let bg = state.bgTasks.get(id);
    if (!bg) {
      // Also allow stopping a background agent by name.
      const agent = [...state.agents.values()].find((a) => a.name === id || a.id === id);
      if (agent) bg = state.bgTasks.get(agent.id);
    }
    // One that has ended is gone, as in Claude Code.
    if (!bg || bg.status !== "running") {
      throw new Error(`<tool_use_error>No task found with ID: ${id}</tool_use_error>`);
    }
    await bg.stop("claude");
    bg.status = "stopped";
    // Claude Code counts a Monitor as a shell.
    const type = { agent: "local_agent", workflow: "local_workflow", monitor: "local_bash", local_bash: "local_bash" }[bg.type];
    const payload = {
      message: `Successfully stopped task: ${bg.id} (${bg.command})`,
      task_id: bg.id,
      task_type: type,
      command: bg.command,
    };
    return { content: [{ type: "text", text: JSON.stringify(payload) }], details: payload };
  },
});
