/** The login Pi's own checks get while Claude Code is asked again. */
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getClaudeStatus, lastClaudeStatus, LOGIN_HINT, readyClaudeCommand } from "../src/claude-cli.ts";

test("Pi gets the last login at once, and requests wait for the new answer", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-login-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = join(root, "claude");
  const answer = join(root, "answer.json");
  await writeFile(command, `#!/bin/sh\nsleep 0.3\ncat "${answer}"\n`, { mode: 0o755 });
  const env = { ...process.env, PI_CLAUDE_CODE_COMMAND: command, XDG_CACHE_HOME: join(root, "cache") };
  const login = { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", email: "someone@example.com" };
  const timed = async () => {
    const start = performance.now();
    return { status: await lastClaudeStatus(env), ms: performance.now() - start };
  };

  await writeFile(answer, JSON.stringify(login));
  const first = await timed();
  assert.equal(first.status.subscription, true);
  assert.ok(first.ms >= 250, "nothing is known on the first start");
  const folder = join(root, "cache", "pi-claude-code");
  const [file] = await readdir(folder);
  const saved = JSON.parse(await readFile(join(folder, file!), "utf8")) as Record<string, unknown>;
  assert.equal(saved.plan, "max");
  assert.equal(saved.authMethod, "claude.ai");
  assert.equal(typeof saved.account, "string");
  assert.ok((saved.account as string).length === 64, "account is a non-PII SHA-256 hash");
  assert.equal((await stat(join(folder, file!))).mode & 0o777, 0o600);

  await writeFile(answer, JSON.stringify({ loggedIn: false }));
  const second = await timed();
  assert.equal(second.status.plan, "max");
  assert.ok(second.ms < 250, "the last login is there at once");
  // Joins the check that is running, which knows about the logout.
  assert.equal((await getClaudeStatus(env)).loggedIn, false);
  assert.deepEqual(await readdir(folder), []);
  await assert.rejects(readyClaudeCommand(env), new RegExp(LOGIN_HINT.slice(0, 40), "u"));
  assert.equal((await timed()).status.loggedIn, false);
});
