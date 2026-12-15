/**
 * Claude Code's own core tools, which Claude Code mode exposes under their real
 * names. Claude Code sends its own definitions for them, the launch settings stop
 * Claude Code from running them, and Pi runs the calls with its own tools.
 */
export const CLAUDE_CODE_TOOL_NAMES = ["Read", "Edit", "Write", "Bash"] as const;
export type ClaudeCodeToolName = (typeof CLAUDE_CODE_TOOL_NAMES)[number];

/**
 * Descriptions of the Pi-side tools. They also mark a tool as this extension's:
 * another extension's tool named `Read` keeps going to Claude Code as an ordinary
 * Pi tool. In Claude Code mode the model sees Claude Code's descriptions instead.
 */
export const CLAUDE_CODE_TOOL_DESCRIPTIONS: Record<ClaudeCodeToolName, string> = {
  Read:
    "Reads a file from the local filesystem. file_path must be absolute. Text comes back with line numbers " +
    "(cat -n style, starting at 1); use offset and limit to read part of a long file. Images come back as attachments.",
  Edit:
    "Replaces old_string with new_string in a file. old_string must match exactly and, unless replace_all is true, " +
    "occur exactly once.",
  Write: "Writes content to a file, replacing it if it exists and creating parent folders as needed.",
  Bash:
    "Runs a shell command in the working directory and returns its output. timeout is in milliseconds " +
    "(default 120000, max 600000).",
};

/**
 * Whether a declared tool is one of this extension's Claude Code tools. Codemode's `on`
 * mode appends how scripts call a tool to its description, so only the start must match.
 */
export function isClaudeCodeTool(tool: { name: string; description?: string }): tool is {
  name: ClaudeCodeToolName;
  description: string;
} {
  return (
    (CLAUDE_CODE_TOOL_NAMES as readonly string[]).includes(tool.name) &&
    typeof tool.description === "string" &&
    tool.description.startsWith(CLAUDE_CODE_TOOL_DESCRIPTIONS[tool.name as ClaudeCodeToolName])
  );
}
