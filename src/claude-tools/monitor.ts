import { spawn } from "node:child_process";
import { defineTool, getShellConfig } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { killProcessTree } from "../claude-cli.ts";
import { formatDuration } from "./core.ts";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import {
  activeShellCwd,
  emitTaskNotification,
  ensureTaskOutputPath,
  generateTaskId,
  getSessionState,
  openLog,
  pipeToLog,
} from "./state.ts";

const MONITOR_DEFAULT_TIMEOUT_MS = 300_000;
const MONITOR_MIN_TIMEOUT_MS = 1_000;
const MONITOR_MAX_TIMEOUT_MS = 600_000;
const EVENT_BATCH_WINDOW_MS = 200;
const MAX_EVENTS_PER_MONITOR = 100;
/** Where Claude Code cuts a line and a batch of them. The output file has all of it. */
const MAX_LINE_CHARS = 500;
const MAX_EVENT_CHARS = 3_000;
const TRUNCATED = "...(truncated)";

const monitorParameters = Type.Object(
  {
    description: Type.String({ description: "Short human-readable description of what you are monitoring (shown in notifications)." }),
    timeout_ms: Type.Optional(
      Type.Number({
        description: "Kill the monitor after this deadline. Default 300000ms. Deadlines above 600000ms are capped.",
        minimum: 1000,
        maximum: 3600000,
      }),
    ),
    persistent: Type.Optional(Type.Boolean({ description: "No longer has an effect: every monitor has a deadline. Re-arm it when it expires." })),
    command: Type.Optional(Type.String({ description: "Shell command or script. Each stdout line is an event; exit ends the watch." })),
    ws: Type.Optional(
      Type.Object(
        {
          url: Type.String(),
          protocols: Type.Optional(Type.Array(Type.String())),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const claudeMonitorTool = defineTool({
  name: "Monitor",
  label: "Monitor",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.Monitor,
  parameters: monitorParameters,
  defaultActive: false,
  async execute(toolCallId, params, _signal, _onUpdate, ctx) {
    if (!params.command === !params.ws) {
      const issue = [{ code: "custom", path: [], message: "exactly one of command or ws" }];
      throw new Error(`<tool_use_error>InputValidationError: ${JSON.stringify(issue, null, 2)}</tool_use_error>`);
    }

    const timeoutMs = Math.max(
      MONITOR_MIN_TIMEOUT_MS,
      Math.min(MONITOR_MAX_TIMEOUT_MS, params.timeout_ms ?? MONITOR_DEFAULT_TIMEOUT_MS),
    );
    const duration = formatDuration(timeoutMs);
    const taskId = generateTaskId("b");
    const outputFile = await ensureTaskOutputPath(ctx, taskId);
    const state = getSessionState(ctx);
    const outStream = openLog(outputFile);
    let closeLog: () => void = () => outStream.end();

    let ended = false;
    let eventCount = 0;
    let pendingEvents = "";
    let batchTimer: NodeJS.Timeout | undefined;
    let stopSource: () => void = () => undefined;

    const takeEvents = () => {
      const events = pendingEvents;
      pendingEvents = "";
      return events.length > MAX_EVENT_CHARS ? `${events.slice(0, MAX_EVENT_CHARS)}\n${TRUNCATED}` : events;
    };

    const flushEvents = () => {
      if (batchTimer) {
        clearTimeout(batchTimer);
        batchTimer = undefined;
      }
      if (!pendingEvents) return;
      const chunk = takeEvents();
      eventCount++;
      if (eventCount > MAX_EVENTS_PER_MONITOR) {
        endMonitor(
          "stopped",
          `Monitor "${params.description}" auto-stopped after exceeding event rate limit (${MAX_EVENTS_PER_MONITOR} notifications). Restart with a tighter filter.`,
          true,
        );
        return;
      }
      emitTaskNotification({
        taskId,
        summary: `Monitor event: "${params.description}"`,
        event: chunk,
      }, { ctx });
    };

    const queueEvent = (line: string) => {
      if (ended || !line) return;
      if (pendingEvents.length <= MAX_EVENT_CHARS) {
        const cut = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}${TRUNCATED}` : line;
        pendingEvents += pendingEvents ? `\n${cut}` : cut;
      }
      if (!batchTimer) {
        batchTimer = setTimeout(flushEvents, EVENT_BATCH_WINDOW_MS);
        batchTimer.unref();
      }
    };

    const endMonitor = (status: "completed" | "failed" | "stopped", summary: string, notify: boolean, expiryEvent?: string) => {
      if (ended) return;
      ended = true;
      // Lines that came just before the end go out with it, in one notification.
      clearTimeout(batchTimer);
      const lastLines = takeEvents();
      clearTimeout(deadlineTimer);
      stopSource();
      closeLog();
      const entry = state.bgTasks.get(taskId);
      if (entry) entry.status = status;
      if (!notify) return;
      if (expiryEvent) {
        emitTaskNotification({
          taskId,
          summary: `Monitor event: "${params.description}"`,
          event: lastLines ? `${lastLines}\n${expiryEvent}` : expiryEvent,
        }, { ctx });
        return;
      }
      emitTaskNotification({
        taskId,
        toolUseId: toolCallId,
        outputFile,
        status: status === "failed" ? "failed" : "completed",
        summary,
        ...(lastLines ? { event: lastLines } : {}),
      }, { ctx });
    };

    const deadlineTimer = setTimeout(() => {
      const msg =
        eventCount === 0
          ? `[Monitor expired after ${duration} with no events delivered. Re-arm it if you still need the watch — and widen the filter if silence was unexpected.]`
          : `[Monitor expired after ${duration} with ${eventCount} event${eventCount === 1 ? "" : "s"} delivered. Re-arm it if you still need the watch.]`;
      endMonitor("completed", `Monitor "${params.description}" expired`, true, msg);
    }, timeoutMs);
    deadlineTimer.unref();

    if (params.command) {
      const shellConfig = getShellConfig();
      const child = spawn(shellConfig.shell, [...shellConfig.args, params.command], {
        cwd: activeShellCwd(ctx),
        env: process.env,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      stopSource = () => killProcessTree(child);
      closeLog = pipeToLog(child, outStream);

      let stdoutBuf = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        // Output still arrives while the command is being stopped.
        if (ended) return;
        stdoutBuf += chunk;
        let nl: number;
        while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, nl).replace(/\r$/u, "");
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (line.length > 0) queueEvent(line);
        }
        // No more of an unfinished line is shown than this.
        stdoutBuf = stdoutBuf.slice(0, MAX_LINE_CHARS + 1);
      });
      child.once("error", (error) => {
        endMonitor("failed", `Monitor "${params.description}" failed: ${error.message}`, true);
      });
      child.once("close", (code) => {
        if (stdoutBuf.trim()) queueEvent(stdoutBuf.trim());
        const silent = eventCount === 0 && !pendingEvents;
        if (code) endMonitor("failed", `Monitor "${params.description}" script failed (exit ${code})`, true);
        else endMonitor("completed", `Monitor "${params.description}" ${silent ? "ended without producing output (exit 0)" : "stream ended"}`, true);
      });
    } else if (params.ws) {
      const WebSocketCtor = globalThis.WebSocket;
      if (!WebSocketCtor) {
        clearTimeout(deadlineTimer);
        closeLog();
        throw new Error("WebSocket is not available in this Node runtime.");
      }
      const ws = params.ws.protocols?.length
        ? new WebSocketCtor(params.ws.url, params.ws.protocols)
        : new WebSocketCtor(params.ws.url);
      stopSource = () => {
        try {
          ws.close();
        } catch {
          // Ignore close errors.
        }
      };
      ws.addEventListener("message", (event: MessageEvent) => {
        if (typeof event.data === "string") {
          outStream.write(`${event.data}\n`);
          queueEvent(event.data);
        } else {
          const size = event.data instanceof ArrayBuffer ? event.data.byteLength : (event.data?.size ?? 0);
          const placeholder = `[binary frame, ${size} bytes]`;
          outStream.write(`${placeholder}\n`);
          queueEvent(placeholder);
        }
      });
      let wsErrored = false;
      ws.addEventListener("error", () => {
        wsErrored = true;
        outStream.write("[websocket error]\n");
      });
      ws.addEventListener("close", (event: CloseEvent) => {
        const abnormal = wsErrored || (event.code !== 1000 && event.code !== 1005);
        endMonitor(
          abnormal ? "failed" : "completed",
          `Monitor "${params.description}" stream ended (close code ${event.code})`,
          true,
        );
      });
    }

    state.bgTasks.set(taskId, {
      id: taskId,
      toolUseId: toolCallId,
      type: "monitor",
      command: params.command ?? params.ws!.url,
      description: params.description,
      outputFile,
      status: "running",
      stop: () => endMonitor("stopped", `Monitor "${params.description}" stopped`, false),
    });

    const text =
      `Monitor started (task ${taskId}, expires in ${duration} unless the source ends first; you get one notice at expiry — re-arm if you still need the watch). ` +
      "You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.";
    return { content: [{ type: "text", text }], details: { taskId, outputFile, timeoutMs } };
  },
});
