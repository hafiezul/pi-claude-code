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

// Pi resolves provider-scoped settings (such as PI_CLAUDE_CODE_COMMAND) only
// through auth hooks. Remember the latest values so that everything outside a
// request looks at the same Claude Code installation and settings as requests do.
let providerEnv: Record<string, string | undefined> | undefined;

export function rememberProviderEnv(env: Record<string, string | undefined> | undefined): void {
  providerEnv = env;
}

/** The environment used to locate and configure Claude Code. */
export function claudeCodeEnv(): Record<string, string | undefined> {
  return { ...process.env, ...providerEnv };
}

/**
 * Tool profile for `PI_CLAUDE_CODE_TOOLS`:
 * - `lean` (default): `Read`, `Edit`, `Write` and `Bash`, the others deferred behind codemode/tool_search, and Pi's prompt;
 * - `full`: `Glob`, `Grep` and `Skill` as well, and Claude Code's own prompt with Pi's after it;
 * - `core`: Core 6 (`Read`, `Edit`, `Write`, `Bash`, `Glob`, `Grep`) + `Skill` only;
 * - `off`: Pi's own tools.
 */
export type ClaudeCodeToolsMode = "lean" | "full" | "core" | "off";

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
  if (!normalized) return "lean";
  if (normalized === "core" || normalized === "full") return normalized;
  if (!envFlagEnabled(normalized)) return "off";
  return "lean";
}
