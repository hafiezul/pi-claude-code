import vm from "node:vm";

/**
 * A workflow script, as Claude Code's workflow-authoring reference describes it: plain
 * JavaScript that begins with a literal `meta` and then calls agent(), pipeline(),
 * parallel(), phase(), log() and workflow(). This file reads and runs scripts; what
 * agent() does is up to workflow.ts.
 */

export interface WorkflowMeta {
  name: string;
  description: string;
  phases?: unknown;
}

export interface WorkflowScript {
  meta: WorkflowMeta;
  /** The script with `export` blanked out, so every line and column stays where it was. */
  body: string;
}

/** Why a script can't run, in Claude Code's words. */
export class WorkflowScriptError extends Error {
  /** Set for a script that is valid but can't be resumed. */
  readonly nondeterministic: boolean;
  constructor(message: string, nondeterministic = false) {
    super(message);
    this.nondeterministic = nondeterministic;
  }
}

const META_FIRST = "`export const meta = { name, description, phases }` must be the FIRST statement in the script";
const WRAPPER = "(async () => {";
const LEADING = /^(?:\s|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/u;

function literalError(what: string): WorkflowScriptError {
  return new WorkflowScriptError(`meta must be a pure literal: ${what}`);
}

/** Reads the literal that starts at `at`: strings, numbers, booleans, null, arrays and plain objects. */
function readLiteral(source: string, at: number): { value: unknown; end: number } {
  let position = at;
  const skip = () => {
    position += LEADING.exec(source.slice(position))![0].length;
  };
  const eat = (character: string) => {
    skip();
    if (source[position] !== character) return false;
    position += 1;
    return true;
  };
  const text = (quote: string): string => {
    const start = position;
    position += 1;
    while (position < source.length && source[position] !== quote) {
      if (quote === "`" && source.startsWith("${", position)) throw literalError("template interpolation not allowed in meta");
      position += source[position] === "\\" ? 2 : 1;
    }
    position += 1;
    // A string literal alone: evaluating it runs nothing.
    return String(vm.runInNewContext(source.slice(start, position)));
  };
  const value = (): unknown => {
    skip();
    const character = source[position] ?? "";
    if (character === "'" || character === '"' || character === "`") return text(character);
    if (eat("{")) {
      const object: Record<string, unknown> = {};
      while (!eat("}")) {
        skip();
        const first = source[position] ?? "";
        const name = /^(?:[\p{L}_$][\p{L}\p{N}_$]*|\d+)/u.exec(source.slice(position))?.[0];
        let key: string;
        if (first === "'" || first === '"') key = text(first);
        else if (name) {
          key = name;
          position += name.length;
        } else throw literalError("only plain properties allowed in meta");
        // Shorthand, methods, getters, spreads and computed keys all lack the colon here.
        if (!eat(":")) throw literalError("only plain properties allowed in meta");
        Object.defineProperty(object, key, { value: value(), enumerable: true, configurable: true, writable: true });
        if (!eat(",") && source[position] !== "}") throw literalError("only plain properties allowed in meta");
      }
      return object;
    }
    if (eat("[")) {
      const items: unknown[] = [];
      while (!eat("]")) {
        items.push(value());
        if (!eat(",") && source[position] !== "]") throw literalError("only plain values allowed in meta");
      }
      return items;
    }
    const number = /^-?(?:\d[\d_]*\.?\d*|\.\d+)(?:e[+-]?\d+)?/iu.exec(source.slice(position))?.[0];
    if (number) {
      position += number.length;
      return Number(number.replaceAll("_", ""));
    }
    const word = /^[\p{L}_$][\p{L}\p{N}_$]*/u.exec(source.slice(position))?.[0];
    if (word) {
      position += word.length;
      if (word === "true" || word === "false") return word === "true";
      if (word === "null") return null;
      skip();
      const next = source[position];
      const type = word === "new" ? "NewExpression" : next === "(" ? "CallExpression" : next === "." || next === "[" ? "MemberExpression" : "Identifier";
      throw literalError(`non-literal node type in meta: ${type}`);
    }
    throw literalError("only plain values allowed in meta");
  };
  const result = value();
  return { value: result, end: position };
}

/** The script without the contents of its strings and comments; code inside `${}` stays. */
function codeOnly(source: string): string {
  let out = "";
  let position = 0;
  /** Brace depth at which each open template expression ends. */
  const templates: number[] = [];
  let depth = 0;
  const template = () => {
    while (position < source.length) {
      if (source[position] === "\\") position += 2;
      else if (source[position] === "`") {
        position += 1;
        return;
      } else if (source.startsWith("${", position)) {
        position += 2;
        templates.push(depth);
        depth += 1;
        out += " ";
        return;
      } else position += 1;
    }
  };
  while (position < source.length) {
    const character = source[position]!;
    if (source.startsWith("//", position)) {
      const end = source.indexOf("\n", position);
      position = end < 0 ? source.length : end;
    } else if (source.startsWith("/*", position)) {
      const end = source.indexOf("*/", position + 2);
      position = end < 0 ? source.length : end + 2;
      out += " ";
    } else if (character === "'" || character === '"') {
      position += 1;
      while (position < source.length && source[position] !== character && source[position] !== "\n") position += source[position] === "\\" ? 2 : 1;
      position += 1;
      out += '""';
    } else if (character === "`") {
      position += 1;
      template();
    } else {
      position += 1;
      if (character === "{") depth += 1;
      if (character === "}") {
        depth -= 1;
        if (templates.at(-1) === depth) {
          templates.pop();
          template();
          continue;
        }
      }
      out += character;
    }
  }
  return out;
}

/** A syntax error with the line it is on, in the form Claude Code gives it. */
function syntaxError(error: unknown): WorkflowScriptError {
  const { message, stack = "" } = error as Error;
  const [head = "", line = "", caret = ""] = stack.split("\n");
  const row = /:(\d+)$/u.exec(head)?.[1];
  // Claude Code's parser has one message for a token that doesn't fit; Node words each case.
  const what = /^(?:Unexpected|missing|Missing)\b/u.test(message) ? "Unexpected token" : message;
  let where = "";
  if (row && /^\s*\^+/u.test(caret)) {
    const shift = row === "1" ? WRAPPER.length : 0;
    // For a missing initializer Node points at the name, Claude Code at what follows it.
    const at = message.startsWith("Missing initializer") ? caret.lastIndexOf("^") + 1 : caret.indexOf("^");
    const column = Math.max(0, at - shift);
    where = ` (${row}:${column})\n\n${line.slice(shift)}\n${" ".repeat(column)}^`;
  }
  return new WorkflowScriptError(
    `Script parse error: ${what}${where}\n\nWorkflow scripts must be plain JavaScript — common causes are TypeScript syntax (type annotations, interfaces, generics) and broken string quoting or escaping.`,
  );
}

/** Check a script and read its `meta`. Throws a WorkflowScriptError. */
export function parseWorkflowScript(source: string): WorkflowScript {
  const lead = LEADING.exec(source)![0].length;
  const opening = /^export(\s+const\s+meta\s*=\s*)/u.exec(source.slice(lead));
  if (!opening) throw new WorkflowScriptError(META_FIRST);
  const body = `${source.slice(0, lead)}      ${source.slice(lead + "export".length)}`;
  try {
    new vm.Script(`${WRAPPER}${body}\n})`, { filename: "workflow.js" });
  } catch (error) {
    throw syntaxError(error);
  }
  const { value } = readLiteral(source, lead + opening[0].length);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new WorkflowScriptError(META_FIRST);
  const meta = value as Record<string, unknown>;
  for (const key of ["name", "description"]) {
    if (typeof meta[key] !== "string" || !(meta[key] as string).trim()) throw new WorkflowScriptError(`meta.${key} must be a non-empty string`);
  }
  if (/\bDate\s*\.\s*now\s*\(|\bMath\s*\.\s*random\s*\(|\bnew\s+Date\s*(?:\(\s*\)|(?![\s(.\w$]))/u.test(codeOnly(source))) {
    throw new WorkflowScriptError(
      "Workflow scripts must be deterministic: Date.now()/Math.random()/new Date() are unavailable (breaks resume). Stamp results after the workflow returns, or pass timestamps via args.",
      true,
    );
  }
  return { meta: meta as unknown as WorkflowMeta, body };
}

/** One agent() or workflow() call of a script, as its worker posts it. */
export interface ScriptAgentCall {
  prompt: string;
  /** Where in the script's structure the call is: the same in every run of the same script. */
  at: string;
  phase?: string;
  options: Record<string, unknown>;
}

/** What a worker posts. Values cross as JSON. */
export type ScriptMessage =
  | { type: "agent"; id: number; json: string }
  | { type: "workflow"; id: number; json: string }
  | { type: "phase"; title: string }
  | { type: "log"; text: string }
  | { type: "failure"; text: string }
  | { type: "done"; json?: string }
  | { type: "failed"; text: string };

export interface ScriptInput {
  body: string;
  args?: string;
  /** Output tokens this turn has used already. */
  spent: number;
}

/**
 * The global scope a script gets, evaluated inside its own context, so everything the script
 * can reach belongs to that context and not to Node. `host` stays in this closure.
 */
const PRELUDE = String.raw`(function (host, child, args, scope) {
  "use strict";
  const plain = new WeakSet();
  /** An error about how a function was called: where in this file it was thrown helps nobody. */
  const usage = (error) => (plain.add(error), error);
  const MAX_ITEMS = 4096;
  const checkLength = (items) => {
    if (items.length > MAX_ITEMS) throw usage(new Error("array length " + items.length + " exceeds the maximum of " + MAX_ITEMS + " supported across the workflow VM boundary"));
  };
  const request = (type, payload) =>
    new Promise((resolve, reject) => {
      host.request(
        type,
        JSON.stringify(payload),
        (json) => resolve(json === undefined ? undefined : JSON.parse(json)),
        (name, message, keepStack) => {
          const error = new Error(message);
          error.name = name;
          reject(keepStack ? error : usage(error));
        },
      );
    });

  let phaseTitle = child === undefined ? undefined : "▸ " + child;
  const describe = (error) => {
    if (error === null || typeof error !== "object") return "Error: " + String(error);
    const name = typeof error.name === "string" ? error.name : "Error";
    const message = typeof error.message === "string" ? error.message : "";
    const head = message ? name + ": " + message : name;
    if (plain.has(error) || typeof error.stack !== "string") return head;
    const frames = error.stack.split("\n").filter((line) => /^\s+at .*workflow\.js:\d+/.test(line));
    return [head, ...frames.map((line) => "    " + line.trim())].join("\n");
  };
  const reason = (error) => (error !== null && typeof error === "object" && typeof error.message === "string" ? error.message : String(error));

  const agent = async (prompt, options) => {
    const { label, phase, schema, model, effort, isolation, agentType, stallMs } = options !== null && typeof options === "object" ? options : {};
    return request("agent", { prompt: String(prompt), at: scope.next(), phase: phase ?? phaseTitle, options: { label, schema, model, effort, isolation, agentType, stallMs } });
  };
  /** Runs each task by itself; one that throws becomes null, and the workflow's report names it. */
  const settle = (kind, tasks) => {
    const base = scope.next();
    return Promise.all(
      tasks.map((task, index) =>
        scope.within(base + "#" + index, async () => {
          try {
            return await task();
          } catch (error) {
            host.failure(kind + "[" + index + "] failed: " + reason(error));
            return null;
          }
        }),
      ),
    );
  };
  const parallel = async (tasks) => {
    if (!Array.isArray(tasks)) throw usage(new TypeError("parallel() expects an array of functions"));
    checkLength(tasks);
    if (tasks.some((task) => typeof task !== "function")) {
      throw usage(new TypeError("parallel() expects an array of functions, not promises. Wrap each call: () => agent(...)"));
    }
    return settle("parallel", tasks);
  };
  const pipeline = async (items, ...stages) => {
    if (!Array.isArray(items)) throw usage(new TypeError("pipeline() expects an array as the first argument"));
    checkLength(items);
    if (stages.some((stage) => typeof stage !== "function")) {
      throw usage(new TypeError("pipeline() stages must be functions: pipeline(items, item => ..., result => ...)"));
    }
    const run = async (item, index) => {
      let value = item;
      for (const stage of stages) value = await stage(value, item, index);
      return value;
    };
    return settle("pipeline", Array.from(items, (item, index) => () => run(item, index)));
  };
  const workflow = async (reference, input) => {
    if (child !== undefined) {
      throw new Error("workflow() cannot be called from within a child workflow — nesting is limited to one level. Inline the inner script or call its agents directly.");
    }
    const at = scope.next();
    const { body, name } = await request("workflow", typeof reference === "string" ? { name: reference } : { scriptPath: String(reference?.scriptPath) });
    const json = await new Promise((resolve, reject) => {
      const failed = (text) => {
        host.failure("▸ " + name + ": " + text);
        const error = new Error(text.replace(/^Error: /, ""));
        reject(usage(error));
      };
      scope.within(at, () => host.start(body, name, input === undefined ? undefined : JSON.stringify(input), resolve, failed));
    });
    return json === undefined ? undefined : JSON.parse(json);
  };

  const words = (values) => values.map((value) => (typeof value === "string" ? value : (JSON.stringify(value) ?? String(value)))).join(" ");
  const log = (...values) => host.log(words(values));
  const define = (name, value) => Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
  define("agent", agent);
  define("parallel", parallel);
  define("pipeline", pipeline);
  define("workflow", workflow);
  define("phase", (title) => {
    phaseTitle = String(title);
    host.phase(phaseTitle);
  });
  define("log", log);
  define("console", { log, info: log, warn: log, error: log, debug: log });
  define("args", args === undefined ? undefined : JSON.parse(args));
  define("budget", { total: null, spent: () => host.spent(), remaining: () => Infinity });
  define("setTimeout", (callback, delay, ...rest) => host.setTimeout(() => callback(...rest), Number(delay) || 0));
  define("clearTimeout", (id) => host.clearTimeout(id));

  // A resumed run repeats the script, so nothing in it may differ from one run to the next.
  const RealDate = Date;
  const now = () => {
    throw new Error("Date.now() / new Date() are unavailable in workflow scripts (breaks resume). Stamp results after the workflow returns, or pass timestamps via args.");
  };
  function WorkflowDate(...values) {
    if (!new.target || !values.length) now();
    return Reflect.construct(RealDate, values, new.target);
  }
  WorkflowDate.prototype = RealDate.prototype;
  WorkflowDate.prototype.constructor = WorkflowDate;
  WorkflowDate.parse = RealDate.parse;
  WorkflowDate.UTC = RealDate.UTC;
  WorkflowDate.now = now;
  define("Date", WorkflowDate);
  Math.random = () => {
    throw new Error("Math.random() is unavailable in workflow scripts (breaks resume). For N independent samples, include the index in the agent label or prompt.");
  };

  return async (main, done, failed) => {
    try {
      const result = await main();
      if (typeof result === "function") throw usage(new Error("workflow result cannot be a function"));
      let json;
      try {
        json = JSON.stringify(result);
      } catch {
        throw usage(new TypeError("JSON.stringify cannot serialize cyclic structures."));
      }
      done(json);
    } catch (error) {
      failed(describe(error));
    }
  };
})`;

/** Runs in a worker thread, so a script that never yields can still be stopped and Pi stays responsive. */
const WORKER = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { AsyncLocalStorage } = require("node:async_hooks");
const vm = require("node:vm");
const { prelude, wrapper, body, args } = workerData;
let { spent } = workerData;
const places = new AsyncLocalStorage();
const pending = new Map();
const timers = new Map();
let ids = 0;
// A promise the script dropped is no reason to end the run.
process.on("unhandledRejection", () => {});
parentPort.on("message", (message) => {
  spent = message.spent;
  const waiting = pending.get(message.id);
  pending.delete(message.id);
  if (!waiting) return;
  if (message.error) waiting.reject(message.error.name, message.error.message, message.error.keepStack);
  else waiting.resolve(message.json);
});
const scope = {
  next: () => {
    const place = places.getStore();
    return place.path + "." + place.count++;
  },
  within: (path, run) => places.run({ path, count: 0 }, run),
};
const start = (source, child, input, done, failed) => {
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const host = {
    request: (type, json, resolve, reject) => {
      const id = ++ids;
      pending.set(id, { resolve, reject });
      parentPort.postMessage({ type, id, json });
    },
    start,
    phase: (title) => parentPort.postMessage({ type: "phase", title }),
    log: (text) => parentPort.postMessage({ type: "log", text }),
    failure: (text) => parentPort.postMessage({ type: "failure", text }),
    spent: () => spent,
    setTimeout: (callback, delay) => {
      const id = ++ids;
      timers.set(id, setTimeout(() => (timers.delete(id), callback()), delay));
      return id;
    },
    clearTimeout: (id) => (clearTimeout(timers.get(id)), void timers.delete(id)),
  };
  const run = vm.runInContext(prelude, context, { filename: "workflow-runtime.js" })(host, child, input, scope);
  const main = vm.runInContext(wrapper + source + "\n})", context, { filename: "workflow.js", columnOffset: -wrapper.length });
  void run(main, done, failed);
};
scope.within("", () =>
  start(
    body,
    undefined,
    args,
    (json) => parentPort.postMessage({ type: "done", json }),
    (text) => parentPort.postMessage({ type: "failed", text }),
  ),
);
`;

export { PRELUDE as WORKFLOW_PRELUDE, WORKER as WORKFLOW_WORKER, WRAPPER as WORKFLOW_WRAPPER };
