// `done`-triggered orchestrator for Stage 4 + Stage 5 (rioja Automation Roadmap Step 3).
//
// Polls GitHub for `<!-- rioja {"state":"done"} -->` comments whose queue item
// is still open and has no open Closing PR yet, fetches the job artifacts from
// `spain`, runs `scripts/rioja/report.ts`, logs `ran`, optionally invokes a
// Keeper Pass 2 command to update guides/decisions and append `closed`, verifies
// typecheck + walls, and opens one single Closing PR (`rioja/close-<job>`).
//
// When `--auto-merge-no-change` is enabled and the Closing PR closes the item
// with `outcome === "no-change"` (and touches no guides/kit/walls), enables
// GitHub auto-merge so it lands automatically once `walls` and `walls-gate` pass.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { computeDeterministicRuleFlags } from "../ops/brie.ts";
import { type ClosedOutcome, deriveQueue, parseQueueText, type QueueReceipt } from "../queue.ts";
import { parseMarker, type RiojaMarker } from "./github.ts";
import { generateReport } from "./report.ts";

export type CloseMarker = {
  job: string;
  queue_id: string;
  attempt: number;
  run_sha256: string;
  outcome?: ClosedOutcome;
};

const CLOSE_MARKER_RE = /<!-- rioja-close (\{.*?\}) -->/;
const CLOSE_MARKER_GLOBAL_RE = /<!-- rioja-close (\{.*?\}) -->/g;

export function parseCloseMarker(body: string): CloseMarker | null {
  const m = CLOSE_MARKER_RE.exec(body);
  if (!m) return null;
  try {
    return JSON.parse(m[1]!) as CloseMarker;
  } catch {
    return null;
  }
}

/** Parse every `<!-- rioja-close {...} -->` marker in a single or batched Closing PR body. */
export function parseAllCloseMarkers(body: string): CloseMarker[] {
  const markers: CloseMarker[] = [];
  for (const m of body.matchAll(CLOSE_MARKER_GLOBAL_RE)) {
    try {
      markers.push(JSON.parse(m[1]!) as CloseMarker);
    } catch {
      // ignore malformed marker
    }
  }
  return markers;
}

export function closeBranchName(job: string): string {
  return `rioja/close-${job}`;
}

export function batchCloseBranchName(items: readonly PendingDoneJob[]): string {
  const qids = items.map((i) => i.marker.queue_id).sort();
  return `rioja/close-batch-${qids[0]}-to-${qids.at(-1)}`;
}

export type IssueComment = {
  body: string;
  html_url: string;
  issue_url: string;
  created_at: string;
};

export type OpenPull = {
  number: number;
  headRef: string;
  body: string;
  html_url: string;
};

export type PendingDoneJob = {
  marker: RiojaMarker;
  sourcePr: number | null;
  commentUrl: string;
  createdAt: string;
};

export type CommittedReceiptRef = {
  job: string;
  runSha256?: string;
};

export type OpenJobRef = {
  job: string;
  queueId: string;
};

export type FailedBatchJob = {
  job: string;
  queueId: string;
  state: "failed" | "cancelled";
};

export type BatchWaitDecision = {
  shouldWait: boolean;
  inFlightJobs: string[];
  failedOrCancelled: FailedBatchJob[];
  timedOut: boolean;
};

export type OrchestrateDeps = {
  repoRoot: string;
  /** Read `docs/queue.jsonl` at origin/master (or local repo). */
  readMasterQueue(): string;
  /** Optional list of receipts already committed on `origin/master` (for dedup when Closing PRs don't touch `docs/queue.jsonl`). */
  listMasterReceipts?(): readonly CommittedReceiptRef[];
  /** Optional list of open `*.job.json` jobs on `origin/master` so `close-done` can wait for sibling batch jobs to finish. */
  listMasterOpenJobs?(): readonly OpenJobRef[];
  /** List recent issue/PR comments in the repo (newest first). */
  listRepoComments(): Promise<IssueComment[]>;
  /** List currently open PRs in the repo. */
  listOpenPulls(): Promise<OpenPull[]>;
  /** Fetch `status.json`, `run.json`, and worker logs from `spain` into `outDir`. */
  fetchJob(job: string, outDir: string): Promise<void>;
  /** Create an isolated worktree on a fresh branch off `origin/master`. */
  createBranchWorktree(branch: string, dir: string): Promise<void>;
  /** Remove a temporary worktree. */
  removeWorktree(dir: string): Promise<void>;
  /** Append `ran` event from the generated receipt inside `worktree`. */
  logRanFromReceipt(worktree: string, receiptRelPath: string): Promise<void>;
  /** Optional Keeper Pass 2 hook run inside `worktree` after Stage 4 report + `ran`. */
  runKeeperPass2?(ctx: { worktree: string; job: string; queueId: string; mdPath: string; receiptPath: string }): Promise<void>;
  /** Run verification (`npm run check` + `npm run walls`) inside `worktree`. */
  verifyWorktree(worktree: string): Promise<void>;
  /** List changed repo-relative paths inside `worktree` vs `origin/master`. */
  changedFiles(worktree: string): Promise<string[]>;
  /** Stage all changes, commit, and push `branch` to `origin`. */
  commitAndPush(worktree: string, branch: string, message: string): Promise<void>;
  /** Open a PR against `master` and return its number + URL. */
  createPull(input: { branch: string; title: string; body: string }): Promise<{ number: number; url: string }>;
  /** Enable GitHub auto-merge (squash) on a PR. */
  enableAutoMerge(prNumber: number): Promise<void>;
  /** Temporary directory builder for worktrees and fetched artifacts. */
  tempDir(prefix: string): string;
  log(msg: string): void;
};

function prNumberFromIssueUrl(url: string): number | null {
  const m = /\/issues\/(\d+)$/.exec(url);
  return m ? Number.parseInt(m[1]!, 10) : null;
}

/**
 * Pure filter: find `done` rioja markers that have not yet been logged in
 * `docs/queue.jsonl` (or closed) and do not already have an open Closing PR.
 */
export function selectPendingDoneJobs(input: {
  comments: readonly IssueComment[];
  openPulls: readonly OpenPull[];
  queueText: string;
  committedReceipts?: readonly CommittedReceiptRef[];
  jobFilter?: string;
}): PendingDoneJob[] {
  const derived = deriveQueue(parseQueueText(input.queueText).events);
  const openBranches = new Set(input.openPulls.map((p) => p.headRef));
  const openCloseJobs = new Set<string>();
  for (const p of input.openPulls) {
    for (const m of parseAllCloseMarkers(p.body)) {
      if (m.job) openCloseJobs.add(m.job);
    }
  }

  // Keep highest attempt per job among `state === "done"` comments.
  const latestByJob = new Map<string, PendingDoneJob>();
  for (const c of input.comments) {
    const marker = parseMarker(c.body);
    if (!marker || marker.state !== "done") continue;
    if (input.jobFilter && marker.job !== input.jobFilter) continue;
    const prev = latestByJob.get(marker.job);
    if (!prev || marker.attempt > prev.marker.attempt || (marker.attempt === prev.marker.attempt && c.created_at > prev.createdAt)) {
      latestByJob.set(marker.job, {
        marker,
        sourcePr: prNumberFromIssueUrl(c.issue_url),
        commentUrl: c.html_url,
        createdAt: c.created_at,
      });
    }
  }

  const pending: PendingDoneJob[] = [];
  for (const item of latestByJob.values()) {
    const { job, queue_id, run_sha256 } = item.marker;
    if (openBranches.has(closeBranchName(job)) || openCloseJobs.has(job)) continue;
    const qItem = derived.byId.get(queue_id);
    if (!qItem || qItem.status !== "open") continue;
    if (run_sha256 && qItem.runs.some((r) => r.sweep?.job === job && r.sweep?.run_sha256 === run_sha256)) {
      continue;
    }
    if (
      input.committedReceipts?.some(
        (r) => r.job === job && (!run_sha256 || !r.runSha256 || r.runSha256 === run_sha256),
      )
    ) {
      continue;
    }
    pending.push(item);
  }

  return pending.sort((a, b) => a.marker.job.localeCompare(b.marker.job));
}

const TERMINAL_RIOJA_STATES = new Set(["done", "failed", "cancelled"]);

/**
 * Pure batch-wait evaluator: decides whether `close-done` should wait for
 * sibling open jobs on `origin/master` to reach a terminal state (`done`,
 * `failed`, or `cancelled`) before opening one batched Closing PR.
 *
 * Safety valve: if the earliest `done` job has been waiting >= `maxWaitHours`
 * (default 6h), stops waiting so finished results are never trapped by a
 * wedged worker or crashed daemon.
 */
export function evaluateBatchWait(input: {
  pending: readonly PendingDoneJob[];
  comments: readonly IssueComment[];
  openJobs: readonly OpenJobRef[];
  committedReceipts?: readonly CommittedReceiptRef[];
  nowMs?: number;
  maxWaitHours?: number;
}): BatchWaitDecision {
  const maxWaitHours = input.maxWaitHours ?? 6;
  const nowMs = input.nowMs ?? Date.now();

  // Track latest state per job across all rioja comments (highest attempt, then newest created_at).
  const latestByJob = new Map<string, { state: string; attempt: number; createdAt: string }>();
  for (const c of input.comments) {
    const m = parseMarker(c.body);
    if (!m) continue;
    const prev = latestByJob.get(m.job);
    if (!prev || m.attempt > prev.attempt || (m.attempt === prev.attempt && c.created_at > prev.createdAt)) {
      latestByJob.set(m.job, { state: m.state, attempt: m.attempt, createdAt: c.created_at });
    }
  }

  const pendingJobNames = new Set(input.pending.map((p) => p.marker.job));
  const committedJobNames = new Set((input.committedReceipts ?? []).map((r) => r.job));

  const inFlightJobs: string[] = [];
  const failedOrCancelled: FailedBatchJob[] = [];

  for (const oj of input.openJobs) {
    if (pendingJobNames.has(oj.job) || committedJobNames.has(oj.job)) continue;
    const latest = latestByJob.get(oj.job);
    if (!latest || !TERMINAL_RIOJA_STATES.has(latest.state)) {
      inFlightJobs.push(oj.job);
    } else if (latest.state === "failed" || latest.state === "cancelled") {
      failedOrCancelled.push({ job: oj.job, queueId: oj.queueId, state: latest.state });
    }
  }

  inFlightJobs.sort();
  failedOrCancelled.sort((a, b) => a.job.localeCompare(b.job));

  let timedOut = false;
  if (inFlightJobs.length > 0 && input.pending.length > 0) {
    const doneTimes = input.pending
      .map((p) => Date.parse(p.createdAt))
      .filter((t) => Number.isFinite(t));
    if (doneTimes.length > 0) {
      const earliestDone = Math.min(...doneTimes);
      if (nowMs - earliestDone >= maxWaitHours * 3_600_000) {
        timedOut = true;
      }
    }
  }

  return {
    shouldWait: inFlightJobs.length > 0 && !timedOut,
    inFlightJobs,
    failedOrCancelled,
    timedOut,
  };
}

const AUTO_MERGE_FORBIDDEN_PREFIXES = ["docs/guides/", "kit/", ".github/", "scripts/walls/"];

/**
 * Safety gate for `--auto-merge-no-change`: only allows auto-merge when the
 * queue item is closed as `no-change` AND the PR touches no guides, kit, or walls.
 */
export function canAutoMergeNoChange(outcome: ClosedOutcome | undefined, changedFiles: readonly string[]): { ok: boolean; reason: string } {
  if (outcome !== "no-change") {
    return { ok: false, reason: `outcome is ${outcome ?? "open (not closed yet)"}, not "no-change"` };
  }
  const blocked = changedFiles.filter((f) => AUTO_MERGE_FORBIDDEN_PREFIXES.some((p) => f.startsWith(p)) || f === "tsconfig.json");
  if (blocked.length > 0) {
    return { ok: false, reason: `PR touches guarded paths (${blocked.join(", ")})` };
  }
  return { ok: true, reason: 'closed as "no-change" with no guide/kit/wall changes' };
}

export function buildClosingPrBody(input: {
  pending: PendingDoneJob;
  receipt: QueueReceipt;
  outcome?: ClosedOutcome;
  ranLogged?: boolean;
  failedInBatch?: readonly FailedBatchJob[];
  autoMerged: boolean;
}): string {
  const { pending, receipt, outcome, ranLogged = true, failedInBatch = [], autoMerged } = input;
  const { marker, sourcePr } = pending;
  const closeMarker: CloseMarker = {
    job: marker.job,
    queue_id: marker.queue_id,
    attempt: marker.attempt,
    run_sha256: marker.run_sha256 ?? receipt.sweep?.run_sha256 ?? "",
    ...(outcome ? { outcome } : {}),
  };

  const queueStatusText = outcome
    ? `\`closed\` (\`${outcome}\`)`
    : ranLogged
      ? "`ran` logged (awaiting Keeper Pass 2 `closed` decision)"
      : "receipt committed (awaiting Keeper Pass 2 `ran` + `closed` — `docs/queue.jsonl` untouched to keep batch Closing PRs conflict-free)";

  const brieFlags = computeDeterministicRuleFlags({
    outcome: outcome ?? receipt.proposed_close?.outcome ?? "open",
    expect: "pre-registered",
    falsified_if: "pre-registered",
    n: receipt.n,
    spent_usd: receipt.spent_usd,
    budget_usd: Math.max(receipt.spent_usd, 1),
    result_summary: receipt.result,
    report_excerpt: "",
  });

  const lines = [
    `## Closing PR for \`${marker.job}\` (\`${marker.queue_id}\`)`,
    "",
    `- **Source sweep:** ${sourcePr ? `#${sourcePr}` : `\`${marker.sha.slice(0, 7)}\``} (\`attempt ${marker.attempt}\`, \`$${receipt.spent_usd}\`, \`run.json\` SHA-256 \`${closeMarker.run_sha256}\`)`,
    `- **Report & receipt:** \`${receipt.runs}\`, \`${receipt.runs.replace(/\.md$/, ".receipt.json")}\``,
    `- **Queue status:** ${queueStatusText}`,
    ...(autoMerged ? ["- **Auto-merge:** enabled (`no-change`, waiting for `walls` + `walls-gate`)."] : []),
    "",
    "### Result Summary",
    receipt.result,
    "",
    "### Brie Skeptical Audit (Deterministic)",
    ...(brieFlags.length > 0 ? brieFlags.map((f) => `- **Flag:** ${f}`) : ["- Clean (no deterministic overclaim, underpowered guide-change, or ceiling flags)."]),
    ...(failedInBatch.length > 0
      ? [
          "",
          "### Failed / Cancelled Jobs in Batch",
          ...failedInBatch.map((f) => `- \`${f.queueId}\` (\`${f.job}\`): **${f.state}** (excluded from this Closing PR; retry with \`rioja retry ${f.job}\` if needed)`),
        ]
      : []),
    "",
    `<!-- rioja-close ${JSON.stringify(closeMarker)} -->`,
  ];
  return lines.join("\n");
}

export type CloseDoneResult = {
  job: string;
  queueId: string;
  branch: string;
  prNumber?: number;
  prUrl?: string;
  outcome?: ClosedOutcome;
  autoMergeEnabled: boolean;
  dryRun: boolean;
};

export function buildBatchedClosingPrBody(input: {
  entries: readonly {
    pending: PendingDoneJob;
    receipt: QueueReceipt;
    outcome?: ClosedOutcome;
  }[];
  ranLogged: boolean;
  failedInBatch?: readonly FailedBatchJob[];
  autoMerged: boolean;
}): string {
  const qids = input.entries.map((e) => `\`${e.pending.marker.queue_id}\``).join(", ");
  const totalSpent = input.entries.reduce((s, e) => s + e.receipt.spent_usd, 0);
  const allClosed = input.entries.every((e) => e.outcome !== undefined);
  const queueStatusText = allClosed
    ? `all \`closed\` (${input.entries.map((e) => `${e.pending.marker.queue_id}: \`${e.outcome}\``).join(", ")})`
    : input.ranLogged
      ? "`ran` logged (awaiting Keeper Pass 2 `closed` decision)"
      : "receipts committed (awaiting Keeper Pass 2 `ran` + `closed` — `docs/queue.jsonl` untouched)";

  const lines = [
    `## Batched Closing PR (${input.entries.length} sweeps: ${qids})`,
    "",
    `- **Total API spend:** \`$${totalSpent.toFixed(4)}\``,
    `- **Queue status:** ${queueStatusText}`,
    ...(input.autoMerged ? ["- **Auto-merge:** enabled (`no-change`, waiting for `walls` + `walls-gate`)."] : []),
    "",
    "| Queue ID | Job | Spend | Report | Receipt |",
    "|---|---|---:|---|---|",
  ];

  const markers: string[] = [];
  for (const e of input.entries) {
    const { marker } = e.pending;
    const receiptRel = e.receipt.runs.replace(/\.md$/, ".receipt.json");
    const closeMarker: CloseMarker = {
      job: marker.job,
      queue_id: marker.queue_id,
      attempt: marker.attempt,
      run_sha256: marker.run_sha256 ?? e.receipt.sweep?.run_sha256 ?? "",
      ...(e.outcome ? { outcome: e.outcome } : {}),
    };
    lines.push(
      `| \`${marker.queue_id}\` | \`${marker.job}\` | \`$${e.receipt.spent_usd.toFixed(4)}\` | \`${e.receipt.runs}\` | \`${receiptRel}\` |`,
    );
    markers.push(`<!-- rioja-close ${JSON.stringify(closeMarker)} -->`);
  }

  lines.push("", "### Result Summaries", "");
  for (const e of input.entries) {
    lines.push(`- **\`${e.pending.marker.queue_id}\` (\`${e.pending.marker.job}\`):** ${e.receipt.result}`);
  }

  lines.push("", "### Brie Skeptical Audit (Deterministic)", "");
  let totalFlags = 0;
  for (const e of input.entries) {
    const flags = computeDeterministicRuleFlags({
      outcome: e.outcome ?? e.receipt.proposed_close?.outcome ?? "open",
      expect: "pre-registered",
      falsified_if: "pre-registered",
      n: e.receipt.n,
      spent_usd: e.receipt.spent_usd,
      budget_usd: Math.max(e.receipt.spent_usd, 1),
      result_summary: e.receipt.result,
      report_excerpt: "",
    });
    for (const f of flags) {
      totalFlags += 1;
      lines.push(`- **\`${e.pending.marker.queue_id}\` flag:** ${f}`);
    }
  }
  if (totalFlags === 0) {
    lines.push("- Clean across all batched receipts (no deterministic overclaim, underpowered guide-change, or ceiling flags).");
  }
  if (input.failedInBatch && input.failedInBatch.length > 0) {
    lines.push("", "### Failed / Cancelled Jobs in Batch", "");
    for (const f of input.failedInBatch) {
      lines.push(
        `- \`${f.queueId}\` (\`${f.job}\`): **${f.state}** (excluded from this Closing PR; retry with \`rioja retry ${f.job}\` if needed)`,
      );
    }
  }
  lines.push("", ...markers);
  return lines.join("\n");
}

/**
 * Poll for `done` rioja jobs without a Closing PR, generate Stage 4 report +
 * receipt, optionally invoke Keeper Pass 2, and open a Closing PR.
 * When `waitForBatch !== false` and `deps.listMasterOpenJobs` is provided,
 * waits while sibling open jobs are still in-flight (terminal `failed` /
 * `cancelled` jobs never block, and a 6h safety valve prevents indefinite hangs).
 * When `pending.length > 1` and `opts.batch !== false`, packs all pending done
 * jobs into ONE batched Closing PR to reduce PR churn.
 */
export async function orchestrateCloseDone(
  deps: OrchestrateDeps,
  opts: {
    dryRun?: boolean;
    autoMergeNoChange?: boolean;
    jobFilter?: string;
    batch?: boolean;
    waitForBatch?: boolean;
    maxWaitHours?: number;
    nowMs?: number;
  } = {},
): Promise<CloseDoneResult[]> {
  const [comments, openPulls] = await Promise.all([deps.listRepoComments(), deps.listOpenPulls()]);
  const committedReceipts = deps.listMasterReceipts ? deps.listMasterReceipts() : undefined;
  const pending = selectPendingDoneJobs({
    comments,
    openPulls,
    queueText: deps.readMasterQueue(),
    ...(committedReceipts ? { committedReceipts } : {}),
    ...(opts.jobFilter ? { jobFilter: opts.jobFilter } : {}),
  });

  if (pending.length === 0) {
    deps.log("close-done: no pending done jobs without a Closing PR");
    return [];
  }

  let failedInBatch: FailedBatchJob[] = [];
  if (opts.waitForBatch !== false && !opts.jobFilter && deps.listMasterOpenJobs) {
    const wait = evaluateBatchWait({
      pending,
      comments,
      openJobs: deps.listMasterOpenJobs(),
      ...(committedReceipts ? { committedReceipts } : {}),
      ...(opts.maxWaitHours !== undefined ? { maxWaitHours: opts.maxWaitHours } : {}),
      ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    });
    failedInBatch = wait.failedOrCancelled;
    if (wait.shouldWait) {
      deps.log(
        `close-done: waiting for ${wait.inFlightJobs.length} in-flight job(s) (${wait.inFlightJobs.join(", ")}) before closing ${pending.map((p) => p.marker.job).join(", ")}`,
      );
      return [];
    }
    if (wait.timedOut) {
      deps.log(
        `close-done: batch wait timed out (>= ${opts.maxWaitHours ?? 6}h); proceeding with ${pending.length} done job(s) despite in-flight: ${wait.inFlightJobs.join(", ")}`,
      );
    }
  }

  // Batched Closing PR when > 1 done jobs are ready and batching is enabled (default true).
  if (pending.length > 1 && opts.batch !== false) {
    const branch = batchCloseBranchName(pending);
    if (opts.dryRun) {
      deps.log(
        `close-done [dry-run]: would open 1 batched Closing PR on ${branch} for ${pending.length} jobs (${pending.map((p) => p.marker.job).join(", ")})`,
      );
      return pending.map((p) => ({
        job: p.marker.job,
        queueId: p.marker.queue_id,
        branch,
        autoMergeEnabled: false,
        dryRun: true,
      }));
    }

    const worktree = deps.tempDir("rioja-close-batch-");
    await deps.createBranchWorktree(branch, worktree);
    try {
      const entries: { pending: PendingDoneJob; receipt: QueueReceipt; outcome?: ClosedOutcome }[] = [];
      let ranLogged = false;
      for (const item of pending) {
        const { job, queue_id, attempt } = item.marker;
        const fetchedDir = join(worktree, "traces", "raw", "rioja", job);
        await deps.fetchJob(job, fetchedDir);
        const rep = generateReport({ fetchedDir, repoRoot: worktree, job, attempt });
        const receiptRel = rep.receipt.runs.replace(/\.md$/, ".receipt.json");
        if (deps.runKeeperPass2) {
          await deps.logRanFromReceipt(worktree, receiptRel);
          ranLogged = true;
          await deps.runKeeperPass2({
            worktree,
            job,
            queueId: queue_id,
            mdPath: rep.mdPath,
            receiptPath: rep.receiptPath,
          });
        }
        const wtQueuePath = join(worktree, "docs", "queue.jsonl");
        const wtDerived = existsSync(wtQueuePath) ? deriveQueue(parseQueueText(readFileSync(wtQueuePath, "utf8")).events) : null;
        const terminal = wtDerived?.byId.get(queue_id)?.terminal;
        const outcome: ClosedOutcome | undefined = terminal && terminal.event === "closed" ? terminal.outcome : undefined;
        entries.push({ pending: item, receipt: rep.receipt, ...(outcome ? { outcome } : {}) });
      }

      await deps.verifyWorktree(worktree);
      const changed = await deps.changedFiles(worktree);
      const qRange = `${pending[0]!.marker.queue_id}..${pending.at(-1)!.marker.queue_id}`;
      const allNoChange = entries.every((e) => e.outcome === "no-change");
      const autoCheck = opts.autoMergeNoChange
        ? canAutoMergeNoChange(allNoChange ? "no-change" : undefined, changed)
        : { ok: false, reason: "flag off" };

      const commitMsg = `rioja: add batched Stage 4 sweep reports & receipts for ${qRange} (${entries.length} sweeps)`;
      await deps.commitAndPush(worktree, branch, commitMsg);

      const title = `rioja: batched Stage 4 results & receipts for ${qRange} (${entries.length} sweeps)`;
      const body = buildBatchedClosingPrBody({
        entries,
        ranLogged,
        ...(failedInBatch.length > 0 ? { failedInBatch } : {}),
        autoMerged: autoCheck.ok,
      });
      const pr = await deps.createPull({ branch, title, body });
      deps.log(`close-done: opened batched PR #${pr.number} (${pr.url}) for ${entries.length} jobs`);

      let autoMergeEnabled = false;
      if (autoCheck.ok) {
        await deps.enableAutoMerge(pr.number);
        autoMergeEnabled = true;
      }

      return entries.map((e) => ({
        job: e.pending.marker.job,
        queueId: e.pending.marker.queue_id,
        branch,
        prNumber: pr.number,
        prUrl: pr.url,
        ...(e.outcome ? { outcome: e.outcome } : {}),
        autoMergeEnabled,
        dryRun: false,
      }));
    } finally {
      await deps.removeWorktree(worktree);
    }
  }

  const results: CloseDoneResult[] = [];
  for (const item of pending) {
    const { job, queue_id, attempt } = item.marker;
    const branch = closeBranchName(job);
    if (opts.dryRun) {
      deps.log(`close-done [dry-run]: would open Closing PR on ${branch} for ${job} (attempt ${attempt}, spent $${item.marker.spent_usd})`);
      results.push({ job, queueId: queue_id, branch, autoMergeEnabled: false, dryRun: true });
      continue;
    }

    const worktree = deps.tempDir(`rioja-close-${job}-`);
    const fetchedDir = join(worktree, "traces", "raw", "rioja", job);
    await deps.createBranchWorktree(branch, worktree);
    try {
      await deps.fetchJob(job, fetchedDir);
      const rep = generateReport({ fetchedDir, repoRoot: worktree, job, attempt });
      const receiptRel = rep.receipt.runs.replace(/\.md$/, ".receipt.json");
      let ranLogged = false;
      if (deps.runKeeperPass2) {
        await deps.logRanFromReceipt(worktree, receiptRel);
        ranLogged = true;
        await deps.runKeeperPass2({
          worktree,
          job,
          queueId: queue_id,
          mdPath: rep.mdPath,
          receiptPath: rep.receiptPath,
        });
      }

      // Inspect queue.jsonl in the worktree to see if Keeper Pass 2 closed the item.
      const wtQueuePath = join(worktree, "docs", "queue.jsonl");
      const wtDerived = existsSync(wtQueuePath) ? deriveQueue(parseQueueText(readFileSync(wtQueuePath, "utf8")).events) : null;
      const terminal = wtDerived?.byId.get(queue_id)?.terminal;
      const outcome: ClosedOutcome | undefined = terminal && terminal.event === "closed" ? terminal.outcome : undefined;

      await deps.verifyWorktree(worktree);
      const changed = await deps.changedFiles(worktree);
      const commitMsg = outcome
        ? `${job}: add Stage 4 sweep report and close ${queue_id} (${outcome})`
        : ranLogged
          ? `${job}: add Stage 4 sweep report, receipt, and ran event`
          : `${job}: add Stage 4 sweep report and receipt`;
      await deps.commitAndPush(worktree, branch, commitMsg);

      const autoCheck = opts.autoMergeNoChange ? canAutoMergeNoChange(outcome, changed) : { ok: false, reason: "flag off" };
      const title = outcome
        ? `${job}: Stage 4 results & close ${queue_id} (${outcome})`
        : `${job}: Stage 4 results & receipt for ${queue_id}`;
      const body = buildClosingPrBody({
        pending: item,
        receipt: rep.receipt,
        ...(outcome ? { outcome } : {}),
        ranLogged,
        ...(failedInBatch.length > 0 ? { failedInBatch } : {}),
        autoMerged: autoCheck.ok,
      });
      const pr = await deps.createPull({ branch, title, body });
      deps.log(`close-done: opened PR #${pr.number} (${pr.url}) for ${job}`);

      let autoMergeEnabled = false;
      if (autoCheck.ok) {
        await deps.enableAutoMerge(pr.number);
        autoMergeEnabled = true;
        deps.log(`close-done: enabled auto-merge on PR #${pr.number} (${autoCheck.reason})`);
      } else if (opts.autoMergeNoChange) {
        deps.log(`close-done: skipped auto-merge on PR #${pr.number} (${autoCheck.reason})`);
      }

      results.push({
        job,
        queueId: queue_id,
        branch,
        prNumber: pr.number,
        prUrl: pr.url,
        ...(outcome ? { outcome } : {}),
        autoMergeEnabled,
        dryRun: false,
      });
    } finally {
      await deps.removeWorktree(worktree);
    }
  }

  return results;
}
