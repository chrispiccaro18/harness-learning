import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildClosingPrBody,
  canAutoMergeNoChange,
  closeBranchName,
  evaluateBatchWait,
  type IssueComment,
  type OpenPull,
  type OrchestrateDeps,
  orchestrateCloseDone,
  parseAllCloseMarkers,
  parseCloseMarker,
  selectPendingDoneJobs,
} from "./orchestrate.ts";
import { type RunRecord, sha256Bytes } from "./report.ts";
import type { JobStatus } from "./store.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function openedLine(id: string): string {
  return JSON.stringify({
    ts: "2026-12-07",
    id,
    event: "opened",
    source: { kind: "field", ref: "test" },
    claim: "c",
    expect: "e",
    falsified_if: "f",
    control: "ctl",
    budget_usd: 5,
    lands_in: ["docs/lab.md"],
    detail: "d",
    data: "field/customer-ops/compare-mixed-models.ts",
  });
}

function doneComment(job: string, queueId: string, attempt = 1, runSha = "a".repeat(64), pr = 85): IssueComment {
  return {
    body: `**rioja** \`${job}\` attempt ${attempt}/2 done.\n\n<!-- rioja ${JSON.stringify({ job, queue_id: queueId, state: "done", attempt, sha: "6343437", spent_usd: 0.52, run_sha256: runSha })} -->`,
    html_url: `https://github.com/o/r/pull/${pr}#issuecomment-1`,
    issue_url: `https://api.github.com/repos/o/r/issues/${pr}`,
    created_at: `2026-12-07T18:0${attempt}:00Z`,
  };
}

describe("selectPendingDoneJobs", () => {
  it("picks open done jobs without a closing PR, skipping closed, already-logged, and open-PR jobs", () => {
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const queueText = [
      openedLine("q-011"),
      openedLine("q-012"),
      JSON.stringify({ ts: "2026-12-07", id: "q-012", event: "ran", spent_usd: 0.5, runs: "x.md", model: "m", n: 10, result: "r", sweep: { job: "q-012", attempt: 1, run_sha256: shaB } }),
      openedLine("q-013"),
      JSON.stringify({ ts: "2026-12-07", id: "q-013", event: "dropped", reason: "superseded" }),
      openedLine("q-014"),
    ].join("\n");

    const comments: IssueComment[] = [
      doneComment("q-011", "q-011", 1, shaA, 91),
      doneComment("q-012", "q-012", 1, shaB, 92), // already logged in queue.jsonl
      doneComment("q-013", "q-013", 1, shaA, 93), // dropped
      doneComment("q-014", "q-014", 1, shaA, 94), // already has open Closing PR
    ];
    const openPulls: OpenPull[] = [
      { number: 99, headRef: closeBranchName("q-014"), body: "", html_url: "https://github.com/o/r/pull/99" },
    ];

    const pending = selectPendingDoneJobs({ comments, openPulls, queueText });
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.marker.job, "q-011");
    assert.equal(pending[0]!.sourcePr, 91);
  });

  it("also skips jobs matched by <!-- rioja-close --> marker in an open PR body", () => {
    const queueText = openedLine("q-011");
    const comments = [doneComment("q-011", "q-011", 1, "a".repeat(64), 91)];
    const openPulls: OpenPull[] = [
      {
        number: 100,
        headRef: "custom-branch",
        body: `Closing\n<!-- rioja-close ${JSON.stringify({ job: "q-011", queue_id: "q-011", attempt: 1, run_sha256: "a".repeat(64) })} -->`,
        html_url: "https://github.com/o/r/pull/100",
      },
    ];
    assert.deepEqual(selectPendingDoneJobs({ comments, openPulls, queueText }), []);
  });

  it("skips jobs whose receipt is already committed on origin/master even before queue.jsonl logs ran", () => {
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const queueText = [openedLine("q-018"), openedLine("q-019")].join("\n");
    const comments = [doneComment("q-018", "q-018", 1, shaA, 138), doneComment("q-019", "q-019", 1, shaB, 138)];
    const pending = selectPendingDoneJobs({
      comments,
      openPulls: [],
      queueText,
      committedReceipts: [{ job: "q-018", runSha256: shaA }],
    });
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.marker.job, "q-019");
  });
});

describe("canAutoMergeNoChange", () => {
  it("allows only no-change PRs that do not touch guides, kit, walls, or tsconfig", () => {
    assert.equal(canAutoMergeNoChange("no-change", ["field/customer-ops/runs/q-011.md", "docs/queue.jsonl", "docs/lab.md"]).ok, true);
    assert.equal(canAutoMergeNoChange("guide-changed", ["docs/queue.jsonl"]).ok, false);
    assert.equal(canAutoMergeNoChange(undefined, ["docs/queue.jsonl"]).ok, false);
    assert.equal(canAutoMergeNoChange("no-change", ["docs/guides/providers.md", "docs/queue.jsonl"]).ok, false);
    assert.equal(canAutoMergeNoChange("no-change", ["kit/loop.ts"]).ok, false);
    assert.equal(canAutoMergeNoChange("no-change", ["scripts/walls/gate.ts"]).ok, false);
    assert.equal(canAutoMergeNoChange("no-change", ["tsconfig.json"]).ok, false);
  });
});

describe("orchestrateCloseDone end-to-end (offline fakes)", () => {
  it("runs Stage 4 report + Keeper Pass 2, opens one Closing PR, and enables auto-merge only on no-change", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rioja-orch-"));
    try {
      const franceLog = readFileSync(join(ROOT, "field/customer-ops/runs/q-010-france-2026-12-07.log"), "utf8");
      const italyLog = readFileSync(join(ROOT, "field/customer-ops/runs/q-010-italy-2026-12-07.log"), "utf8");
      const run: RunRecord = {
        job: "q-010",
        queue_id: "q-010",
        sha: "63434373c0bc8ed275dd3908e0ee3d24547c065e",
        harness: "b83ea8751f8b",
        attempt: 1,
        workers: {
          france: { main: { exit: 0, wall_s: 1276.2, log: "jobs/q-010/attempt-1/france/stdout.log", log_sha256: sha256Bytes(franceLog), spent_usd: 0.2649 } },
          italy: { main: { exit: 0, wall_s: 1264.9, log: "jobs/q-010/attempt-1/italy/stdout.log", log_sha256: sha256Bytes(italyLog), spent_usd: 0.2600 } },
        },
        spent_usd: 0.5271,
        traces: [],
      };
      const runText = `${JSON.stringify(run, null, 2)}\n`;
      const runSha = sha256Bytes(runText);
      const status: JobStatus = {
        job: "q-010",
        queue_id: "q-010",
        path: "field/customer-ops/runs/q-010.job.json",
        sha: run.sha,
        attempt: 1,
        state: "done",
        ended_at: "2026-12-07T18:21:42Z",
        spent_usd: 0.5271,
        run_sha256: runSha,
      };

      const openedOnlyQueue = `${openedLine("q-010")}\n`;
      let createdPr: { branch: string; title: string; body: string } | null = null;
      const autoMerged: number[] = [];
      const removedDirs: string[] = [];

      const deps: OrchestrateDeps = {
        repoRoot: tmp,
        readMasterQueue: () => openedOnlyQueue,
        listRepoComments: async () => [doneComment("q-010", "q-010", 1, runSha, 85)],
        listOpenPulls: async () => [],
        async createBranchWorktree(_branch, dir) {
          mkdirSync(join(dir, "field", "customer-ops", "runs"), { recursive: true });
          mkdirSync(join(dir, "docs"), { recursive: true });
          writeFileSync(join(dir, "field/customer-ops/runs/q-010.job.json"), readFileSync(join(ROOT, "field/customer-ops/runs/q-010.job.json")));
          writeFileSync(join(dir, "docs/queue.jsonl"), openedOnlyQueue);
        },
        async fetchJob(_job, outDir) {
          mkdirSync(join(outDir, "attempt-1", "france"), { recursive: true });
          mkdirSync(join(outDir, "attempt-1", "italy"), { recursive: true });
          writeFileSync(join(outDir, "status.json"), `${JSON.stringify(status, null, 2)}\n`);
          writeFileSync(join(outDir, "attempt-1", "run.json"), runText);
          writeFileSync(join(outDir, "attempt-1", "france", "stdout.log"), franceLog);
          writeFileSync(join(outDir, "attempt-1", "italy", "stdout.log"), italyLog);
        },
        async logRanFromReceipt(worktree, receiptRelPath) {
          const r = JSON.parse(readFileSync(join(worktree, receiptRelPath), "utf8")) as { id: string; spent_usd: number; runs: string; model: string[]; n: number; result: string; sweep: unknown };
          appendFileSync(join(worktree, "docs/queue.jsonl"), `${JSON.stringify({ ts: "2026-12-07", id: r.id, event: "ran", spent_usd: r.spent_usd, runs: r.runs, model: r.model, n: r.n, result: r.result, sweep: r.sweep })}\n`);
        },
        async runKeeperPass2({ worktree, queueId }) {
          appendFileSync(join(worktree, "docs/queue.jsonl"), `${JSON.stringify({ ts: "2026-12-07", id: queueId, event: "closed", outcome: "no-change", changed: ["docs/lab.md"] })}\n`);
        },
        async verifyWorktree() {},
        async changedFiles() {
          return ["field/customer-ops/runs/q-010.md", "field/customer-ops/runs/q-010.receipt.json", "docs/queue.jsonl", "docs/lab.md"];
        },
        async commitAndPush() {},
        async createPull(input) {
          createdPr = input;
          return { number: 101, url: "https://github.com/o/r/pull/101" };
        },
        async enableAutoMerge(prNumber) {
          autoMerged.push(prNumber);
        },
        async removeWorktree(dir) {
          removedDirs.push(dir);
        },
        tempDir: (prefix) => mkdtempSync(join(tmp, prefix)),
        log: () => {},
      };

      // Dry-run makes no PR and no worktree
      const dry = await orchestrateCloseDone(deps, { dryRun: true, autoMergeNoChange: true });
      assert.equal(dry.length, 1);
      assert.equal(dry[0]!.dryRun, true);
      assert.equal(createdPr, null);

      // Real run opens Closing PR, embeds parseable rioja-close marker, and enables auto-merge
      const res = await orchestrateCloseDone(deps, { autoMergeNoChange: true });
      assert.equal(res.length, 1);
      assert.equal(res[0]!.prNumber, 101);
      assert.equal(res[0]!.outcome, "no-change");
      assert.equal(res[0]!.autoMergeEnabled, true);
      assert.deepEqual(autoMerged, [101]);
      assert.equal(removedDirs.length, 1);

      const parsedMarker = parseCloseMarker(createdPr!.body);
      assert.deepEqual(parsedMarker, { job: "q-010", queue_id: "q-010", attempt: 1, run_sha256: runSha, outcome: "no-change" });

      // Smoke-check buildClosingPrBody when not yet closed
      const openBody = buildClosingPrBody({
        pending: { marker: { job: "q-010", queue_id: "q-010", state: "done", attempt: 1, sha: run.sha, spent_usd: 0.52, run_sha256: runSha }, sourcePr: 85, commentUrl: "", createdAt: "" },
        receipt: { id: "q-010", spent_usd: 0.52, runs: "field/customer-ops/runs/q-010.md", model: "m", n: 10, result: "ok" },
        autoMerged: false,
      });
      assert.match(openBody, /awaiting Keeper Pass 2/);

      // Without runKeeperPass2, orchestrateCloseDone leaves docs/queue.jsonl untouched so batch Closing PRs never conflict
      let ranCalled = false;
      let noKeeperPr: { branch: string; title: string; body: string } | null = null;
      const noKeeperDeps: OrchestrateDeps = {
        ...deps,
        runKeeperPass2: undefined,
        async logRanFromReceipt() {
          ranCalled = true;
        },
        async createPull(input) {
          noKeeperPr = input;
          return { number: 102, url: "https://github.com/o/r/pull/102" };
        },
      };
      const noKeeperRes = await orchestrateCloseDone(noKeeperDeps, { autoMergeNoChange: false });
      assert.equal(noKeeperRes.length, 1);
      assert.equal(ranCalled, false);
      assert.match(noKeeperPr!.body, /docs\/queue\.jsonl.*untouched/);

      // Batched Closing PR: 2 done jobs -> 1 single PR containing both rioja-close markers
      const twoOpenedQueue = `${openedLine("q-010")}\n${openedLine("q-011")}\n`;
      const run11: RunRecord = { ...run, job: "q-011", queue_id: "q-011" };
      const run11Text = `${JSON.stringify(run11, null, 2)}\n`;
      const run11Sha = sha256Bytes(run11Text);
      const status11: JobStatus = { ...status, job: "q-011", queue_id: "q-011", path: "field/customer-ops/runs/q-011.job.json", run_sha256: run11Sha };
      const batchPrs: { branch: string; title: string; body: string }[] = [];
      const batchDeps: OrchestrateDeps = {
        ...noKeeperDeps,
        readMasterQueue: () => twoOpenedQueue,
        listRepoComments: async () => [
          doneComment("q-010", "q-010", 1, runSha, 85),
          doneComment("q-011", "q-011", 1, run11Sha, 85),
        ],
        async createBranchWorktree(_branch, dir) {
          mkdirSync(join(dir, "field", "customer-ops", "runs"), { recursive: true });
          mkdirSync(join(dir, "docs"), { recursive: true });
          writeFileSync(join(dir, "field/customer-ops/runs/q-010.job.json"), readFileSync(join(ROOT, "field/customer-ops/runs/q-010.job.json")));
          writeFileSync(join(dir, "field/customer-ops/runs/q-011.job.json"), readFileSync(join(ROOT, "field/customer-ops/runs/q-011.job.json")));
          writeFileSync(join(dir, "docs/queue.jsonl"), twoOpenedQueue);
        },
        async fetchJob(job, outDir) {
          mkdirSync(join(outDir, "attempt-1", "france"), { recursive: true });
          mkdirSync(join(outDir, "attempt-1", "italy"), { recursive: true });
          writeFileSync(join(outDir, "status.json"), `${JSON.stringify(job === "q-011" ? status11 : status, null, 2)}\n`);
          writeFileSync(join(outDir, "attempt-1", "run.json"), job === "q-011" ? run11Text : runText);
          writeFileSync(join(outDir, "attempt-1", "france", "stdout.log"), franceLog);
          writeFileSync(join(outDir, "attempt-1", "italy", "stdout.log"), italyLog);
        },
        async createPull(input) {
          batchPrs.push(input);
          return { number: 103, url: "https://github.com/o/r/pull/103" };
        },
      };
      const batchRes = await orchestrateCloseDone(batchDeps, { autoMergeNoChange: false });
      assert.equal(batchRes.length, 2);
      assert.equal(batchPrs.length, 1);
      assert.equal(batchPrs[0]!.branch, "rioja/close-batch-q-010-to-q-011");
      const markers = parseAllCloseMarkers(batchPrs[0]!.body);
      assert.deepEqual(
        markers.map((m) => m.job),
        ["q-010", "q-011"],
      );
      // selectPendingDoneJobs recognizes both jobs in the open batched PR
      const afterBatch = selectPendingDoneJobs({
        comments: await batchDeps.listRepoComments(),
        openPulls: [{ number: 103, headRef: batchPrs[0]!.branch, body: batchPrs[0]!.body, html_url: "https://github.com/o/r/pull/103" }],
        queueText: twoOpenedQueue,
      });
      assert.equal(afterBatch.length, 0);

      // waitForBatch: waits when a sibling job is still in-flight, proceeds once sibling fails (noting it in PR body), and respects 6h safety valve
      const openJobs = [
        { job: "q-010", queueId: "q-010" },
        { job: "q-011", queueId: "q-011" },
        { job: "q-012", queueId: "q-012" },
      ];
      const runningComment = (job: string, queueId: string, state: string, createdAt = "2026-12-07T18:05:00Z"): IssueComment => ({
        body: `<!-- rioja ${JSON.stringify({ job, queue_id: queueId, state, attempt: 1, sha: "6343437", spent_usd: 0.1 })} -->`,
        html_url: "https://github.com/o/r/pull/85#issuecomment-2",
        issue_url: "https://api.github.com/repos/o/r/issues/85",
        created_at: createdAt,
      });
      const pending10 = selectPendingDoneJobs({
        comments: [doneComment("q-010", "q-010", 1, runSha, 85)],
        openPulls: [],
        queueText: twoOpenedQueue,
      });

      // 1) Sibling q-011 is running & q-012 not started -> shouldWait = true
      const waitRunning = evaluateBatchWait({
        pending: pending10,
        comments: [doneComment("q-010", "q-010", 1, runSha, 85), runningComment("q-011", "q-011", "running")],
        openJobs,
        nowMs: Date.parse("2026-12-07T19:00:00Z"),
      });
      assert.equal(waitRunning.shouldWait, true);
      assert.deepEqual(waitRunning.inFlightJobs, ["q-011", "q-012"]);

      // 2) q-011 done, q-012 terminal failed -> shouldWait = false, failedOrCancelled lists q-012
      const pending1011 = selectPendingDoneJobs({
        comments: [doneComment("q-010", "q-010", 1, runSha, 85), doneComment("q-011", "q-011", 1, run11Sha, 85)],
        openPulls: [],
        queueText: twoOpenedQueue,
      });
      const waitWithFailure = evaluateBatchWait({
        pending: pending1011,
        comments: [
          doneComment("q-010", "q-010", 1, runSha, 85),
          doneComment("q-011", "q-011", 1, run11Sha, 85),
          runningComment("q-012", "q-012", "failed"),
        ],
        openJobs,
        nowMs: Date.parse("2026-12-07T19:00:00Z"),
      });
      assert.equal(waitWithFailure.shouldWait, false);
      assert.deepEqual(waitWithFailure.failedOrCancelled, [{ job: "q-012", queueId: "q-012", state: "failed" }]);

      // 3) Safety valve: >= 6h elapsed since earliest done -> timedOut = true, shouldWait = false
      const waitTimedOut = evaluateBatchWait({
        pending: pending10,
        comments: [doneComment("q-010", "q-010", 1, runSha, 85), runningComment("q-011", "q-011", "running")],
        openJobs,
        nowMs: Date.parse("2026-12-08T01:00:00Z"),
        maxWaitHours: 6,
      });
      assert.equal(waitTimedOut.timedOut, true);
      assert.equal(waitTimedOut.shouldWait, false);

      // 4) End-to-end orchestrateCloseDone with 1 failed sibling opens batched PR noting the failed job
      const failBatchPrs: { branch: string; title: string; body: string }[] = [];
      const failBatchRes = await orchestrateCloseDone(
        {
          ...batchDeps,
          listMasterOpenJobs: () => openJobs,
          listRepoComments: async () => [
            doneComment("q-010", "q-010", 1, runSha, 85),
            doneComment("q-011", "q-011", 1, run11Sha, 85),
            runningComment("q-012", "q-012", "failed"),
          ],
          async createPull(input) {
            failBatchPrs.push(input);
            return { number: 104, url: "https://github.com/o/r/pull/104" };
          },
        },
        { autoMergeNoChange: false, nowMs: Date.parse("2026-12-07T19:00:00Z") },
      );
      assert.equal(failBatchRes.length, 2);
      assert.equal(failBatchPrs.length, 1);
      assert.match(failBatchPrs[0]!.body, /Failed \/ Cancelled Jobs in Batch/);
      assert.match(failBatchPrs[0]!.body, /q-012.*failed/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
