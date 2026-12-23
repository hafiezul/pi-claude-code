import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import { getSessionState } from "./state.ts";

const taskStopParameters = Type.Object(
  {
    task_id: Type.Optional(Type.String({ description: "The ID of the background task to stop." })),
    shell_id: Type.Optional(Type.String({ description: "Deprecated: use task_id instead" })),
  },
  { additionalProperties: false },
);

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
