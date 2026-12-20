/** Whether an environment flag is set to something other than an explicit "off" value. */
export function envFlagEnabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return !!normalized && !["0", "false", "no", "off"].includes(normalized);
}

/** An on/off setting from `process.env`: unset or blank keeps `fallback`. */
export function settingOn(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? fallback : envFlagEnabled(value);
}

/**
 * Tool profile for `PI_CLAUDE_CODE_TOOLS`:
 * - `full` (default): all usable Claude Code tools (with infrequent ones deferred when codemode/tool_search is active);
 * - `core`: Core 6 (`Read`, `Edit`, `Write`, `Bash`, `Glob`, `Grep`) + `Skill` only;
 * - `off`: Pi's own tools.
 */
export type ClaudeCodeToolsMode = "full" | "core" | "off";

export function claudeCodeToolsMode(
  env: Record<string, string | undefined> = process.env,
  envName = "PI_CLAUDE_CODE_TOOLS",
): ClaudeCodeToolsMode {
  let raw = env[envName];
  if (raw === undefined && process.platform === "win32") {
    const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === envName.toLowerCase());
    if (key !== undefined) raw = env[key];
  }
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return "full";
  if (normalized === "core") return "core";
  if (!envFlagEnabled(normalized)) return "off";
  return "full";
}
