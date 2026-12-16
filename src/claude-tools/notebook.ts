import { randomBytes } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defineTool, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveToolPath } from "./core.ts";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import { activePrimaryCwd, getSessionState } from "./state.ts";

interface IpynbCell {
  id?: string;
  cell_type: "code" | "markdown" | "raw";
  metadata: Record<string, unknown>;
  source: string | string[];
  outputs?: unknown[];
  execution_count?: number | null;
}

interface IpynbDocument {
  cells: IpynbCell[];
  metadata?: Record<string, unknown>;
  nbformat?: number;
  nbformat_minor?: number;
  [key: string]: unknown;
}

const notebookEditParameters = Type.Object(
  {
    notebook_path: Type.String({ description: "The absolute path to the Jupyter notebook file to edit (must be absolute, not relative)" }),
    cell_id: Type.Optional(
      Type.String({
        description:
          "The ID of the cell to edit. When inserting a new cell, the new cell will be inserted after the cell with this ID, or at the beginning if not specified.",
      }),
    ),
    new_source: Type.String({ description: "The new source for the cell" }),
    cell_type: Type.Optional(
      Type.Union([Type.Literal("code"), Type.Literal("markdown")], {
        description: "The type of the cell (code or markdown). Required when edit_mode is insert.",
      }),
    ),
    edit_mode: Type.Optional(
      Type.Union([Type.Literal("replace"), Type.Literal("insert"), Type.Literal("delete")], {
        description: "The type of edit to make (replace, insert, delete). Defaults to replace.",
      }),
    ),
  },
  { additionalProperties: false },
);

function splitSourceLines(source: string): string[] {
  if (source === "") return [];
  const lines = source.split("\n");
  return lines.map((line, index) => (index < lines.length - 1 ? `${line}\n` : line));
}

function findCellIndex(cells: IpynbCell[], cellId: string): number {
  const byId = cells.findIndex((cell) => cell.id === cellId);
  if (byId >= 0) return byId;
  const fallback = /^cell-(\d+)$/u.exec(cellId);
  if (fallback) {
    const idx = Number(fallback[1]);
    if (idx >= 0 && idx < cells.length) return idx;
  }
  return -1;
}

export const claudeNotebookEditTool = defineTool({
  name: "NotebookEdit",
  label: "NotebookEdit",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.NotebookEdit,
  parameters: notebookEditParameters,
  defaultActive: false,
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const cwd = activePrimaryCwd(ctx);
    const path = resolveToolPath(cwd, params.notebook_path);
    const mode = params.edit_mode ?? "replace";

    return withFileMutationQueue(path, async () => {
      signal?.throwIfAborted();
      const info = await stat(path).catch(() => undefined);
      if (!info) throw new Error(`<tool_use_error>File does not exist: ${path}</tool_use_error>`);
      if (!getSessionState(ctx).readFiles.has(resolve(path))) {
        throw new Error("<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>");
      }

      const notebook = JSON.parse(await readFile(path, "utf8")) as IpynbDocument;
      if (!Array.isArray(notebook.cells)) {
        throw new Error("<tool_use_error>Invalid Jupyter notebook: missing cells array.</tool_use_error>");
      }

      let message: string;
      if (mode === "insert") {
        if (!params.cell_type) {
          throw new Error("<tool_use_error>cell_type is required when edit_mode is insert.</tool_use_error>");
        }
        const newId = randomBytes(4).toString("hex");
        const newCell: IpynbCell =
          params.cell_type === "code"
            ? {
                id: newId,
                cell_type: "code",
                metadata: {},
                source: splitSourceLines(params.new_source),
                outputs: [],
                execution_count: null,
              }
            : {
                id: newId,
                cell_type: "markdown",
                metadata: {},
                source: splitSourceLines(params.new_source),
              };
        if (params.cell_id) {
          const index = findCellIndex(notebook.cells, params.cell_id);
          if (index < 0) throw new Error(`<tool_use_error>Cell with ID "${params.cell_id}" not found in notebook.</tool_use_error>`);
          notebook.cells.splice(index + 1, 0, newCell);
        } else {
          notebook.cells.unshift(newCell);
        }
        message = `Inserted cell ${newId} with ${params.new_source}`;
      } else if (mode === "delete") {
        if (!params.cell_id) throw new Error("<tool_use_error>cell_id is required when edit_mode is delete.</tool_use_error>");
        const index = findCellIndex(notebook.cells, params.cell_id);
        if (index < 0) throw new Error(`<tool_use_error>Cell with ID "${params.cell_id}" not found in notebook.</tool_use_error>`);
        notebook.cells.splice(index, 1);
        message = `Deleted cell ${params.cell_id}`;
      } else {
        if (!params.cell_id) throw new Error("<tool_use_error>cell_id is required when edit_mode is replace.</tool_use_error>");
        const index = findCellIndex(notebook.cells, params.cell_id);
        if (index < 0) throw new Error(`<tool_use_error>Cell with ID "${params.cell_id}" not found in notebook.</tool_use_error>`);
        const cell = notebook.cells[index]!;
        if (params.cell_type) cell.cell_type = params.cell_type;
        cell.source = splitSourceLines(params.new_source);
        if (cell.cell_type === "code") {
          cell.outputs = [];
          cell.execution_count = null;
        }
        message = `Updated cell ${params.cell_id} with ${params.new_source}`;
      }

      await writeFile(path, `${JSON.stringify(notebook, null, 1)}\n`, "utf8");
      const updated = await stat(path).catch(() => undefined);
      if (updated) {
        getSessionState(ctx).readFiles.set(resolve(path), { mtimeMs: updated.mtimeMs, size: updated.size, partial: false });
      }
      return { content: [{ type: "text", text: message }], details: undefined };
    });
  },
});
