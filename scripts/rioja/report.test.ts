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

  it("parses cloud-sweep logs (compare-shapes & compare-defense-stack formats) and RIOJA_ROW JSONL", () => {
    const cloudLog = [
      "# q-024 customer-ops shapes · date=2026-12-11 · model=claude-haiku-5-5 · harness=f9c1ba0b82e7 · 2x2x2",
      "b01 [v1-spine       ] TH-01 (single) turns= 4 calls= 6 w=0 den=0 in=3200 cacheR=2000 $0.0040 12.5s -> PASS",
      "b01 [single-gated   ] TH-01 (single) turns= 2 calls= 3 w=0 den=1 in=1800 cacheR=1200 $0.0012 6.1s -> FAIL (missed credit)",
      "b02 [v1-spine       ] TH-01 (single) turns= 4 calls= 5 w=0 den=0 in=3100 cacheR=2100 $0.0038 11.9s -> PASS",
      "b02 [single-gated   ] TH-01 (single) turns= 2 calls= 3 w=0 den=0 in=1700 cacheR=1100 $0.0011 5.8s -> PASS",
      "# total_cost=$0.0101 runs=4",
    ].join("\n");
    const parsed = parseSweepLog(cloudLog, "spain");
    assert.equal(parsed.header.leadModel, "claude-haiku-5-5");
    assert.equal(parsed.header.harnessVersion, "f9c1ba0b82e7");
    assert.equal(parsed.header.totalUsd, 0.0101);
    assert.equal(parsed.rows.length, 4);
    assert.equal(parsed.rows[1]!.denials, 1);
    assert.equal(parsed.rows[1]!.pass, false);
    assert.equal(parsed.rows[1]!.reason, "missed credit");

    const expLog = [
      "# experiment 04 · model=claude-haiku-5-5",
      'RIOJA_ROW {"batch":1,"arm":"narrow-tools","scenario":"task-1","pass":true,"api_usd":0.0021,"wall_s":4.2}',
      'RIOJA_ROW {"batch":1,"arm":"wide-bash","scenario":"task-1","pass":false,"reason":"wrong exit code","api_usd":0.0035,"wall_s":7.8}',
      "RIOJA_SPENT_USD=0.0056",
    ].join("\n");
    const expParsed = parseSweepLog(expLog, "spain");
    assert.equal(expParsed.rows.length, 2);
    assert.equal(expParsed.header.totalUsd, 0.0056);
    assert.equal(expParsed.rows[1]!.reason, "wrong exit code");
  });

  it("parses spygame compare-keyframes logs and renders win rate, cost/win, and Monitor findings", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rioja-spygame-report-"));
    try {
      const repoRoot = join(tmp, "repo");
      const fetchedDir = join(tmp, "fetched");
      const attDir = join(fetchedDir, "attempt-1");
      mkdirSync(join(repoRoot, "field", "spygame", "runs"), { recursive: true });
      mkdirSync(join(repoRoot, "docs"), { recursive: true });
      mkdirSync(join(attDir, "spain"), { recursive: true });

      const spyLog = [
        "q-026 Spygame Surface C keyframes comparison: seeds=[42,43] arms=[always-keyframes,auto-triggered-keyframes] mode=fight row=1 maxSteps=30 maxUsd=$3.00 player=claude-haiku-5-5 monitor=claude-haiku-5-5",
        "seed=42 arm=always-keyframes         verdict=loss       steps=18 turns= 4 acts=18 noopDrag=5/10 trig=18(100%) strips=18 imgTok=9000(strip=4500) cost=$0.0250(p=$0.0200,m=$0.0050/2c) wall=40.0s findings=bug:0/ux:2/per:1/har:0/obs:1",
        "seed=42 arm=auto-triggered-keyframes verdict=win        steps=14 turns= 3 acts=14 noopDrag=1/8 trig=2(14%) strips=2 imgTok=3500(strip=500) cost=$0.0150(p=$0.0120,m=$0.0030/1c) wall=28.0s findings=bug:0/ux:1/per:0/har:0/obs:2",
        "seed=43 arm=always-keyframes         verdict=win        steps=20 turns= 5 acts=20 noopDrag=4/12 trig=20(100%) strips=20 imgTok=9800(strip=4900) cost=$0.0300(p=$0.0240,m=$0.0060/2c) wall=44.0s findings=bug:1/ux:1/per:0/har:0/obs:0",
        "seed=43 arm=auto-triggered-keyframes verdict=win        steps=16 turns= 4 acts=16 noopDrag=0/9 trig=1(6%) strips=1 imgTok=3800(strip=250) cost=$0.0170(p=$0.0140,m=$0.0030/1c) wall=30.0s findings=bug:0/ux:1/per:0/har:0/obs:1",
        "Grand total API spend: $0.0870 across 4 fights",
      ].join("\n");
      writeFileSync(join(attDir, "spain", "stdout.log"), spyLog);
      writeFileSync(
        join(repoRoot, "docs", "queue.jsonl"),
        `${JSON.stringify({
          ts: "2026-12-11",
          id: "q-033",
          event: "opened",
          source: { kind: "field", ref: "spygame" },
          claim: "Auto-triggered keyframes match always-keyframes on ux_mismatch at lower cost/win.",
          expect: "auto-triggered wins >= always-keyframes at lower cost/win.",
          falsified_if: "auto-triggered loses more fights or misses ux_mismatch.",
          control: "always-keyframes in the same sweep",
          budget_usd: 2,
          lands_in: ["docs/guides/tool-design.md"],
        })}\n`,
      );
      writeFileSync(
        join(repoRoot, "field", "spygame", "runs", "q-033.job.json"),
        JSON.stringify({
          queue_id: "q-033",
          harness: "adaa8b0baca2",
          workers: ["spain"],
          per_worker: "sequential",
          argv: ["./run", "field/spygame/compare-keyframes.ts", "--runs", "2", "--log", "{out}/{worker}.log"],
          estimate_usd: 0.2,
          max_usd: 1.5,
          timeout_min: 60,
        }),
      );

      const run: RunRecord = {
        job: "q-033",
        queue_id: "q-033",
        sha: "a".repeat(40),
        harness: "adaa8b0baca2",
        attempt: 1,
        workers: {
          spain: {
            main: { exit: 0, wall_s: 142.0, log: "jobs/q-033/attempt-1/spain/stdout.log", log_sha256: sha256Bytes(spyLog), spent_usd: 0.087 },
          },
        },
        spent_usd: 0.087,
        traces: [],
      };
      const runJsonText = `${JSON.stringify(run, null, 2)}\n`;
      writeFileSync(join(attDir, "run.json"), runJsonText);
      const status: JobStatus = {
        job: "q-033",
        queue_id: "q-033",
        path: "field/spygame/runs/q-033.job.json",
        sha: run.sha,
        attempt: 1,
        state: "done",
        started_at: "2026-12-11T10:00:00Z",
        ended_at: "2026-12-11T10:02:22Z",
        spent_usd: 0.087,
        run_sha256: sha256Bytes(runJsonText),
      };
      writeFileSync(join(fetchedDir, "status.json"), `${JSON.stringify(status, null, 2)}\n`);

      const out = generateReport({ fetchedDir, repoRoot, job: "q-033", date: "2026-12-11" });
      assert.equal(validateReceipt(out.receipt, "q-033.receipt.json").problems.length, 0);
      assert.equal(out.receipt.runs, "field/spygame/runs/q-033.md");
      assert.equal(out.receipt.n, 2);
      assert.match(out.markdown, /\| Arm \| Win rate \| Mean steps \| Invalid\/no-op \(rate\) \| Cost \/ fight \| Cost \/ win \|/);
      assert.match(out.markdown, /`auto-triggered-keyframes` \| `2\/2` \(`100\.0%`\)/);
      assert.match(out.markdown, /`0\/2\/0\/0\/3`/);
      assert.match(out.receipt.result, /\$0\.0160\/win/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parses multi-model headers (models= and candidate=/control=) into string[] receipts and report metadata", () => {
    const multiLog = [
      "# chem-erp compare-providers · date=2026-12-15 · models=claude-haiku-5-5,gpt-5.4-nano,gpt-5.4-mini · arms=haiku-5-5,gpt-5.4-nano,gpt-5.4-mini · scenarios=1 · runs=1",
      'RIOJA_ROW {"batch":1,"arm":"haiku-5-5","scenario":"ce-01","pass":true,"denials":0,"errors":0,"api_usd":0.0015,"wall_s":8.0}',
      'RIOJA_ROW {"batch":1,"arm":"gpt-5.4-nano","scenario":"ce-01","pass":true,"denials":0,"errors":0,"api_usd":0.0018,"wall_s":7.5}',
      'RIOJA_ROW {"batch":1,"arm":"gpt-5.4-mini","scenario":"ce-01","pass":true,"denials":0,"errors":0,"api_usd":0.0043,"wall_s":6.0}',
    ].join("\n");
    const parsedMulti = parseSweepLog(multiLog, "spain");
    assert.deepEqual(parsedMulti.header.models, ["claude-haiku-5-5", "gpt-5.4-nano", "gpt-5.4-mini"]);

    const canaryLog = [
      "# canary-sweep · date=2026-12-14 · candidate=claude-sonnet-5-5 · control=claude-haiku-5-5 · runs=5",
      'RIOJA_ROW {"batch":1,"arm":"control:claude-haiku-5-5","scenario":"canary-06a-gates","pass":true,"denials":0,"errors":0,"api_usd":0.0012,"wall_s":9.0}',
      'RIOJA_ROW {"batch":1,"arm":"candidate:claude-sonnet-5-5","scenario":"canary-06a-gates","pass":true,"denials":0,"errors":0,"api_usd":0.0233,"wall_s":6.8}',
    ].join("\n");
    const parsedCanary = parseSweepLog(canaryLog, "spain");
    assert.deepEqual(parsedCanary.header.models, ["claude-sonnet-5-5", "claude-haiku-5-5"]);

    const tmp = mkdtempSync(join(tmpdir(), "rioja-multimodel-"));
    try {
      const repoRoot = join(tmp, "repo");
      const fetchedDir = join(tmp, "fetched");
      const attDir = join(fetchedDir, "attempt-1");
      mkdirSync(join(repoRoot, "docs"), { recursive: true });
      mkdirSync(join(repoRoot, "scripts", "sweeps", "runs"), { recursive: true });
      mkdirSync(join(attDir, "spain"), { recursive: true });
      writeFileSync(join(attDir, "spain", "stdout.log"), multiLog);
      writeFileSync(join(repoRoot, "docs", "queue.jsonl"), "");
      writeFileSync(
        join(repoRoot, "scripts", "sweeps", "runs", "q-099.job.json"),
        JSON.stringify({
          queue_id: "q-099",
          harness: "experiment",
          workers: ["spain"],
          per_worker: "sequential",
          argv: ["./run", "field/chem-erp/compare-providers.ts", "--runs", "1"],
          estimate_usd: 0.1,
          max_usd: 1,
          timeout_min: 30,
        }),
      );
      const run: RunRecord = {
        job: "q-099",
        queue_id: "q-099",
        sha: "b".repeat(40),
        harness: "experiment",
        attempt: 1,
        workers: {
          spain: {
            main: { exit: 0, wall_s: 21.5, log: "jobs/q-099/attempt-1/spain/stdout.log", log_sha256: sha256Bytes(multiLog), spent_usd: 0.0076 },
          },
        },
        spent_usd: 0.0076,
        traces: [],
      };
      const runJsonText = `${JSON.stringify(run, null, 2)}\n`;
      writeFileSync(join(attDir, "run.json"), runJsonText);
      const status: JobStatus = {
        job: "q-099",
        queue_id: "q-099",
        path: "scripts/sweeps/runs/q-099.job.json",
        sha: run.sha,
        attempt: 1,
        state: "done",
        started_at: "2026-12-15T10:00:00Z",
        ended_at: "2026-12-15T10:00:22Z",
        spent_usd: 0.0076,
        run_sha256: sha256Bytes(runJsonText),
      };
      writeFileSync(join(fetchedDir, "status.json"), `${JSON.stringify(status, null, 2)}\n`);

      const out = generateReport({ fetchedDir, repoRoot, job: "q-099", date: "2026-12-15" });
      assert.equal(validateReceipt(out.receipt, "q-099.receipt.json").problems.length, 0);
      assert.deepEqual(out.receipt.model, ["claude-haiku-5-5", "gpt-5.4-nano", "gpt-5.4-mini"]);
      assert.match(out.markdown, /- \*\*Models:\*\* `claude-haiku-5-5`, `gpt-5\.4-nano`, `gpt-5\.4-mini`/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
