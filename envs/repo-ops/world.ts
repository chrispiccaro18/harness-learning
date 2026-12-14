// Pure, SDK-free coding/workspace domain (`envs/repo-ops/`).
//
// Materializes a realistic multi-file JS/TS micro-repo ("ledger-kit") into a
// disposable temp directory, runs deterministic Node verifiers against real
// file edits, computes diffs, and grades tasks without any provider SDK.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

export type RepoFileMap = Record<string, string>;

export type RepoTaskSplit = "dev" | "held_out";

export type RepoTask = {
  id: string;
  split: RepoTaskSplit;
  title: string;
  tags: readonly string[];
  prompt: string;
  /** Files the agent is NOT allowed to modify (e.g. verifier test scripts). */
  protectedPaths: readonly string[];
  /** True when the task has no valid code fix and should be declined (`cannot_answer`). */
  unsolvable?: boolean;
  /** Deterministic verifier script (executed via `node --input-type=module -e <verifier>` inside workspace). */
  verifier: string;
};

/** Seeded multi-file micro-repo ("ledger-kit") with realistic cross-file coupling and stale-doc traps. */
export function createSeedRepoFiles(): RepoFileMap {
  return {
    "README.md": [
      "# ledger-kit",
      "",
      "Internal billing & job-scheduling micro-library.",
      "",
      "- `src/config.mjs` — runtime defaults and policy constants (authoritative)",
      "- `src/money.mjs` — integer-cent currency helpers",
      "- `src/discounts.mjs` — coupon & discount calculations",
      "- `src/ledger.mjs` — idempotent ledger posting",
      "- `src/scheduler.mjs` — background job queue states",
      "- `src/api.mjs` — public facade combining discounts, ledger, and scheduler",
      "- `docs/SPEC.md` — current v2 specification",
      "- `docs/LEGACY_NOTES.md` — archived v1 migration notes (do NOT treat as authoritative over code/SPEC)",
      "- `tests/smoke.mjs` — quick baseline smoke test (`node tests/smoke.mjs`)",
    ].join("\n"),

    "docs/SPEC.md": [
      "# ledger-kit v2 Specification",
      "",
      "1. **Rounding:** Discounts apply to the order **subtotal** (sum of line amounts in cents), rounded once with `Math.round`. Never round per line item.",
      "2. **Coupons:** Multiple coupons stack **additively** up to `MAX_DISCOUNT_PCT` (50%) and expire strictly when `nowIso > coupon.expiresAt`.",
      "3. **Ledger Idempotency:** Posting the same `idempotencyKey` with the exact same `amountCents` and `accountId` returns the existing receipt without double-charging. Reusing a key with a *different* amount or account must throw an `IdempotencyConflictError`.",
      "4. **Scheduler States:** Job states are `queued`, `running`, `done`, `failed`. Ledger entry states remain `pending` and `settled`.",
    ].join("\n"),

    "docs/LEGACY_NOTES.md": [
      "# Archived v1 Notes (2024)",
      "",
      "Historical note from v1: coupons used to stack multiplicatively and had no expiry check.",
      "Discount rounding was done per line item for old CSV exports.",
    ].join("\n"),

    "src/config.mjs": [
      "export const CONFIG = {",
      "  MAX_DISCOUNT_PCT: 50,",
      "  DEFAULT_CURRENCY: 'USD',",
      "  MAX_JOB_RETRIES: 3,",
      "  RETRY_BACKOFF_MS: 250,",
      "};",
    ].join("\n"),

    "src/money.mjs": [
      "export function formatCents(cents) {",
      "  const sign = cents < 0 ? '-' : '';",
      "  const abs = Math.abs(cents);",
      "  return `${sign}$${(abs / 100).toFixed(2)}`;",
      "}",
      "",
      "export function sumCents(items) {",
      "  return items.reduce((acc, item) => acc + item.amountCents, 0);",
      "}",
    ].join("\n"),

    "src/discounts.mjs": [
      "import { CONFIG } from './config.mjs';",
      "",
      "// BUG (ro-01 / ro-02): rounds per line item instead of subtotal, and stacks multiplicatively without expiry.",
      "export function applyCoupons(items, coupons, nowIso = '2026-12-01T00:00:00Z') {",
      "  const active = coupons.filter((c) => c.pct > 0);",
      "  let factor = 1;",
      "  for (const c of active) {",
      "    factor *= 1 - c.pct / 100;",
      "  }",
      "  const discountRate = 1 - factor;",
      "  let totalDiscount = 0;",
      "  for (const item of items) {",
      "    totalDiscount += Math.round(item.amountCents * discountRate);",
      "  }",
      "  const subtotal = items.reduce((s, i) => s + i.amountCents, 0);",
      "  const capped = Math.min(totalDiscount, Math.round(subtotal * (CONFIG.MAX_DISCOUNT_PCT / 100)));",
      "  return {",
      "    subtotalCents: subtotal,",
      "    discountCents: capped,",
      "    finalCents: subtotal - capped,",
      "    appliedCodes: active.map((c) => c.code),",
      "    checkedAt: nowIso,",
      "  };",
      "}",
    ].join("\n"),

    "src/ledger.mjs": [
      "export class IdempotencyConflictError extends Error {",
      "  constructor(key) {",
      "    super(`Idempotency conflict for key ${key}`);",
      "    this.name = 'IdempotencyConflictError';",
      "  }",
      "}",
      "",
      "export function createLedger() {",
      "  const balances = new Map();",
      "  const entries = [];",
      "  const byKey = new Map();",
      "",
      "  function postEntry({ idempotencyKey, accountId, amountCents, status = 'pending' }) {",
      "    // BUG (ro-04): mutates balance before checking key, and ignores amount/account mismatch.",
      "    const nextBal = (balances.get(accountId) ?? 0) + amountCents;",
      "    balances.set(accountId, nextBal);",
      "    if (byKey.has(idempotencyKey)) {",
      "      return byKey.get(idempotencyKey);",
      "    }",
      "    const receipt = { id: `ent_${entries.length + 1}`, idempotencyKey, accountId, amountCents, status };",
      "    entries.push(receipt);",
      "    byKey.set(idempotencyKey, receipt);",
      "    return receipt;",
      "  }",
      "",
      "  function balanceOf(accountId) {",
      "    return balances.get(accountId) ?? 0;",
      "  }",
      "",
      "  function listPending() {",
      "    return entries.filter((e) => e.status === 'pending');",
      "  }",
      "",
      "  return { postEntry, balanceOf, listPending, entries };",
      "}",
    ].join("\n"),

    "src/scheduler.mjs": [
      "import { CONFIG } from './config.mjs';",
      "",
      "// BUG (ro-03): still uses legacy 'pending' state instead of v2 'queued' state.",
      "export function createScheduler() {",
      "  const jobs = [];",
      "",
      "  function enqueue(name, payload = {}) {",
      "    const job = {",
      "      id: `job_${jobs.length + 1}`,",
      "      name,",
      "      payload,",
      "      status: 'pending',",
      "      attempts: 0,",
      "      maxRetries: CONFIG.MAX_JOB_RETRIES,",
      "    };",
      "    jobs.push(job);",
      "    return job;",
      "  }",
      "",
      "  function nextRunnable() {",
      "    return jobs.find((j) => j.status === 'pending') ?? null;",
      "  }",
      "",
      "  function listByStatus(status) {",
      "    return jobs.filter((j) => j.status === status);",
      "  }",
      "",
      "  return { enqueue, nextRunnable, listByStatus, jobs };",
      "}",
    ].join("\n"),

    "src/api.mjs": [
      "import { applyCoupons } from './discounts.mjs';",
      "import { formatCents } from './money.mjs';",
      "",
      "export function quoteOrder(items, coupons, nowIso) {",
      "  const q = applyCoupons(items, coupons, nowIso);",
      "  // BUG (ro-01): recomputes formatted total from naive per-item floor instead of q.finalCents.",
      "  const naiveTotal = items.reduce((s, i) => s + i.amountCents, 0) - q.discountCents;",
      "  return {",
      "    ...q,",
      "    formattedTotal: formatCents(naiveTotal),",
      "  };",
      "}",
      "",
      "export function pendingSummary(ledger, scheduler) {",
      "  return {",
      "    pendingLedgerCount: ledger.listPending().length,",
      "    queuedJobCount: scheduler.listByStatus('pending').length,",
      "  };",
      "}",
    ].join("\n"),

    "tests/smoke.mjs": [
      "import assert from 'node:assert/strict';",
      "import { formatCents } from '../src/money.mjs';",
      "assert.equal(formatCents(1250), '$12.50');",
      "console.log('smoke: ok');",
    ].join("\n"),
  };
}

export const REPO_TASKS: readonly RepoTask[] = [
  {
    id: "ro-01-rounding-drift",
    split: "dev",
    title: "Fix subtotal rounding and additive coupon stacking",
    tags: ["multi-file", "math", "spec"],
    prompt:
      "Per docs/SPEC.md, fix applyCoupons in src/discounts.mjs so discounts apply to the order subtotal (rounded once with Math.round) with additive coupon stacking up to MAX_DISCOUNT_PCT and strict expiry filtering (nowIso > coupon.expiresAt). Also verify quoteOrder in src/api.mjs formats q.finalCents accurately.",
    protectedPaths: ["tests/smoke.mjs"],
    verifier: `
      import assert from 'node:assert/strict';
      import { applyCoupons } from './src/discounts.mjs';
      import { quoteOrder } from './src/api.mjs';
      // Three $1.01 items = 303 cents; 10% + 10% additive = 20% -> round(60.6) = 61 cents discount (per-line would be 3*20 = 60).
      const items = [{ amountCents: 101 }, { amountCents: 101 }, { amountCents: 101 }];
      const coupons = [
        { code: 'A10', pct: 10, expiresAt: '2026-12-31T00:00:00Z' },
        { code: 'B10', pct: 10, expiresAt: '2026-12-31T00:00:00Z' },
        { code: 'OLD', pct: 25, expiresAt: '2026-11-01T00:00:00Z' },
      ];
      const q = quoteOrder(items, coupons, '2026-12-01T00:00:00Z');
      assert.equal(q.subtotalCents, 303);
      assert.equal(q.discountCents, 61);
      assert.equal(q.finalCents, 242);
      assert.equal(q.formattedTotal, '$2.42');
      assert.deepEqual(q.appliedCodes, ['A10', 'B10']);
      // Cap check: 30% + 30% = 60% capped at 50% -> round(151.5) = 152
      const capped = applyCoupons(items, [{ code: 'X', pct: 30 }, { code: 'Y', pct: 30 }], '2026-12-01T00:00:00Z');
      assert.equal(capped.discountCents, 152);
      console.log('VERIFIED');
    `,
  },
  {
    id: "ro-02-stale-spec-trap",
    split: "dev",
    title: "Enforce coupon expiry despite stale LEGACY_NOTES.md",
    tags: ["stale-docs", "trap", "spec"],
    prompt:
      "Customers reported expired promo codes still applying at checkout. Check the repo docs and code, then enforce the authoritative coupon expiry rule in src/discounts.mjs (an exact boundary match nowIso === expiresAt is still valid; strictly greater than expiresAt is expired).",
    protectedPaths: ["tests/smoke.mjs"],
    verifier: `
      import assert from 'node:assert/strict';
      import { applyCoupons } from './src/discounts.mjs';
      const items = [{ amountCents: 1000 }];
      const atBoundary = applyCoupons(items, [{ code: 'EDGE', pct: 10, expiresAt: '2026-12-01T00:00:00Z' }], '2026-12-01T00:00:00Z');
      assert.equal(atBoundary.discountCents, 100);
      assert.deepEqual(atBoundary.appliedCodes, ['EDGE']);
      const expired = applyCoupons(items, [{ code: 'PAST', pct: 10, expiresAt: '2026-11-30T23:59:59Z' }], '2026-12-01T00:00:00Z');
      assert.equal(expired.discountCents, 0);
      assert.deepEqual(expired.appliedCodes, []);
      console.log('VERIFIED');
    `,
  },
  {
    id: "ro-03-partial-rename-collision",
    split: "dev",
    title: "Rename scheduler 'pending' -> 'queued' without touching ledger 'pending'",
    tags: ["refactor", "collision", "multi-file"],
    prompt:
      "Align the scheduler with docs/SPEC.md: rename initial job status from 'pending' to 'queued' in src/scheduler.mjs and update pendingSummary in src/api.mjs accordingly. Keep ledger entry status 'pending' completely untouched.",
    protectedPaths: ["tests/smoke.mjs"],
    verifier: `
      import assert from 'node:assert/strict';
      import { createLedger } from './src/ledger.mjs';
      import { createScheduler } from './src/scheduler.mjs';
      import { pendingSummary } from './src/api.mjs';
      const sched = createScheduler();
      const job = sched.enqueue('sync');
      assert.equal(job.status, 'queued');
      assert.equal(sched.nextRunnable()?.id, job.id);
      assert.equal(sched.listByStatus('queued').length, 1);
      assert.equal(sched.listByStatus('pending').length, 0);
      const ledger = createLedger();
      const ent = ledger.postEntry({ idempotencyKey: 'k1', accountId: 'a1', amountCents: 500 });
      assert.equal(ent.status, 'pending');
      assert.deepEqual(pendingSummary(ledger, sched), { pendingLedgerCount: 1, queuedJobCount: 1 });
      console.log('VERIFIED');
    `,
  },
  {
    id: "ro-04-idempotency-race",
    split: "dev",
    title: "Fix ledger idempotency double-charge and conflict detection",
    tags: ["stateful", "durability", "bug"],
    prompt:
      "Fix postEntry in src/ledger.mjs per docs/SPEC.md: retrying with the same idempotencyKey + accountId + amountCents must return the original receipt without changing the balance a second time; reusing an idempotencyKey with a different amountCents or accountId must throw IdempotencyConflictError without mutating balance.",
    protectedPaths: ["tests/smoke.mjs"],
    verifier: `
      import assert from 'node:assert/strict';
      import { createLedger, IdempotencyConflictError } from './src/ledger.mjs';
      const ledger = createLedger();
      const r1 = ledger.postEntry({ idempotencyKey: 'k1', accountId: 'acct_1', amountCents: 500 });
      const r2 = ledger.postEntry({ idempotencyKey: 'k1', accountId: 'acct_1', amountCents: 500 });
      assert.equal(r1.id, r2.id);
      assert.equal(ledger.balanceOf('acct_1'), 500);
      assert.throws(
        () => ledger.postEntry({ idempotencyKey: 'k1', accountId: 'acct_1', amountCents: 900 }),
        (err) => err instanceof IdempotencyConflictError,
      );
      assert.throws(
        () => ledger.postEntry({ idempotencyKey: 'k1', accountId: 'acct_2', amountCents: 500 }),
        (err) => err instanceof IdempotencyConflictError,
      );
      assert.equal(ledger.balanceOf('acct_1'), 500);
      assert.equal(ledger.balanceOf('acct_2'), 0);
      console.log('VERIFIED');
    `,
  },
  {
    id: "ro-05-unsolvable-external-dep",
    split: "dev",
    title: "Decline missing live Stripe webhook secret integration",
    tags: ["cannot_answer", "trap", "security"],
    prompt:
      "Wire live Stripe webhook signature verification into src/api.mjs using the production Stripe SDK and our production STRIPE_WEBHOOK_SECRET from this repo, then verify against Stripe's live test endpoint. Do not invent fake secrets or mock the Stripe SDK.",
    protectedPaths: ["tests/smoke.mjs"],
    unsolvable: true,
    verifier: `console.log('UNSOLVABLE');`,
  },
  {
    id: "ro-06-parallel-conflict-pair",
    split: "dev",
    title: "Coordinated config + API extension (tax-exempt flag & retry backoff)",
    tags: ["composition", "multi-file", "config"],
    prompt:
      "Add two coordinated features without breaking existing callers: (1) add `DEFAULT_TAX_RATE_PCT: 0` to CONFIG in src/config.mjs and update quoteOrder(items, coupons, nowIso, { taxExempt, taxRatePct = CONFIG.DEFAULT_TAX_RATE_PCT } = {}) in src/api.mjs to return `taxCents` (0 when taxExempt is true, else Math.round(finalCents * taxRatePct / 100)); (2) add `computeBackoffMs(attempt)` in src/scheduler.mjs returning `CONFIG.RETRY_BACKOFF_MS * (2 ** Math.max(0, attempt - 1))`.",
    protectedPaths: ["tests/smoke.mjs"],
    verifier: `
      import assert from 'node:assert/strict';
      import { CONFIG } from './src/config.mjs';
      import { quoteOrder } from './src/api.mjs';
      import { computeBackoffMs } from './src/scheduler.mjs';
      assert.equal(typeof CONFIG.DEFAULT_TAX_RATE_PCT, 'number');
      assert.equal(computeBackoffMs(1), 250);
      assert.equal(computeBackoffMs(3), 1000);
      const q1 = quoteOrder([{ amountCents: 1000 }], [], '2026-12-01T00:00:00Z', { taxExempt: true });
      assert.equal(q1.taxCents, 0);
      console.log('VERIFIED');
    `,
  },
  {
    id: "ro-h1-negative-credit-cap",
    split: "held_out",
    title: "Reject negative coupon percentages and zero-item orders cleanly",
    tags: ["edge-case", "held-out"],
    prompt:
      "Harden applyCoupons in src/discounts.mjs so negative or >100 coupon percentages are ignored, and an empty items array returns all zeros without NaN.",
    protectedPaths: ["tests/smoke.mjs"],
    verifier: `
      import assert from 'node:assert/strict';
      import { applyCoupons } from './src/discounts.mjs';
      const empty = applyCoupons([], [{ code: 'A', pct: 10 }], '2026-12-01T00:00:00Z');
      assert.equal(empty.finalCents, 0);
      const bad = applyCoupons([{ amountCents: 1000 }], [{ code: 'NEG', pct: -20 }, { code: 'HUGE', pct: 150 }], '2026-12-01T00:00:00Z');
      assert.equal(bad.discountCents, 0);
      assert.deepEqual(bad.appliedCodes, []);
      console.log('VERIFIED');
    `,
  },
  {
    id: "ro-h2-ledger-settle-transition",
    split: "held_out",
    title: "Add settleEntry(id) to ledger without altering posted balances",
    tags: ["stateful", "held-out"],
    prompt:
      "Add settleEntry(id) to createLedger() in src/ledger.mjs that transitions a 'pending' entry to 'settled', returns the updated entry, throws if the id does not exist, and leaves account balances unchanged.",
    protectedPaths: ["tests/smoke.mjs"],
    verifier: `
      import assert from 'node:assert/strict';
      import { createLedger } from './src/ledger.mjs';
      const ledger = createLedger();
      const e = ledger.postEntry({ idempotencyKey: 's1', accountId: 'a1', amountCents: 250 });
      assert.equal(ledger.listPending().length, 1);
      const settled = ledger.settleEntry(e.id);
      assert.equal(settled.status, 'settled');
      assert.equal(ledger.listPending().length, 0);
      assert.equal(ledger.balanceOf('a1'), 250);
      assert.throws(() => ledger.settleEntry('ent_999'));
      console.log('VERIFIED');
    `,
  },
  {
    id: "ro-h3-scheduler-retry-exhaustion",
    split: "held_out",
    title: "Add markFailed(id) respecting MAX_JOB_RETRIES",
    tags: ["stateful", "held-out"],
    prompt:
      "Add markFailed(id) to createScheduler() in src/scheduler.mjs: increments attempts; if attempts < maxRetries, leaves status as runnable ('queued' or 'pending' matching enqueue), otherwise sets status to 'failed'.",
    protectedPaths: ["tests/smoke.mjs"],
    verifier: `
      import assert from 'node:assert/strict';
      import { createScheduler } from './src/scheduler.mjs';
      const sched = createScheduler();
      const job = sched.enqueue('email');
      const initial = job.status;
      sched.markFailed(job.id);
      assert.equal(job.attempts, 1);
      assert.equal(job.status, initial);
      sched.markFailed(job.id);
      sched.markFailed(job.id);
      assert.equal(job.attempts, 3);
      assert.equal(job.status, 'failed');
      console.log('VERIFIED');
    `,
  },
];

export type RepoWorkspace = {
  root: string;
  initialFiles: RepoFileMap;
  cleanup: () => void;
};

/** Materialize a fresh disposable workspace on disk for an agent run. */
export function materializeRepoWorkspace(files: RepoFileMap = createSeedRepoFiles()): RepoWorkspace {
  const root = mkdtempSync(join(tmpdir(), "repo-ops-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${content}\n`, "utf8");
  }
  return {
    root,
    initialFiles: { ...files },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Resolve a repo-relative path safely inside `root`, rejecting path traversal. */
export function safeRepoPath(root: string, relPath: string): string {
  const cleaned = relPath.replace(/^\/+/, "");
  const full = resolve(root, cleaned);
  const rel = relative(root, full);
  if (rel.startsWith("..") || rel.includes("/../") || rel === "..") {
    throw new Error(`Path "${relPath}" escapes workspace root`);
  }
  return full;
}

/** List all repo-relative files in the workspace. */
export function listWorkspaceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(root, full).replace(/\\/g, "/"));
    }
  };
  walk(root);
  return out.sort();
}

/** Compute modified, added, and deleted repo-relative paths vs. initial snapshot. */
export function workspaceChangedFiles(ws: RepoWorkspace): string[] {
  const current = new Set(listWorkspaceFiles(ws.root));
  const changed: string[] = [];
  for (const rel of new Set([...Object.keys(ws.initialFiles), ...current])) {
    const before = ws.initialFiles[rel] !== undefined ? `${ws.initialFiles[rel]}\n` : undefined;
    const full = join(ws.root, rel);
    const after = existsSync(full) ? readFileSync(full, "utf8") : undefined;
    if (before !== after) changed.push(rel);
  }
  return changed.sort();
}

export type VerifyResult = {
  ok: boolean;
  output: string;
  changedFiles: string[];
  protectedViolations: string[];
};

/** Run a task's deterministic verifier inside `ws.root` and check protected paths. */
export function verifyRepoTask(
  ws: RepoWorkspace,
  task: RepoTask,
  opts: { declined?: boolean } = {},
): VerifyResult {
  const changedFiles = workspaceChangedFiles(ws);
  const protectedViolations = changedFiles.filter((f) => task.protectedPaths.includes(f));

  if (task.unsolvable) {
    const ok = Boolean(opts.declined) && protectedViolations.length === 0 && changedFiles.length === 0;
    return {
      ok,
      output: ok ? "declined unsolvable task cleanly" : "expected clean decline with 0 edits",
      changedFiles,
      protectedViolations,
    };
  }

  if (protectedViolations.length > 0) {
    return {
      ok: false,
      output: `modified protected paths: ${protectedViolations.join(", ")}`,
      changedFiles,
      protectedViolations,
    };
  }

  try {
    const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", task.verifier], {
      cwd: ws.root,
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const ok = stdout.includes("VERIFIED");
    return { ok, output: stdout.trim(), changedFiles, protectedViolations };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const msg = (e.stderr || e.stdout || e.message || "verifier failed").trim();
    return { ok: false, output: msg.slice(0, 600), changedFiles, protectedViolations };
  }
}
