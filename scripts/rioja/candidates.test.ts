import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deriveQueue } from "../queue.ts";
import { loadSweepCandidates } from "./candidates.ts";
import { buildLaunchPlan, loadPlanContextFromDisk } from "./templates.ts";

describe("rioja sweep candidates loader", () => {
  it("loads committed docs/sweep-candidates.json presets and every preset passes buildLaunchPlan", () => {
    const repoRoot = process.cwd();
    // Read the working tree's presets directly and ignore live docs/queue.jsonl so
    // launching all presets on origin/master does not break unrelated PRs, and edits
    // to docs/sweep-candidates.json are validated in the PR that makes them.
    const candidates = loadSweepCandidates(repoRoot, {
      gitShow: (relPath) => {
        if (relPath === "docs/queue.jsonl") return "";
        const localPath = join(repoRoot, relPath);
        return existsSync(localPath) ? readFileSync(localPath, "utf8") : null;
      },
    });
    const presets = candidates.filter((c) => c.origin === "preset");
    assert.ok(presets.length >= 1, "expected at least one committed preset in docs/sweep-candidates.json");

    // Isolate from live docs/queue.jsonl so a full (3/3) queue doesn't break preset schema validation.
    const ctx = {
      ...loadPlanContextFromDisk(repoRoot, "2026-12-08"),
      events: [],
      derived: deriveQueue([]),
    };
    for (const preset of presets) {
      const { plan, problems } = buildLaunchPlan(preset.prefill, ctx);
      assert.deepEqual(problems, [], `preset "${preset.id}" failed buildLaunchPlan: ${problems.join("; ")}`);
      assert.ok(plan);
    }
  });

  it("hides presets whose claim is already opened in docs/queue.jsonl", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rioja-cands-"));
    try {
      mkdirSync(join(tmp, "docs"), { recursive: true });
      writeFileSync(
        join(tmp, "docs", "sweep-candidates.json"),
        JSON.stringify([
          { id: "p1", title: "Already queued", params: { claim: "Duplicate claim" } },
          { id: "p2", title: "Fresh candidate", params: { claim: "Brand new claim" } },
        ]),
      );
      writeFileSync(
        join(tmp, "docs", "queue.jsonl"),
        `${JSON.stringify({
          ts: "2026-12-08",
          id: "q-001",
          event: "opened",
          source: { kind: "field", ref: "customer-ops" },
          claim: "Duplicate claim",
          expect: "e",
          falsified_if: "f",
          control: "ctl",
          budget_usd: 2,
          lands_in: ["docs/lab.md"],
          detail: "d",
          data: "field/customer-ops/compare-mixed-models.ts",
        })}\n`,
      );

      const cands = loadSweepCandidates(tmp);
      assert.deepEqual(
        cands.filter((c) => c.origin === "preset").map((c) => c.id),
        ["p2"],
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
