import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadModule } from "../src/load-module.ts";

// The loader Pi runs extensions with, not the one of these tests.
const { createJiti } = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"))("jiti");

test("overlapping lazy imports get finished modules from Pi's loader", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-claude-code-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // `shared` is still loading when the second import asks for it.
  await writeFile(join(directory, "slow.ts"), "await new Promise((done) => setTimeout(done, 50));\nexport const value = 42;\n");
  await writeFile(join(directory, "shared.ts"), 'import { value } from "./slow.ts";\nexport function read() { return value; }\n');
  await writeFile(
    join(directory, "main.ts"),
    `import { loadModule } from ${JSON.stringify(fileURLToPath(new URL("../src/load-module.ts", import.meta.url)))};
const read = async (load) => (await load()).read();
export const plain = () => Promise.allSettled([1, 2].map(() => read(() => import("./shared.ts"))));
export const queued = () => Promise.allSettled([1, 2].map(() => read(() => loadModule(() => import("./shared.ts")))));
`,
  );
  const load = () => createJiti(import.meta.url, { moduleCache: false, fsCache: false }).import(join(directory, "main.ts"));
  const statuses = (results: PromiseSettledResult<unknown>[]) => results.map(({ status }) => status);

  // If this one passes too, jiti was fixed and the queue can go.
  assert.deepEqual(statuses(await (await load()).plain()), ["fulfilled", "rejected"]);
  assert.deepEqual(await (await load()).queued(), [
    { status: "fulfilled", value: 42 },
    { status: "fulfilled", value: 42 },
  ]);
});

test("a failed import doesn't hold up the next one", async () => {
  await assert.rejects(loadModule(() => Promise.reject(new Error("broken"))), /broken/u);
  assert.equal(await loadModule(async () => "next"), "next");
});

test("every lazy import of the extension goes through the queue", async () => {
  const source = new URL("../src/", import.meta.url);
  const direct: string[] = [];
  for (const path of await readdir(source, { recursive: true })) {
    if (!path.endsWith(".ts") || path.endsWith("load-module.ts")) continue;
    const lines = (await readFile(new URL(path, source), "utf8")).split("\n");
    lines.forEach((line, index) => {
      const rest = line.replaceAll("loadModule(() => import(", "").replaceAll(/typeof import\(/gu, "");
      if (/\bimport\("\.{1,2}\//u.test(rest)) direct.push(`${path}:${index + 1}`);
    });
  }
  assert.deepEqual(direct, []);
});
