// Preloaded into every test process (see the "test" script in package.json).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// No test may reach Anthropic.
import "./upstream.mjs";

// The extension reads PI_CLAUDE_CODE_* settings from process.env, so a developer's
// own settings (for example PI_CLAUDE_CODE_FAST_MODE) would change what the tests see.
// Tests that need one set it themselves.
// Pi's and Claude Code's cache settings likewise change the cache markers the relay sends, and
// Claude Code's auto-compact window the models' context windows.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("PI_CLAUDE_CODE_") || name === "PI_CACHE_RETENTION" || name === "CLAUDE_CODE_AUTO_COMPACT_WINDOW" || name === "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS" || /^CLAUDE_CODE_.*PROMPT_CACHE|_PROMPT_CACHING_/u.test(name)) {
    delete process.env[name];
  }
}

// Captures of the tests' fake `claude` don't belong in the developer's own cache.
const cache = mkdtempSync(join(tmpdir(), "pi-claude-code-test-cache-"));
process.env.XDG_CACHE_HOME = cache;
// Nor do the choices /code-review remembers belong in their Pi folder, or their own Claude Code
// rules, agents and settings in the tests.
const home = mkdtempSync(join(tmpdir(), "pi-claude-code-test-home-"));
process.env.PI_CODING_AGENT_DIR = join(home, "agent");
process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
process.on("exit", () => {
  rmSync(cache, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});
