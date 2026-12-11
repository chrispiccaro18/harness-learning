import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deriveQueue, parseQueueText } from "../queue.ts";
import {
  checkJobFiles,
  collectJobPaths,
  EXPERIMENT_HARNESS_ID,
  experimentDirFromPath,
  harnessFromPath,
  jobIdFromPath,
  jobOutputDirFromPath,
  type JobContext,
  type RiojaJob,
  validateJob,
} from "./job.ts";

const TODAY = "2026-12-06";
const SCRIPT = "field/customer-ops/compare-mixed-models.ts";
const PATH = "field/customer-ops/runs/q-009.job.json";

function opened(id: string, budget = 5): string {
  return JSON.stringify({
    ts: "2026-12-06", id, event: "opened",
    source: { kind: "field", ref: "test" },
    claim: "c", expect: "e", falsified_if: "f", control: "ctl",
    budget_usd: budget, lands_in: ["docs/lab.md"],
  });
}

function ran(id: string, spent: number): string {
  return JSON.stringify({ ts: "2026-12-06", id, event: "ran", spent_usd: spent, runs: "x.md", model: "m", n: 1, result: "r" });
}

function closed(id: string): string {
  return JSON.stringify({ ts: "2026-12-06", id, event: "closed", outcome: "no-change", changed: [] });
}

function ctx(lines: string[], over: Partial<JobContext> = {}): JobContext {
  return {
    derived: deriveQueue(parseQueueText(lines.join("\n")).events, TODAY),
    harnessVersions: new Set(["800395fc10ab"]),
    exists: (p) => p === SCRIPT,
    ...over,
  };
}

function job(over: Partial<RiojaJob> = {}): RiojaJob {
  return {
    queue_id: "q-009",
    harness: "800395fc10ab",
    workers: ["france", "italy"],
    per_worker: "sequential",
    argv: ["./run", SCRIPT, "--runs", "10", "--log", "{out}/{worker}.log"],
    preflight_argv: ["./run", SCRIPT, "--runs", "1"],
    estimate_usd: 0.6,
    max_usd: 2,
    timeout_min: 90,
    ...over,
  };
}

describe("rioja job ids and paths", () => {
  it("derives the job id from the file name", () => {
    assert.equal(jobIdFromPath(PATH), "q-009");
    assert.equal(jobIdFromPath("field/x/runs/q-009.italy-only.job.json"), "q-009.italy-only");
    assert.equal(jobIdFromPath("field/x/runs/sweep.job.json"), null);
  });

  it("only accepts field/<harness>/runs/ for harnessFromPath and experiments/<slug>/ for experimentDirFromPath", () => {
    assert.equal(harnessFromPath(PATH), "customer-ops");
    assert.equal(harnessFromPath("experiments/01-x/q-009.job.json"), null);
    assert.equal(experimentDirFromPath("experiments/01-x/q-009.job.json"), "experiments/01-x");
    assert.equal(experimentDirFromPath(PATH), null);
    assert.equal(jobOutputDirFromPath(PATH), "field/customer-ops/runs");
    assert.equal(jobOutputDirFromPath("experiments/01-x/q-009.job.json"), "experiments/01-x");
  });

  it("validates experiment job files with harness='experiment' without requiring versions.jsonl", () => {
    const expPath = "experiments/04-bash-vs-narrow/q-009.job.json";
    const expScript = "experiments/04-bash-vs-narrow/run.ts";
    const c = ctx([opened("q-009")], { harnessVersions: new Set(), exists: (p) => p === expScript });
    const ok = validateJob(
      job({ harness: EXPERIMENT_HARNESS_ID, workers: ["spain"], argv: ["./run", expScript, "--runs", "5"], preflight_argv: undefined }),
      expPath,
      c,
    );
    assert.deepEqual(ok.problems, []);
    const bad = validateJob(
      job({ harness: "deadbeef0000", workers: ["spain"], argv: ["./run", expScript, "--runs", "5"], preflight_argv: undefined }),
      expPath,
      c,
    );
    assert.match(bad.problems.join("\n"), /must set harness to "experiment"/);
  });
});

describe("validateJob", () => {
  it("accepts a well-formed job for an open item", () => {
    const { job: j, problems } = validateJob(job(), PATH, ctx([opened("q-009")]));
    assert.deepEqual(problems, []);
    assert.ok(j);
  });

  it("refuses an item the keeper hasn't opened", () => {
    const { problems } = validateJob(job(), PATH, ctx([opened("q-008")]));
    assert.match(problems.join("\n"), /q-009 isn't in docs\/queue\.jsonl/);
  });

  it("keeps a job for a closed item valid, since it's the record of what ran", () => {
    const { problems } = validateJob(job(), PATH, ctx([opened("q-009"), closed("q-009")]));
    assert.deepEqual(problems, []);
  });

  it("caps max_usd at the item's remaining budget", () => {
    const { problems } = validateJob(job({ max_usd: 2 }), PATH, ctx([opened("q-009", 5), ran("q-009", 3.5)]));
    assert.match(problems.join("\n"), /max_usd \$2 exceeds q-009's remaining budget \$1\.5/);
  });

  it("requires the file name to match queue_id exactly or with a slug", () => {
    const c = ctx([opened("q-009"), opened("q-0091")]);
    assert.match(validateJob(job({ queue_id: "q-0091" }), PATH, c).problems.join("\n"), /must start with its queue_id/);
    assert.deepEqual(validateJob(job(), "field/customer-ops/runs/q-009.italy-only.job.json", c).problems, []);
  });

  it("requires a logged harness version", () => {
    const { problems } = validateJob(job({ harness: "deadbeef0000" }), PATH, ctx([opened("q-009")]));
    assert.match(problems.join("\n"), /deadbeef0000 isn't logged/);
  });

  it("runs only repo scripts through ./run, with known placeholders", () => {
    const c = ctx([opened("q-009")]);
    assert.match(validateJob(job({ argv: ["bash", "-c", "rm -rf /"] }), PATH, c).problems.join("\n"), /argv\[0\] must be "\.\/run"/);
    assert.match(validateJob(job({ argv: ["./run", "../x.ts"] }), PATH, c).problems.join("\n"), /plain repo-relative script path/);
    assert.match(validateJob(job({ argv: ["./run", "nope.ts"] }), PATH, c).problems.join("\n"), /"nope\.ts" doesn't exist/);
    assert.match(validateJob(job({ argv: ["./run", SCRIPT, "{host}"] }), PATH, c).problems.join("\n"), /unknown placeholder \{host\}/);
    assert.match(validateJob(job({ preflight_argv: ["./run"] }), PATH, c).problems.join("\n"), /preflight_argv must be a list/);
  });

  it("checks workers, mode, money and timeout", () => {
    const c = ctx([opened("q-009")]);
    const msg = (over: Partial<RiojaJob>) => validateJob(job(over), PATH, c).problems.join("\n");
    assert.match(msg({ workers: [] }), /workers must be a non-empty list/);
    assert.match(msg({ workers: ["france", "france"] }), /must not repeat/);
    assert.match(msg({ workers: ["http://italy:11434"] }), /lowercase name/);
    assert.match(msg({ per_worker: "round-robin" as "sequential" }), /per_worker must be "sequential" or "parallel"/);
    assert.deepEqual(validateJob(job({ per_worker: "parallel" }), PATH, c).problems, []);
    assert.match(msg({ estimate_usd: 3, max_usd: 2 }), /estimate_usd exceeds max_usd/);
    assert.match(msg({ timeout_min: 0 }), /timeout_min/);
  });
});

describe("checkJobFiles", () => {
  it("finds and checks every job file under field/*/runs", () => {
    const root = mkdtempSync(join(tmpdir(), "rioja-job-"));
    try {
      const runs = join(root, "field", "customer-ops", "runs");
      mkdirSync(runs, { recursive: true });
      writeFileSync(join(root, SCRIPT), "");
      writeFileSync(join(root, "field", "customer-ops", "versions.jsonl"), `${JSON.stringify({ id: "800395fc10ab" })}\n`);
      writeFileSync(join(runs, "q-009.job.json"), JSON.stringify(job()));
      writeFileSync(join(runs, "q-009.broken.job.json"), "{");
      writeFileSync(join(runs, "q-009.receipt.json"), "{}");
      assert.deepEqual(collectJobPaths(root), [
        "field/customer-ops/runs/q-009.broken.job.json",
        "field/customer-ops/runs/q-009.job.json",
      ]);
      const problems = checkJobFiles(root, deriveQueue(parseQueueText(opened("q-009")).events, TODAY));
      assert.equal(problems.length, 1);
      assert.match(problems[0]!, /q-009\.broken\.job\.json: invalid JSON/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("allows an open queue item's already-ran job file even when max_usd equals original budget_usd", () => {
    const root = mkdtempSync(join(tmpdir(), "rioja-job-ran-"));
    try {
      const runs = join(root, "field", "customer-ops", "runs");
      mkdirSync(runs, { recursive: true });
      writeFileSync(join(root, SCRIPT), "");
      writeFileSync(join(root, "field", "customer-ops", "versions.jsonl"), `${JSON.stringify({ id: "800395fc10ab" })}\n`);
      writeFileSync(join(runs, "q-009.job.json"), JSON.stringify(job({ max_usd: 2 })));
      const ranLine = JSON.stringify({
        ts: TODAY,
        id: "q-009",
        event: "ran",
        spent_usd: 0.23,
        runs: "field/customer-ops/runs/q-009.md",
        model: "claude-haiku-5-5",
        n: 5,
        result: "ok",
        sweep: { job: "q-009", attempt: 1, run_sha256: "a".repeat(64) },
      });
      const derived = deriveQueue(parseQueueText(`${opened("q-009")}\n${ranLine}\n`).events, TODAY);
      assert.deepEqual(checkJobFiles(root, derived), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
