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

export function parseCloseMarker(body: string): CloseMarker | null {
  const m = CLOSE_MARKER_RE.exec(body);
  if (!m) return null;
  try {
    return JSON.parse(m[1]!) as CloseMarker;
  } catch {
    return null;
  }
}

export function closeBranchName(job: string): string {
  return `rioja/close-${job}`;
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

export type OrchestrateDeps = {
  repoRoot: string;
  /** Read `docs/queue.jsonl` at origin/master (or local repo). */
  readMasterQueue(): string;
  /** Optional list of receipts already committed on `origin/master` (for dedup when Closing PRs don't touch `docs/queue.jsonl`). */
  listMasterReceipts?(): readonly CommittedReceiptRef[];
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
    const m = parseCloseMarker(p.body);
    if (m?.job) openCloseJobs.add(m.job);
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
  autoMerged: boolean;
}): string {
  const { pending, receipt, outcome, ranLogged = true, autoMerged } = input;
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

/**
 * Poll for `done` rioja jobs without a Closing PR, generate Stage 4 report +
 * receipt, optionally invoke Keeper Pass 2, and open a single Closing PR.
 */
export async function orchestrateCloseDone(
  deps: OrchestrateDeps,
  opts: { dryRun?: boolean; autoMergeNoChange?: boolean; jobFilter?: string } = {},
): Promise<CloseDoneResult[]> {
  const [comments, openPulls] = await Promise.all([deps.listRepoComments(), deps.listOpenPulls()]);
  const pending = selectPendingDoneJobs({
    comments,
    openPulls,
    queueText: deps.readMasterQueue(),
    ...(deps.listMasterReceipts ? { committedReceipts: deps.listMasterReceipts() } : {}),
    ...(opts.jobFilter ? { jobFilter: opts.jobFilter } : {}),
  });

  if (pending.length === 0) {
    deps.log("close-done: no pending done jobs without a Closing PR");
    return [];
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
      const body = buildClosingPrBody({ pending: item, receipt: rep.receipt, ...(outcome ? { outcome } : {}), ranLogged, autoMerged: autoCheck.ok });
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
