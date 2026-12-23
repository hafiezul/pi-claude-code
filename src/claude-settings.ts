import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { claudeConfigDir } from "./claude-md.ts";
import { isRecord } from "./shared.ts";

/** Claude Code's settings files, the most specific first: the project's local one, the project's, the user's. */
export function claudeSettingsFiles(cwd: string, configDir = claudeConfigDir()): [string, string, string] {
  return [join(cwd, ".claude", "settings.local.json"), join(cwd, ".claude", "settings.json"), join(configDir, "settings.json")];
}

/** The settings in a file; none when it is missing or isn't a JSON object. */
export function readClaudeSettings(path: string): Record<string, unknown> {
  try {
    const settings: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(settings) ? settings : {};
  } catch {
    return {};
  }
}

/** Change a settings file as Claude Code does. Returns false when that can't be done safely. */
export function saveClaudeSettings(path: string, change: (settings: Record<string, unknown>) => Record<string, unknown> | undefined): boolean {
  try {
    let settings: unknown = {};
    try {
      settings = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      // A file that is there but can't be read keeps what it holds.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    const next = isRecord(settings) ? change(settings) : undefined;
    if (!next) return false;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * Claude Code's settings for dynamic workflows. Its runs for this extension read none of the
 * user's settings files, so these keys are handed over: whether Claude gets the Workflow
 * tool then follows them, or the plan's default (off on Pro), as in Claude Code itself.
 */
export function workflowSettings(cwd: string): Record<string, unknown> {
  const found: Record<string, unknown> = {};
  for (const settings of claudeSettingsFiles(cwd).map(readClaudeSettings)) {
    // The most specific file wins, except that any file can turn workflows off for good.
    for (const key of ["enableWorkflows", "workflowSizeGuideline", "ultracode", "workflowKeywordTriggerEnabled", "disableBundledSkills"]) {
      if (settings[key] !== undefined) found[key] ??= settings[key];
    }
    if (settings.disableWorkflows === true) found.disableWorkflows = true;
  }
  return found;
}

/** The part a captured run gets: what decides which tools and texts there are, not `ultracode`, which adds to a conversation. */
export function offeredWorkflows(cwd: string): Record<string, unknown> {
  const { ultracode: _ultracode, workflowKeywordTriggerEnabled: _keyword, ...offered } = workflowSettings(cwd);
  return offered;
}
