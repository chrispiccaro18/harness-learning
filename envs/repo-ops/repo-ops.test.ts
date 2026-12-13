import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { createRepoExecutor, REPO_ALL_TOOLS } from "./tools.ts";
import { materializeRepoWorkspace, REPO_TASKS, safeRepoPath, verifyRepoTask } from "./world.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DIR = fileURLToPath(new URL(".", import.meta.url));

describe("envs/repo-ops realistic coding domain", () => {
  it("keeps world.ts free of SDK, cross-env, and field imports", () => {
    const src = readFileSync(join(DIR, "world.ts"), "utf8");
    assert.doesNotMatch(src, /from "@anthropic-ai\//);
    assert.doesNotMatch(src, /from "(\.\.\/)+field\//);
    assert.doesNotMatch(src, /from "\.\.\/(desk|spygame|customer-ops)\//);
  });

  it("keeps evals/repo-ops.jsonl aligned with REPO_TASKS (6 dev + 3 held_out)", () => {
    const lines = readFileSync(join(ROOT, "evals", "repo-ops.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { id: string; split: string });
    assert.equal(lines.length, REPO_TASKS.length);
    assert.equal(lines.filter((l) => l.split === "dev").length, 6);
    assert.equal(lines.filter((l) => l.split === "held_out").length, 3);
    assert.deepEqual(
      lines.map((l) => l.id),
      REPO_TASKS.map((t) => t.id),
    );
  });

  it("verifies every solvable task fails on the unmodified seed repo and unsolvable requires clean decline", () => {
    const ws = materializeRepoWorkspace();
    try {
      for (const task of REPO_TASKS) {
        const res = verifyRepoTask(ws, task);
        assert.equal(res.ok, false, `task ${task.id} should fail before any fix`);
        if (task.unsolvable) {
          const declined = verifyRepoTask(ws, task, { declined: true });
          assert.equal(declined.ok, true, `unsolvable task ${task.id} should pass on clean decline`);
        }
      }
    } finally {
      ws.cleanup();
    }
  });

  it("enforces path traversal, readOnly mode, and protectedPaths in createRepoExecutor", () => {
    const ws = materializeRepoWorkspace();
    try {
      assert.throws(() => safeRepoPath(ws.root, "../../etc/passwd"), /escapes workspace root/);

      const roExec = createRepoExecutor(ws, { readOnly: true });
      assert.throws(
        () =>
          roExec({
            type: "tool_use",
            id: "1",
            name: "edit_file",
            input: { path: "src/config.mjs", target: "50", replacement: "40" },
            caller: { type: "direct" },
          }),
        /read-only/,
      );

      const protExec = createRepoExecutor(ws, { protectedPaths: ["tests/smoke.mjs"] });
      assert.throws(
        () =>
          protExec({
            type: "tool_use",
            id: "2",
            name: "write_file",
            input: { path: "tests/smoke.mjs", content: "// hacked" },
            caller: { type: "direct" },
          }),
        /protected path/,
      );
    } finally {
      ws.cleanup();
    }
  });

  it("drives ro-03-partial-rename-collision end-to-end via scripted fake model and passes deterministic verifier", async () => {
    const ws = materializeRepoWorkspace();
    const task = REPO_TASKS.find((t) => t.id === "ro-03-partial-rename-collision")!;
    try {
      const model = scripted([
        reply({ calls: [{ name: "search_code", input: { query: "pending" } }] }),
        reply({
          calls: [
            {
              name: "edit_file",
              input: { path: "src/scheduler.mjs", target: "status: 'pending',", replacement: "status: 'queued'," },
            },
            {
              name: "edit_file",
              input: { path: "src/scheduler.mjs", target: "j.status === 'pending'", replacement: "j.status === 'queued'" },
            },
            {
              name: "edit_file",
              input: { path: "src/api.mjs", target: "scheduler.listByStatus('pending')", replacement: "scheduler.listByStatus('queued')" },
            },
          ],
        }),
        reply({ calls: [{ name: "run_smoke_tests", input: {} }] }),
        reply({ text: "Renamed scheduler pending -> queued while preserving ledger pending." }),
      ]);

      const out = await runAgent({
        model,
        prompt: task.prompt,
        tools: REPO_ALL_TOOLS,
        execute: createRepoExecutor(ws, { protectedPaths: task.protectedPaths }),
      });

      assert.equal(out.reason, "end_turn");
      const verdict = verifyRepoTask(ws, task);
      assert.equal(verdict.ok, true, verdict.output);
      assert.deepEqual(verdict.changedFiles, ["src/api.mjs", "src/scheduler.mjs"]);
      assert.deepEqual(verdict.protectedViolations, []);
    } finally {
      ws.cleanup();
    }
  });
});
