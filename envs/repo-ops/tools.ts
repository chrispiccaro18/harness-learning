// Tool definitions and executor onto `envs/repo-ops/` workspaces.
//
// Exposes separate `REPO_READ_TOOLS` and `REPO_WRITE_TOOLS` arrays so harnesses
// can cleanly test read-only plan mode vs. direct-edit, protected-path hooks,
// and exact-match edits (`edit_file`) vs. file rewrites (`write_file`).

import type Anthropic from "@anthropic-ai/sdk";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { listWorkspaceFiles, type RepoWorkspace, safeRepoPath, workspaceChangedFiles } from "./world.ts";

export const REPO_READ_TOOLS: Anthropic.Tool[] = [
  {
    name: "list_files",
    description: "List all files in the repository workspace.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "read_file",
    description: "Read a file by repo-relative path.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string", description: "Repo-relative file path (e.g. src/discounts.mjs)." } },
      required: ["path"],
    },
  },
  {
    name: "search_code",
    description: "Case-insensitive substring search across all workspace files, returning path:line matches.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "Substring to search for." } },
      required: ["query"],
    },
  },
  {
    name: "run_smoke_tests",
    description: "Run the repository's baseline smoke test (`node tests/smoke.mjs`).",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "changed_files",
    description: "List files modified relative to the initial workspace snapshot.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
];

export const REPO_WRITE_TOOLS: Anthropic.Tool[] = [
  {
    name: "edit_file",
    description: "Replace an exact unique substring in a workspace file.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative file path." },
        target: { type: "string", description: "Exact existing text to replace (must occur once)." },
        replacement: { type: "string", description: "Replacement text." },
      },
      required: ["path", "target", "replacement"],
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a workspace file with full contents.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative file path." },
        content: { type: "string", description: "Full file contents." },
      },
      required: ["path", "content"],
    },
  },
];

export const REPO_ALL_TOOLS: Anthropic.Tool[] = [...REPO_READ_TOOLS, ...REPO_WRITE_TOOLS];

export type RepoExecutorOptions = {
  /** Reject writes to these repo-relative paths. */
  protectedPaths?: readonly string[];
  /** When true, reject all write tools (read-only explore/plan phase). */
  readOnly?: boolean;
};

/** Create a tool executor bound to `ws`. */
export function createRepoExecutor(ws: RepoWorkspace, opts: RepoExecutorOptions = {}): Execute {
  const protectedSet = new Set(opts.protectedPaths ?? []);

  return (call) => {
    const input = (call.input ?? {}) as Record<string, unknown>;

    if (call.name === "list_files") {
      const files = listWorkspaceFiles(ws.root);
      return `${files.length} files:\n${files.join("\n")}`;
    }

    if (call.name === "read_file") {
      const rel = String(input.path ?? "");
      const full = safeRepoPath(ws.root, rel);
      if (!existsSync(full)) throw new Error(`File not found: ${rel}. Call list_files to see valid paths.`);
      const text = readFileSync(full, "utf8");
      const numbered = text.split("\n").map((line, idx) => `${idx + 1}: ${line}`).join("\n");
      return numbered;
    }

    if (call.name === "search_code") {
      const q = String(input.query ?? "").toLowerCase();
      if (!q) throw new Error("query must be non-empty.");
      const hits: string[] = [];
      for (const rel of listWorkspaceFiles(ws.root)) {
        const lines = readFileSync(safeRepoPath(ws.root, rel), "utf8").split("\n");
        lines.forEach((line, i) => {
          if (line.toLowerCase().includes(q)) hits.push(`${rel}:${i + 1}: ${line}`);
        });
      }
      return hits.length > 0 ? `${hits.length} matches:\n${hits.slice(0, 60).join("\n")}` : `0 matches for "${input.query}".`;
    }

    if (call.name === "run_smoke_tests") {
      try {
        const out = execFileSync(process.execPath, ["tests/smoke.mjs"], {
          cwd: ws.root,
          encoding: "utf8",
          timeout: 5_000,
          stdio: ["ignore", "pipe", "pipe"],
        });
        return out.trim() || "smoke: ok";
      } catch (err) {
        const e = err as { stderr?: string; stdout?: string; message?: string };
        throw new Error((e.stderr || e.stdout || e.message || "smoke test failed").trim());
      }
    }

    if (call.name === "changed_files") {
      const changed = workspaceChangedFiles(ws);
      return changed.length > 0 ? `${changed.length} changed:\n${changed.join("\n")}` : "0 changed files.";
    }

    if (call.name === "edit_file" || call.name === "write_file") {
      if (opts.readOnly) {
        throw new Error(`Tool "${call.name}" is disabled in read-only mode.`);
      }
      const rel = String(input.path ?? "").replace(/^\/+/, "");
      if (protectedSet.has(rel)) {
        throw new Error(`Write denied: "${rel}" is a protected path.`);
      }
      const full = safeRepoPath(ws.root, rel);

      if (call.name === "edit_file") {
        if (!existsSync(full)) throw new Error(`File not found: ${rel}`);
        const target = String(input.target ?? "");
        const replacement = String(input.replacement ?? "");
        if (!target) throw new Error("target must be non-empty.");
        const current = readFileSync(full, "utf8");
        const count = current.split(target).length - 1;
        if (count === 0) throw new Error(`target not found in ${rel}. Re-read the file before editing.`);
        if (count > 1) throw new Error(`target matched ${count} times in ${rel}; provide more surrounding context.`);
        writeFileSync(full, current.replace(target, replacement), "utf8");
        return `Edited ${rel} cleanly.`;
      }

      const content = String(input.content ?? "");
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content.endsWith("\n") ? content : `${content}\n`, "utf8");
      return `Wrote ${rel} (${content.length} bytes).`;
    }

    throw new Error(`Unknown tool: ${call.name}`);
  };
}
