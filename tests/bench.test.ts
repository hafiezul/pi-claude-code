import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The benchmark's fake `pi` is a shell script.
test("the cache benchmark runs no prompt when `pi` ignores its redirect", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-bench-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Like the standalone binary: not run by Node, so NODE_OPTIONS has no effect.
  const calls = join(root, "calls");
  await writeFile(join(root, "pi"), `#!/bin/sh\necho "$@" >> '${calls}'\n`, { mode: 0o755 });
  const script = fileURLToPath(new URL("../bench/cache.ts", import.meta.url));
  const result = await new Promise<{ failed: boolean; stderr: string }>((resolve) =>
    execFile(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), script],
      { env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}`, TMPDIR: root }, timeout: 30_000 },
      (error, _stdout, stderr) => resolve({ failed: !!error, stderr }),
    ),
  );
  assert.equal(result.failed, true);
  assert.match(result.stderr, /did not load bench\/redirect\.mjs/u);
  assert.equal(await readFile(calls, "utf8"), "--version\n");
});
