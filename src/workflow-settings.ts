import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeConfigDir } from "./claude-md.ts";

/**
 * Claude Code's settings for dynamic workflows. Its runs for this extension read none of the
 * user's settings files, so these keys are handed over: whether Claude gets the Workflow
 * tool then follows them, or the plan's default (off on Pro), as in Claude Code itself.
 */
export function workflowSettings(cwd: string): Record<string, unknown> {
  const files = [
    join(cwd, ".claude", "settings.local.json"),
    join(cwd, ".claude", "settings.json"),
    join(claudeConfigDir(), "settings.json"),
  ];
  const found: Record<string, unknown> = {};
  for (const file of files) {
    let settings: Record<string, unknown>;
    try {
      settings = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      // No such file, or not JSON.
      continue;
    }
    // The most specific file wins, except that any file can turn workflows off for good.
    for (const key of ["enableWorkflows", "workflowSizeGuideline", "ultracode", "workflowKeywordTriggerEnabled", "disableBundledSkills"]) {
      if (settings?.[key] !== undefined) found[key] ??= settings[key];
    }
    if (settings?.disableWorkflows === true) found.disableWorkflows = true;
  }
  return found;
}

/** The part a captured run gets: what decides which tools and texts there are, not `ultracode`, which adds to a conversation. */
export function offeredWorkflows(cwd: string): Record<string, unknown> {
  const { ultracode: _ultracode, workflowKeywordTriggerEnabled: _keyword, ...offered } = workflowSettings(cwd);
  return offered;
}
