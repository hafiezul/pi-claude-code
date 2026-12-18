import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import { FINDINGS_ENTRY_TYPE, getBoundPi } from "./state.ts";

const pushNotificationParameters = Type.Object(
  {
    message: Type.String({ description: "The notification body. Keep it under 200 characters.", minLength: 1 }),
    status: Type.Optional(Type.Literal("proactive")),
  },
  { additionalProperties: false },
);

const reportFindingsParameters = Type.Object(
  {
    level: Type.Optional(
      Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")]),
    ),
    findings: Type.Array(
      Type.Object(
        {
          file: Type.String({ description: "Repo-relative path of the file the finding is in" }),
          line: Type.Optional(Type.Integer({ description: "1-indexed line the finding anchors to" })),
          summary: Type.String({ description: "Statement of the defect" }),
          short_summary: Type.Optional(Type.String({ maxLength: 60 })),
          failure_scenario: Type.String({ description: "Concrete inputs/state → wrong output/crash" }),
          category: Type.Optional(Type.String({ maxLength: 40 })),
          severity: Type.Optional(Type.Union([Type.Literal("important"), Type.Literal("pre_existing"), Type.Literal("nit")])),
          branch: Type.Optional(Type.String({ description: "Set ONLY when the review instructions ask for it" })),
          verdict: Type.Optional(Type.Union([Type.Literal("CONFIRMED"), Type.Literal("PLAUSIBLE")])),
          outcome: Type.Optional(Type.Union([Type.Literal("fixed"), Type.Literal("skipped"), Type.Literal("no_change_needed")])),
        },
        { additionalProperties: false },
      ),
      { maxItems: 32, description: "Verified findings, most-severe first; empty if none survived" },
    ),
  },
  { additionalProperties: false },
);

const designSyncParameters = Type.Object(
  {
    method: Type.String({ description: "DesignSync method to invoke (e.g. list_projects, get_project, read_file, write_files)" }),
    projectId: Type.Optional(Type.String()),
    path: Type.Optional(Type.String()),
    writes: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
    deletes: Type.Optional(Type.Array(Type.String())),
    planId: Type.Optional(Type.String()),
    files: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
    paths: Type.Optional(Type.Array(Type.String())),
    name: Type.Optional(Type.String()),
    assets: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
    localDir: Type.Optional(Type.String()),
    counts: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);

export const claudePushNotificationTool = defineTool({
  name: "PushNotification",
  label: "PushNotification",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.PushNotification,
  parameters: pushNotificationParameters,
  defaultActive: false,
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    const body = params.message.replace(/[\r\n]+/gu, " ").trim().slice(0, 200);
    if (ctx.hasUI && ctx.ui?.notify) {
      ctx.ui.notify(body, "info");
      return { content: [{ type: "text", text: `Notification sent: ${body}` }], details: { sent: true, message: body } };
    }
    return {
      content: [{ type: "text", text: "Mobile push not sent (Remote Control inactive)." }],
      details: { sent: false, message: body },
    };
  },
});

export const claudeReportFindingsTool = defineTool({
  name: "ReportFindings",
  label: "ReportFindings",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.ReportFindings,
  parameters: reportFindingsParameters,
  defaultActive: false,
  async execute(_toolCallId, params) {
    const pi = getBoundPi();
    try {
      pi?.appendEntry(FINDINGS_ENTRY_TYPE, { level: params.level, findings: params.findings });
    } catch {
      // Ignore outside a persisted session.
    }
    const count = params.findings.length;
    const text = count === 0 ? "No findings reported." : `${count} finding${count === 1 ? "" : "s"} reported.`;
    return { content: [{ type: "text", text }], details: { level: params.level, findings: params.findings } };
  },
});

export const claudeDesignSyncTool = defineTool({
  name: "DesignSync",
  label: "DesignSync",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.DesignSync,
  parameters: designSyncParameters,
  defaultActive: false,
  async execute(_toolCallId, params) {
    throw new Error(
      `<tool_use_error>DesignSync (${params.method}) requires a claude.ai/design OAuth session from Claude Code's /design-login, which is not available in Pi (and standalone claude.ai/design retired on December 14, 2026).</tool_use_error>`,
    );
  },
});
