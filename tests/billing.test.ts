import assert from "node:assert/strict";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import { ALLOW_USAGE_CREDITS_ENV, describeUsageCreditsRejection, rejectingPlanLimit, resetSentence, usageCreditsAllowed } from "../src/billing.ts";
import { closeClaudeProcesses, runClaudeRequest } from "../src/claude-cli.ts";
import { normalizeError } from "../src/stream.ts";

function failedMessage(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "claude-code-stream-json",
    provider: "claude-code",
    model: "sonnet",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: 0,
  };
}

test("rewrites usage-credit rejections into non-retryable billing errors", () => {
  for (const upstream of [
    "Claude Code API error: API Error: 400 Third-party apps now draw from your extra usage, not your plan limits.",
    'Incomplete Claude Code upstream response (status 400, upstream said: You\'re out of extra usage. Add more at claude.ai/settings/usage and keep going.)',
  ]) {
    const message = normalizeError(new Error(upstream));
    assert.match(message, /^Claude Code billing:/);
    assert.ok(message.endsWith(upstream));
    // Even with transient-looking text attached, Pi must never retry a request
    // Anthropic routed to usage credits.
    assert.equal(isRetryableAssistantError(failedMessage(`${message} 429 overloaded`)), false);
  }
  assert.equal(describeUsageCreditsRejection("Claude Code API error: overloaded"), undefined);
});

test("usage credits are opt-in", () => {
  assert.equal(usageCreditsAllowed({}), false);
  assert.equal(usageCreditsAllowed({ [ALLOW_USAGE_CREDITS_ENV]: "0" }), false);
  assert.equal(usageCreditsAllowed({ [ALLOW_USAGE_CREDITS_ENV]: "false" }), false);
  assert.equal(usageCreditsAllowed({ [ALLOW_USAGE_CREDITS_ENV]: "1" }), true);
});

test("stops when Claude Code reports a request was charged to usage credits", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-code-billing-")));
  const script = join(root, "fake-claude.mjs");
  await writeFile(
    script,
    `#!/usr/bin/env node
import readline from "node:readline";
import { ask, remember } from ${JSON.stringify(new URL("./fake-claude.mjs", import.meta.url).href)};
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "max"}));
  process.exit(0);
}
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  remember(frame);
  if (frame.type !== "user") continue;
  const usage = {input_tokens: 3, output_tokens: 1};
  await ask({id: "m", role: "assistant", content: [{type: "text", text: "ok"}], stop_reason: "end_turn", usage});
  console.log(JSON.stringify({type: "rate_limit_event", rate_limit_info: {
    status: process.env.FAKE_STATUS, rateLimitType: "five_hour", isUsingOverage: process.env.FAKE_OVERAGE === "1",
    overageStatus: "allowed"
  }}));
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, usage}));
}
`,
    "utf8",
  );
  // Windows cannot execute a shebang script directly; go through a .cmd shim,
  // which also exercises the extension's cmd.exe launch path.
  const executable = process.platform === "win32" ? join(root, "fake-claude.cmd") : script;
  if (executable !== script) {
    await writeFile(executable, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  }
  await chmod(executable, 0o755);

  const request = (env: Record<string, string>) =>
    runClaudeRequest({
      model: "sonnet",
      cwd: root,
      frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } }],
      systemPrompt: "system",
      manifest: [],
      extraBody: { tools: [] },
      env: { PI_CLAUDE_CODE_COMMAND: executable, ...env },
      timeoutMs: 5_000,
    });

  try {
    const plan = await request({ FAKE_STATUS: "allowed", FAKE_OVERAGE: "0" });
    assert.equal(plan.rateLimit?.status, "allowed");
    assert.equal(plan.rateLimit?.isUsingOverage, false);

    await assert.rejects(
      request({ FAKE_STATUS: "allowed_warning", FAKE_OVERAGE: "1" }),
      (error: Error) => {
        assert.match(error.message, /^Claude Code billing: .*usage credits/);
        assert.match(error.message, new RegExp(ALLOW_USAGE_CREDITS_ENV));
        assert.equal(isRetryableAssistantError(failedMessage(error.message)), false);
        return true;
      },
    );

    const allowed = await request({
      FAKE_STATUS: "allowed_warning",
      FAKE_OVERAGE: "1",
      [ALLOW_USAGE_CREDITS_ENV]: "1",
    });
    assert.equal(allowed.rateLimit?.isUsingOverage, true);
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
});

test("shows the reset time in the local time zone, never too early", (t) => {
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const cases = [
    ["UTC", "2026-12-25T15:00:00Z", "2026-12-25 15:00 +00:00"],
    ["Asia/Kuala_Lumpur", "2026-12-25T15:00:00Z", "2026-12-25 23:00 +08:00"],
    ["Asia/Kolkata", "2026-12-25T18:30:00Z", "2026-12-26 00:00 +05:30"],
    ["America/St_Johns", "2026-12-25T15:00:00Z", "2026-12-25 11:30 -03:30"],
    // Seconds round up, also into the next day.
    ["Asia/Kuala_Lumpur", "2026-12-25T15:59:01Z", "2026-12-26 00:00 +08:00"],
    // The clocks go back at 06:00 UTC: 01:30 comes twice, and only the offset tells which.
    ["America/New_York", "2026-11-01T05:30:00Z", "2026-11-01 01:30 -04:00"],
    ["America/New_York", "2026-11-01T06:30:00Z", "2026-11-01 01:30 -05:00"],
    // Rounding up reaches the change itself.
    ["America/New_York", "2026-11-01T05:59:30Z", "2026-11-01 01:00 -05:00"],
    // They go forward at 07:00 UTC, from 02:00 to 03:00.
    ["America/New_York", "2026-03-08T06:59:30Z", "2026-03-08 03:00 -04:00"],
  ];
  for (const [timeZone, resetsAt, shown] of cases) {
    process.env.TZ = timeZone;
    const seconds = Date.parse(resetsAt!) / 1000;
    const headers = {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": String(seconds),
    };
    const limit = rejectingPlanLimit(headers, "", (seconds - 3600) * 1000);
    assert.equal(resetSentence(limit!), `Your limit resets at ${shown}.`, timeZone);
  }
});
