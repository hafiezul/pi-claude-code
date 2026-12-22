// Preloaded into every test process (see the "test" script in package.json).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The extension reads PI_CLAUDE_CODE_* settings from process.env, so a developer's
// own settings (for example PI_CLAUDE_CODE_FAST_MODE) would change what the tests see.
// Tests that need one set it themselves.
// Pi's and Claude Code's cache settings likewise change the cache markers the relay sends.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("PI_CLAUDE_CODE_") || name === "PI_CACHE_RETENTION" || /^CLAUDE_CODE_.*PROMPT_CACHE|_PROMPT_CACHING_/u.test(name)) {
    delete process.env[name];
  }
}

// Captures of the tests' fake `claude` don't belong in the developer's own cache.
const cache = mkdtempSync(join(tmpdir(), "pi-claude-code-test-cache-"));
process.env.XDG_CACHE_HOME = cache;
process.on("exit", () => rmSync(cache, { recursive: true, force: true }));
