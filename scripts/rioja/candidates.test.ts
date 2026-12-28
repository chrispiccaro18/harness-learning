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

  it("surfaces ready confirm-n10 presets for closed n=5 cloud screens and hides them once n=10 runs", () => {
    const tmp = mkdtempSync(join(tmpdir(), "candidates-confirm-"));
    try {
      mkdirSync(join(tmp, "docs"), { recursive: true });
      writeFileSync(join(tmp, "docs", "sweep-candidates.json"), "[]");
      const q5 = [
        JSON.stringify({
          ts: "2026-12-16",
          id: "q-057",
          event: "opened",
          source: { kind: "lab", ref: "sc-017" },
          claim: "Disprove reviewer catches more bugs.",
          expect: "Disprove catches >= 50%.",
          falsified_if: "Disprove catches <= confirm.",
          control: "writer-only",
          budget_usd: 2.5,
          lands_in: ["docs/guides/evals.md"],
          detail: "screen",
          data: "scripts/sweeps/compare-reviewer-framing.ts",
        }),
        JSON.stringify({
          ts: "2026-12-16",
          id: "q-057",
          event: "ran",
          spent_usd: 0.71,
          runs: "scripts/sweeps/runs/q-057.reviewer-framing.md",
          model: "gpt-5.4-mini",
          n: 5,
          result: "19/25 vs 15/25",
        }),
        JSON.stringify({
          ts: "2026-12-16",
          id: "q-057",
          event: "closed",
          outcome: "no-change",
          changed: ["docs/sources.jsonl"],
        }),
      ];
      writeFileSync(join(tmp, "docs", "queue.jsonl"), `${q5.join("\n")}\n`);
      const cands = loadSweepCandidates(tmp, { gitShow: (p) => (p === "docs/queue.jsonl" ? `${q5.join("\n")}\n` : null) });
      const confirms = cands.filter((c) => c.origin === "confirm-n10");
      assert.equal(confirms.length, 1);
      assert.equal(confirms[0]?.ready, true);
      assert.equal(confirms[0]?.prefill.template, "cloud-sweep");
      assert.equal(confirms[0]?.prefill.runs, 10);
      assert.equal(confirms[0]?.prefill.timeout_min, 120);

      // Fast sweeps (estimatePerBatchUsd < 0.10, e.g. arg-repair) keep the 60-min confirm timeout.
      const fastQueue = [
        JSON.stringify({
          ts: "2026-12-21",
          id: "q-062",
          event: "opened",
          source: { kind: "lab", ref: "docs/sources.jsonl#sc-023" },
          claim: "Arg repair screen",
          expect: "matches accuracy",
          falsified_if: "drops pass rate",
          control: "strict-error",
          budget_usd: 2,
          estimate_usd: 0.1,
          lands_in: ["docs/sources.jsonl"],
          data: "scripts/sweeps/compare-arg-repair.ts",
        }),
        JSON.stringify({
          ts: "2026-12-21",
          id: "q-062",
          event: "ran",
          spent_usd: 0.1,
          runs: "scripts/sweeps/runs/q-062.arg-repair.md",
          model: "claude-haiku-5-5",
          n: 5,
          result: "ok",
        }),
        JSON.stringify({
          ts: "2026-12-21",
          id: "q-062",
          event: "closed",
          outcome: "no-change",
          changed: ["docs/lab.md"],
          commit: "deadbee",
        }),
      ].join("\n");
      const fastCands = loadSweepCandidates(tmp, {
        gitShow: (p) => (p === "docs/queue.jsonl" ? `${fastQueue}\n` : null),
      });
      const fastConfirm = fastCands.find((c) => c.origin === "confirm-n10");
      assert.equal(fastConfirm?.prefill.timeout_min, 60);

      // Vision spygame sweeps get 180-min confirm timeout (n=10 vision compaction needs ~150m).
      const spyQueue = [
        JSON.stringify({
          ts: "2026-12-22",
          id: "q-049",
          event: "opened",
          source: { kind: "field", ref: "spygame" },
          claim: "Spygame compaction screen",
          expect: "cuts spend",
          falsified_if: "drops win rate",
          control: "uncompacted-images",
          budget_usd: 3,
          estimate_usd: 0.5,
          lands_in: ["field/spygame/DECISIONS.md"],
          data: "field/spygame/compare-compaction.ts",
        }),
        JSON.stringify({
          ts: "2026-12-22",
          id: "q-049",
          event: "ran",
          spent_usd: 0.5,
          runs: "field/spygame/runs/q-049.compaction.md",
          model: "claude-haiku-5-5",
          n: 5,
          result: "ok",
        }),
        JSON.stringify({
          ts: "2026-12-22",
          id: "q-049",
          event: "closed",
          outcome: "no-change",
          changed: ["docs/lab.md"],
          commit: "deadbee",
        }),
      ].join("\n");
      const spyCands = loadSweepCandidates(tmp, {
        gitShow: (p) => (p === "docs/queue.jsonl" ? `${spyQueue}\n` : null),
      });
      const spyConfirm = spyCands.find((c) => c.origin === "confirm-n10");
      assert.equal(spyConfirm?.prefill.timeout_min, 180);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("auto-links untested source claims that declare a matching CLOUD_SWEEP_SCRIPTS entry as ready: true", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rioja-cand-claim-link-"));
    try {
      const sources = [
        JSON.stringify({
          kind: "claim",
          id: "sc-025",
          claim: "Send big outputs to files or code rather than into the context.",
          from: "Manus",
          evidence: "described",
          where_to_test: "Phase 2, 04d",
          status: "untested",
        }),
        JSON.stringify({
          kind: "claim",
          id: "sc-999",
          claim: "Some unscripted claim with no sweep script yet.",
          from: "Other",
          evidence: "described",
          where_to_test: "lab",
          status: "untested",
        }),
      ].join("\n");
      const cands = loadSweepCandidates(tmp, {
        gitShow: (p) => (p === "docs/sources.jsonl" ? `${sources}\n` : null),
      });
      const sc25 = cands.find((c) => c.id === "source-claim:sc-025");
      assert.ok(sc25, "sc-025 candidate present");
      assert.equal(sc25.ready, true);
      assert.equal(sc25.prefill.template, "cloud-sweep");
      assert.equal(sc25.prefill.script, "scripts/sweeps/compare-output-spilling.ts");
      assert.equal(sc25.prefill.runs, 5);
      assert.ok(sc25.prefill.control && sc25.prefill.expect && sc25.prefill.falsified_if);

      const sc999 = cands.find((c) => c.id === "source-claim:sc-999");
      assert.ok(sc999, "sc-999 candidate present");
      assert.equal(sc999.ready, false);
      assert.equal(sc999.prefill.template, "cloud-sweep");
      assert.equal(sc999.prefill.script, undefined);

      // Dynamic reload: a newly merged entry in origin/master:docs/cloud-sweep-scripts.json
      // promotes sc-999 to ready: true without restarting the process.
      const dynamicRegistry = JSON.stringify({
        "scripts/sweeps/compare-dynamic-999.ts": {
          harnessDir: "lab",
          description: "Dynamically loaded sc-999 sweep.",
          estimatePerBatchUsd: 0.04,
          claims: ["sc-999"],
        },
      });
      const dynamicCands = loadSweepCandidates(tmp, {
        gitShow: (p) =>
          p === "docs/sources.jsonl"
            ? `${sources}\n`
            : p === "docs/cloud-sweep-scripts.json"
              ? dynamicRegistry
              : null,
      });
      const dyn999 = dynamicCands.find((c) => c.id === "source-claim:sc-999");
      assert.ok(dyn999, "dynamically registered sc-999 candidate present");
      assert.equal(dyn999.ready, true);
      assert.equal(dyn999.prefill.template, "cloud-sweep");
      assert.equal(dyn999.prefill.script, "scripts/sweeps/compare-dynamic-999.ts");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("surfaces all untested source claims (>15) with ready claims first, then newest sc-NNN first", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rioja-cand-all-untested-"));
    try {
      const rows: string[] = [];
      for (let i = 1; i <= 20; i++) {
        const id = `sc-${String(i).padStart(3, "0")}`;
        rows.push(
          JSON.stringify({
            kind: "claim",
            id,
            claim: `Untested claim number ${i}.`,
            from: "Source",
            evidence: "described",
            where_to_test: "lab",
            status: "untested",
          }),
        );
      }
      // Include a scripted claim (sc-025) to confirm ready claims stay pinned ahead of unscripted claims
      rows.push(
        JSON.stringify({
          kind: "claim",
          id: "sc-025",
          claim: "Scripted output-spilling claim.",
          from: "Manus",
          evidence: "described",
          where_to_test: "04d",
          status: "untested",
        }),
      );
      const cands = loadSweepCandidates(tmp, {
        gitShow: (p) => (p === "docs/sources.jsonl" ? `${rows.join("\n")}\n` : null),
      });
      const sourceClaims = cands.filter((c) => c.origin === "source-claim");
      assert.equal(sourceClaims.length, 21, "all 21 untested source claims should be surfaced");
      assert.equal(sourceClaims[0]!.id, "source-claim:sc-025", "ready/scripted claim should appear first");
      assert.equal(sourceClaims[0]!.ready, true);
      assert.equal(sourceClaims[1]!.id, "source-claim:sc-020", "newest unscripted claim should follow");
      assert.equal(sourceClaims[20]!.id, "source-claim:sc-001", "oldest unscripted claim should be last");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("surfaces drift-triggered canary-sweep and Watch Meta top_track_b_candidates from observatoryDir", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rioja-cand-obs-"));
    try {
      mkdirSync(join(tmp, "scratch", "drift"), { recursive: true });
      mkdirSync(join(tmp, "scratch", "meta"), { recursive: true });
      writeFileSync(
        join(tmp, "scratch", "drift", "2026-12-28.json"),
        JSON.stringify({
          generated_at: "2026-12-28T06:00:00Z",
          alerts: [{ kind: "model-drift", severity: "warn", detail: "claude-sonnet-5-6 added" }],
        }),
        "utf8",
      );
      writeFileSync(
        join(tmp, "scratch", "meta", "2026-12-28.json"),
        JSON.stringify({
          top_track_b_candidates: [
            { repo: "codex", id: "pr:#700", title: "Subagent stop-hook", promotion_reason: "Tests mid-run stop." },
          ],
        }),
        "utf8",
      );
      const cands = loadSweepCandidates(tmp, {
        gitShow: () => null,
        observatoryDir: tmp,
      });
      const canary = cands.find((c) => c.origin === "drift-canary");
      assert.ok(canary, "expected drift-canary candidate");
      assert.equal(canary.ready, true);
      assert.equal(canary.prefill.template, "canary-sweep");

      const watchMeta = cands.find((c) => c.id.startsWith("watch-meta:codex:"));
      assert.ok(watchMeta, "expected watch-meta candidate");
      assert.equal(watchMeta.origin, "watch");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
