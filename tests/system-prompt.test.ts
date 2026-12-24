import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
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

test("counts what was chosen for one session as its own", () => {
  // A project's .pi/APPEND_SYSTEM.md or a subagent's instructions, and an output style.
  const one = layoutSystemPrompt(message("/work/one", { addendum: "<addendum>\none\n</addendum>", claude_output_style: "<claude_output_style>\none\n</claude_output_style>" }));
  const two = layoutSystemPrompt(message("/work/one"));
  assert.equal(one.text.slice(0, -one.sessionPart.length), two.text.slice(0, -two.sessionPart.length));
});

test("shares the skills list unless it names the session's project", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-claude-code-skills-&-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const list = (...paths: string[]) =>
    `<skills>\n${paths.map((path) => `<location>${path.replace(/&/gu, "&amp;")}</location>`).join("\n")}\n</skills>`;
  const own = join(homedir(), ".agents/skills/mine/SKILL.md");
  const isShared = (cwd: string, ...paths: string[]) => !layoutSystemPrompt(message(cwd, { skills: list(...paths) })).sessionPart.includes("<skills>");

  for (const name of ["one", "two"]) {
    mkdirSync(join(root, name, ".git"), { recursive: true });
    mkdirSync(join(root, name, "packages/app"), { recursive: true });
  }
  const skill = join(root, "one/.agents/skills/x/SKILL.md");
  assert.equal(isShared(join(root, "one"), own), true);
  assert.equal(isShared(join(root, "one"), own, skill), false);
  // Pi also finds the skills of the repository around the working directory.
  assert.equal(isShared(join(root, "one/packages/app"), own, skill), false);
  // A folder beside the project, or one whose name only starts the same, isn't in it.
  assert.equal(isShared(join(root, "two"), own, skill), true);
  assert.equal(isShared(join(root, "one"), join(root, "one-more/SKILL.md")), true);
  // Without a repository the project is the working directory.
  mkdirSync(join(root, "plain"));
  assert.equal(isShared(join(root, "plain"), join(root, "plain/.pi/skills/x/SKILL.md")), false);
  // In the home folder the user's own skills are still everyone's.
  assert.equal(isShared(homedir(), own), true);
});

test("keeps every section, exactly once", () => {
  const original = message("/work/one", { removed: null, empty: "" });
  const parts = (text: string) => text.split("\n\n").sort();
  assert.deepEqual(parts(layoutSystemPrompt(original).text), parts(getSystemMessageText(original).replace(/\n\n+/gu, "\n\n")));
});

test("has no session part without sections, or with nothing shared before it", () => {
  assert.deepEqual(layoutSystemPrompt(undefined), { text: "", sessionPart: "", sessionBlocks: [] });
  assert.deepEqual(layoutSystemPrompt({ role: "system", content: "forced prompt", timestamp: 0 }), { text: "forced prompt", sessionPart: "", sessionBlocks: [] });
  assert.deepEqual(layoutSystemPrompt({ role: "system", content: "", sections: { cwd: "/w" }, timestamp: 0 }), { text: "/w", sessionPart: "", sessionBlocks: [] });
});

test("keeps what changes within a folder out of the block with the project's instructions", () => {
  const parent = layoutSystemPrompt(message("/work/one"));
  const child = layoutSystemPrompt(message("/work/one", { claude_git_status: "<claude_git_status>\n M a.txt\n</claude_git_status>", addendum: "<addendum>\nYou review.\n</addendum>" }));
  const outside = layoutSystemPrompt(message("/work/one", { claude_git_status: null }));
  assert.equal(parent.sessionBlocks.length, 2);
  assert.match(parent.sessionBlocks[0]!, /CLAUDE\.md/u);
  for (const layout of [parent, child, outside]) {
    assert.equal(layout.sessionBlocks[0], parent.sessionBlocks[0]);
    assert.equal(layout.sessionBlocks.join(""), layout.sessionPart);
  }
});
