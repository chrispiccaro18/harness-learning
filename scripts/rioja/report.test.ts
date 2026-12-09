import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { validateReceipt } from "../queue.ts";
import { generateReport, parseSweepLog, permutationTest, type RunRecord, sha256Bytes, summarizeSweep } from "./report.ts";
import type { JobStatus } from "./store.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

describe("rioja deterministic Stage 4 report generator", () => {
  it("reproduces q-010 exact pass rates, costs, and 07e permutation p-values from committed logs", () => {
    const franceLog = readFileSync(join(ROOT, "field/customer-ops/runs/q-010-france-2026-12-07.log"), "utf8");
    const italyLog = readFileSync(join(ROOT, "field/customer-ops/runs/q-010-italy-2026-12-07.log"), "utf8");

    const f = parseSweepLog(franceLog, "france");
    const itLog = parseSweepLog(italyLog, "italy");
    assert.equal(f.rows.length, 120);
    assert.equal(itLog.rows.length, 120);
    assert.equal(f.header.harnessVersion, "b83ea8751f8b");
    assert.equal(f.header.leadModel, "claude-haiku-5-5");
    assert.equal(f.header.localModel, "gemma4:e2b-lab16k");

    const summary = summarizeSweep([...f.rows, ...itLog.rows], ["france", "italy"]);
    assert.equal(summary.batchesPerWorker, 10);
    assert.deepEqual(summary.arms, ["haiku+fts5-claims", "gemma4+fts5-prefetch", "gemma4+fts5-prefetch-structured"]);

    const byArm = new Map(summary.armStats.map((a) => [a.arm, a]));
    assert.equal(byArm.get("haiku+fts5-claims")!.passed, 79);
    assert.equal(byArm.get("gemma4+fts5-prefetch")!.passed, 71);
    assert.equal(byArm.get("gemma4+fts5-prefetch-structured")!.passed, 72);
    assert.equal(byArm.get("gemma4+fts5-prefetch-structured")!.byWorker.france!.passed, 38);
    assert.equal(byArm.get("gemma4+fts5-prefetch-structured")!.byWorker.italy!.passed, 34);

    // Per-scenario matrix on mm-01-acme-collision
    const mm01Struct = summary.matrix["mm-01-acme-collision"]!["gemma4+fts5-prefetch-structured"]!;
    const mm01Prefetch = summary.matrix["mm-01-acme-collision"]!["gemma4+fts5-prefetch"]!;
    assert.equal(mm01Struct.passed, 12);
    assert.equal(mm01Prefetch.passed, 11);
    assert.equal(mm01Struct.failureReasons["missing 9% VAT"], 8);
    assert.equal(mm01Prefetch.failureReasons["missing 9% VAT"], 9);

    // 07e permutation tests match q-010.md
    const overallCmp = summary.comparisons.find((c) => c.scope === "Overall" && c.control === "gemma4+fts5-prefetch")!;
    assert.equal(overallCmp.pooled.p, 1);
    const mm01Cmp = summary.comparisons.find((c) => c.scope === "mm-01-acme-collision" && c.control === "gemma4+fts5-prefetch")!;
    assert.equal(mm01Cmp.pooled.p, 1);
    const haikuCmp = summary.comparisons.find((c) => c.scope === "Overall" && c.control === "haiku+fts5-claims")!;
    assert.equal(haikuCmp.pooled.p.toFixed(4), "0.0340");
  });

  it("strips ANSI color escapes when parsing stdout.log", () => {
    const colored = [
      "\x1b[2mharness version b83ea8751f8b (lab-upgrade)\x1b[0m",
      "\x1b[36mSlice 3 Model Check (lead=claude-haiku-5-5, local=gemma4:e2b-lab16k, thinking=disabled): 2 arms × 1 scenarios × 1 batch(es)\x1b[0m",
      "b=1 [ctrl] sc-1 w=1/1 turns=3+3 calls=5 den=0 err=0 api=$0.0020 (lead=$0.0010 w=$0.0010) 5.0s -> \x1b[32mPASS\x1b[0m",
      "b=1 [arm1] sc-1 w=0/1 turns=3+3 calls=4 den=0 err=0 api=$0.0010 (lead=$0.0010 w=$0.0000) 4.0s -> \x1b[31mFAIL (missing VAT)\x1b[0m",
    ].join("\n");
    const parsed = parseSweepLog(colored, "france");
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[0]!.pass, true);
    assert.equal(parsed.rows[1]!.pass, false);
    assert.equal(parsed.rows[1]!.reason, "missing VAT");
  });

  it("verifies run_sha256 and log_sha256, writes report + valid receipt + logs, and rejects tampered artifacts", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rioja-report-"));
    try {
      const repoRoot = join(tmp, "repo");
      const fetchedDir = join(tmp, "fetched");
      const attDir = join(fetchedDir, "attempt-1");
      mkdirSync(join(repoRoot, "field", "customer-ops", "runs"), { recursive: true });
      mkdirSync(join(repoRoot, "docs"), { recursive: true });
      mkdirSync(join(attDir, "france"), { recursive: true });
      mkdirSync(join(attDir, "italy"), { recursive: true });

      const franceLog = readFileSync(join(ROOT, "field/customer-ops/runs/q-010-france-2026-12-07.log"), "utf8");
      const italyLog = readFileSync(join(ROOT, "field/customer-ops/runs/q-010-italy-2026-12-07.log"), "utf8");
      writeFileSync(join(attDir, "france", "stdout.log"), franceLog);
      writeFileSync(join(attDir, "italy", "stdout.log"), italyLog);
      writeFileSync(join(repoRoot, "field/customer-ops/runs/q-010.job.json"), readFileSync(join(ROOT, "field/customer-ops/runs/q-010.job.json")));
      writeFileSync(join(repoRoot, "docs/queue.jsonl"), readFileSync(join(ROOT, "docs/queue.jsonl")));

      const run: RunRecord = {
        job: "q-010",
        queue_id: "q-010",
        sha: "63434373c0bc8ed275dd3908e0ee3d24547c065e",
        harness: "b83ea8751f8b",
        attempt: 1,
        workers: {
          france: {
            preflight: { exit: 0, wall_s: 6.1, log: "jobs/q-010/attempt-1/france/preflight/stdout.log", log_sha256: "", spent_usd: 0.0011 },
            main: { exit: 0, wall_s: 1276.2, log: "jobs/q-010/attempt-1/france/stdout.log", log_sha256: sha256Bytes(franceLog), spent_usd: 0.2649 },
          },
          italy: {
            preflight: { exit: 0, wall_s: 5.9, log: "jobs/q-010/attempt-1/italy/preflight/stdout.log", log_sha256: "", spent_usd: 0.0011 },
            main: { exit: 0, wall_s: 1264.9, log: "jobs/q-010/attempt-1/italy/stdout.log", log_sha256: sha256Bytes(italyLog), spent_usd: 0.2600 },
          },
        },
        spent_usd: 0.5271,
        traces: [{ path: "/srv/traces/q-010/q-010/attempt-1/france/main/t1.jsonl", sha256: "a".repeat(64), bytes: 123 }],
      };
      const runJsonText = `${JSON.stringify(run, null, 2)}\n`;
      writeFileSync(join(attDir, "run.json"), runJsonText);
      const runSha = sha256Bytes(runJsonText);

      const status: JobStatus = {
        job: "q-010",
        queue_id: "q-010",
        path: "field/customer-ops/runs/q-010.job.json",
        sha: run.sha,
        attempt: 1,
        state: "done",
        started_at: "2026-12-07T18:00:00Z",
        ended_at: "2026-12-07T18:21:42Z",
        spent_usd: 0.5271,
        run_sha256: runSha,
      };
      writeFileSync(join(fetchedDir, "status.json"), `${JSON.stringify(status, null, 2)}\n`);

      const out = generateReport({ fetchedDir, repoRoot, job: "q-010", date: "2026-12-07" });
      assert.ok(existsSync(out.mdPath));
      assert.ok(existsSync(out.receiptPath));
      assert.equal(out.logPaths.length, 2);
      assert.ok(out.logPaths.every((p) => existsSync(p)));

      // Generated receipt passes validateReceipt with zero problems
      const { problems } = validateReceipt(out.receipt, "q-010.receipt.json");
      assert.deepEqual(problems, []);
      assert.equal(out.receipt.sweep?.run_sha256, runSha);
      assert.equal(out.receipt.spent_usd, 0.5271);
      assert.equal(out.receipt.n, 10);
      assert.match(out.markdown, /`72\/80` \(`90\.0%`\)/);
      assert.match(out.markdown, /`71\/80` \(`88\.8%`\)/);
      assert.match(out.markdown, /`79\/80` \(`98\.8%`\)/);

      // Summary & Takeaway + Conclusion & Further Tests sections
      assert.match(out.markdown, /^## Summary & Takeaway$/m);
      assert.match(out.markdown, /- \*\*Headline:\*\* `gemma4\+fts5-prefetch-checked`|`gemma4\+fts5-prefetch-structured`/);
      assert.match(out.markdown, /- \*\*Pre-registered bar \(`q-010`\):\*\*/);
      assert.match(out.markdown, /- \*\*Top failure modes \(`gemma4\+fts5-prefetch-structured`\):\*\* `mm-01-acme-collision` \(8× missing 9% VAT\)/);
      assert.match(out.markdown, /^## Conclusion & Further Tests$/m);
      assert.match(out.markdown, /- \*\*Tradeoff vs\. `gemma4\+fts5-prefetch`:\*\*/);
      assert.match(out.markdown, /- \*\*Tradeoff vs\. `haiku\+fts5-claims`:\*\*/);
      assert.match(out.markdown, /- \*\*Evidence bar:\*\* `n = 10` batches\/worker .* meets the `n = 10` confirmation bar/);
      assert.match(out.markdown, /Inspect archived traces under `\/srv\/traces\/q-010\/q-010\/attempt-1\/`/);

      // Tampering with worker stdout.log fails SHA-256 verification
      writeFileSync(join(attDir, "france", "stdout.log"), `${franceLog}\ntampered\n`);
      assert.throws(() => generateReport({ fetchedDir, repoRoot, job: "q-010", write: false }), /stdout\.log SHA-256 mismatch/);

      // Tampering with run.json fails run_sha256 verification
      writeFileSync(join(attDir, "france", "stdout.log"), franceLog);
      writeFileSync(join(attDir, "run.json"), `${runJsonText}\n`);
      assert.throws(() => generateReport({ fetchedDir, repoRoot, job: "q-010", write: false }), /run\.json SHA-256 mismatch/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("permutationTest is deterministic and separates extreme pass-rate gaps", () => {
    const a = permutationTest(Array(20).fill(false), Array(20).fill(true));
    const b = permutationTest(Array(20).fill(false), Array(20).fill(true));
    assert.deepEqual(a, b);
    assert.equal(a.observed, 1);
    assert.equal(a.p, 0);
  });
});
