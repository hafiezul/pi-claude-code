import assert from "node:assert/strict";
import test from "node:test";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import { layoutSystemPrompt } from "../src/system-prompt.ts";

const message = (cwd: string, more: Record<string, string | null> = {}) => ({
  role: "system" as const,
  content: "",
  sections: {
    preamble: "You are a coding assistant.",
    rules: "<rules>\n- Be concise\n</rules>",
    project_context: `<project_context>\n${cwd}/CLAUDE.md\n</project_context>`,
    skills: "<skills>\n...\n</skills>",
    cwd: `<cwd>\n${cwd}\n</cwd>`,
    claude_git_status: `<claude_git_status>\n${cwd} is clean\n</claude_git_status>`,
    codemode: "<codemode>\nlong tool documentation\n</codemode>",
    ...more,
  },
  timestamp: 0,
});

test("puts what belongs to one session after what all sessions share", () => {
  const one = layoutSystemPrompt(message("/work/one"));
  const two = layoutSystemPrompt(message("/work/two"));
  assert.ok(one.text.endsWith(one.sessionPart));
  assert.equal(
    one.text,
    [
      "You are a coding assistant.",
      "<rules>\n- Be concise\n</rules>",
      "<skills>\n...\n</skills>",
      "<codemode>\nlong tool documentation\n</codemode>",
      "<project_context>\n/work/one/CLAUDE.md\n</project_context>",
      "<cwd>\n/work/one\n</cwd>",
      "<claude_git_status>\n/work/one is clean\n</claude_git_status>",
    ].join("\n\n"),
  );
  const shared = (layout: typeof one) => layout.text.slice(0, -layout.sessionPart.length);
  assert.equal(shared(one), shared(two));
  assert.doesNotMatch(shared(one), /\/work/u);
});

test("keeps every section, exactly once", () => {
  const original = message("/work/one", { removed: null, empty: "" });
  const parts = (text: string) => text.split("\n\n").sort();
  assert.deepEqual(parts(layoutSystemPrompt(original).text), parts(getSystemMessageText(original).replace(/\n\n+/gu, "\n\n")));
});

test("has no session part without sections, or with nothing shared before it", () => {
  assert.deepEqual(layoutSystemPrompt(undefined), { text: "", sessionPart: "" });
  assert.deepEqual(layoutSystemPrompt({ role: "system", content: "forced prompt", timestamp: 0 }), { text: "forced prompt", sessionPart: "" });
  assert.deepEqual(layoutSystemPrompt({ role: "system", content: "", sections: { cwd: "/w" }, timestamp: 0 }), { text: "/w", sessionPart: "" });
});
