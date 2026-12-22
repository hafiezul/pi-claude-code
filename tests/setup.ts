// Preloaded into every test process (see the "test" script in package.json).
// The extension reads PI_CLAUDE_CODE_* settings from process.env, so a developer's
// own settings (for example PI_CLAUDE_CODE_FAST_MODE) would change what the tests see.
// Tests that need one set it themselves.
// PI_CACHE_RETENTION=long likewise changes every cache marker the relay sends.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("PI_CLAUDE_CODE_") || name === "PI_CACHE_RETENTION") delete process.env[name];
}
