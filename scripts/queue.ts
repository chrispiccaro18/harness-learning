// The lab queue's deterministic spine (docs/lab.md#the-queue, Thread 2 & 4).
//
// Derives open items, spend and age from append-only docs/queue.jsonl, enforces
// limits and Ground Rule 8 (pre-registered `expect` + `falsified_if` + `control`)
// at write time, ingests runner receipts (`experiments/*/receipt.json` and
// `field/*/runs/*.receipt.json`), and
// builds a single keeper digest across queue state, field claims, watch picks,
// git deltas and wall telemetry.
//
// Usage:
//   npm run queue                              # status summary
//   npm run queue -- status [--json]
//   npm run queue -- digest [--since YYYY-MM-DD] [--no-gh] [--json]
//   npm run queue -- check                    # queue lines + rioja job files
//   npm run queue -- open --from <envelope.json>
//   npm run queue -- open --kind <watch|field|lab> --ref <ref> --claim <text> \
//     --expect <text> --falsified-if <text> --control <text> --lands-in <p1,p2> ...
//   npm run queue -- ran --from-receipt <experiments/NN-name/receipt.json>
//   npm run queue -- ran --id q-004 --spent 0.42 --runs <path> --model <id> --n 10 --result <text>
//   npm run queue -- close --id q-004 --outcome <guide-changed|no-change|inconclusive> [--changed p1,p2] [--commit sha] [--record-watch]
//   npm run queue -- drop --id q-004 --reason <text>

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { VersionLine } from "../field/customer-ops/version.ts";
import { checkJobFiles, collectJobPaths } from "./rioja/job.ts";
import { appendDecision, loadSettledIds } from "./watch/decisions.ts";
import type { CrossRepoMetaArtifact, MetaTrackBCandidate } from "./watch/meta.ts";
import type { Watchlist } from "./watch/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const DEFAULT_QUEUE_FILE = join(ROOT, "docs", "queue.jsonl");

export const QUEUE_LIMITS = {
  maxOpen: 3,
  maxBudgetUsd: 10,
  maxAgeDays: 14,
} as const;

export type QueueSourceKind = "watch" | "field" | "lab";

export type QueueSource = {
  kind: QueueSourceKind;
  ref: string;
};

export type WatchBrief = {
  mechanism: string;
  baseline: string;
  env_or_trap: string;
  metric: string;
  retire_path: string;
};

export type ClosedOutcome = "guide-changed" | "no-change" | "inconclusive";

export type QueueOpenedEvent = {
  ts: string;
  id: string;
  event: "opened";
  backfilled?: boolean;
  source: QueueSource;
  claim: string;
  expect: string | null;
  falsified_if: string | null;
  note?: string;
  control: string;
  budget_usd: number;
  estimate_usd?: number;
  lands_in: string | string[];
  brief?: WatchBrief;
  detail?: string;
  data?: string;
};

export type QueueRanEvent = {
  ts: string;
  id: string;
  event: "ran";
  backfilled?: boolean;
  spent_usd: number;
  spent_note?: string;
  runs: string;
  model: string | string[];
  harness?: string;
  n: number;
  result: string;
  sweep?: SweepRef;
};

/** Ties a run to the rioja attempt that produced it (docs/ecosystem.md#runs-on-local-gpus). */
export type SweepRef = { job: string; attempt: number; run_sha256: string };

export type QueueClosedEvent = {
  ts: string;
  id: string;
  event: "closed";
  backfilled?: boolean;
  outcome: ClosedOutcome;
  changed: string[];
  commit?: string;
  note?: string;
};

export type QueueDroppedEvent = {
  ts: string;
  id: string;
  event: "dropped";
  backfilled?: boolean;
  reason: string;
};

export type QueueEvent = QueueOpenedEvent | QueueRanEvent | QueueClosedEvent | QueueDroppedEvent;

export type QueueItemStatus = "open" | "closed" | "dropped";

export type DerivedQueueItem = {
  id: string;
  status: QueueItemStatus;
  opened: QueueOpenedEvent;
  runs: QueueRanEvent[];
  terminal?: QueueClosedEvent | QueueDroppedEvent;
  spent_usd: number;
  last_ts: string;
  /** Days since `last_ts` for open items; days from `opened.ts` to `terminal.ts` otherwise. */
  age_days: number;
  expired: boolean;
  over_budget: boolean;
};

export type DerivedQueue = {
  items: DerivedQueueItem[];
  byId: Map<string, DerivedQueueItem>;
  open: DerivedQueueItem[];
  nextId: string;
  problems: string[];
};

/**
 * Lightweight handoff dropped in `experiments/<NN-name>/receipt.json` by an
 * experiment runner so the single-writer queue keeper can log `ran` (and review
 * `proposed_close`) without concurrent edits to `docs/queue.jsonl`.
 */
export type QueueReceipt = {
  id: string;
  ts?: string;
  spent_usd: number;
  spent_note?: string;
  runs: string;
  model: string | string[];
  harness?: string;
  n: number;
  result: string;
  sweep?: SweepRef;
  proposed_close?: {
    outcome: ClosedOutcome;
    changed: string[];
    commit?: string;
  };
};

export type FieldClaimEntry = {
  harness: string;
  id: string;
  ts: string;
  origin: string;
  what: string;
  eval: string;
  claim: string;
};

export type FieldPlanOpenItem = {
  harness: string;
  path: string;
  title: string;
  summary: string;
};

export type FieldClaimsReport = {
  newClaims: FieldClaimEntry[];
  watchingClaims: FieldClaimEntry[];
  planOpenItems: FieldPlanOpenItem[];
  linkedCount: number;
  ignoredCount: number;
};

export type PendingReceiptEntry = {
  path: string;
  receipt: QueueReceipt;
  problems: string[];
};

export type KeeperDigest = {
  today: string;
  since: string | null;
  queue: {
    open_count: number;
    max_open: number;
    next_id: string;
    open: {
      id: string;
      source: QueueSource;
      claim: string;
      spent_usd: number;
      budget_usd: number;
      age_days: number;
      expired: boolean;
      over_budget: boolean;
    }[];
    recent_events: QueueEvent[];
    alerts: string[];
  };
  pending_receipts: PendingReceiptEntry[];
  field_claims: FieldClaimsReport;
  watch_picks: {
    meta_file: string | null;
    candidates: MetaTrackBCandidate[];
  };
  git_deltas: {
    available: boolean;
    guides: string[];
    sources: string[];
    candidates: string[];
    ecosystem: string[];
  };
  walls: {
    tripwires: { wall: string; message: string }[];
    label_overrides: {
      available: boolean;
      note?: string;
      counts: Record<string, number>;
      prs: { number: number; title: string; labels: string[] }[];
    };
  };
};

// ── date & parsing helpers ───────────────────────────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^q-(\d{3,})$/;
const SOURCE_KINDS = new Set<QueueSourceKind>(["watch", "field", "lab"]);
const CLOSED_OUTCOMES = new Set<ClosedOutcome>(["guide-changed", "no-change", "inconclusive"]);
const WATCH_BRIEF_KEYS: readonly (keyof WatchBrief)[] = [
  "mechanism",
  "baseline",
  "env_or_trap",
  "metric",
  "retire_path",
];

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function parseUtcDay(dateStr: string): number | null {
  if (!DATE_RE.test(dateStr)) return null;
  const [y, m, d] = dateStr.split("-").map((s) => Number.parseInt(s, 10));
  if (!y || !m || !d) return null;
  const ms = Date.UTC(y, m - 1, d);
  const check = new Date(ms).toISOString().slice(0, 10);
  return check === dateStr ? ms : null;
}

export function daysBetween(fromDate: string, toDate: string): number {
  const a = parseUtcDay(fromDate);
  const b = parseUtcDay(toDate);
  if (a === null || b === null) return 0;
  return Math.floor((b - a) / 86_400_000);
}

function nonEmptyStr(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function nonEmptyStrOrList(v: unknown): boolean {
  if (nonEmptyStr(v)) return true;
  return Array.isArray(v) && v.length > 0 && v.every((x) => nonEmptyStr(x));
}

function roundUsd(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

export function parseQueueText(text: string): { events: QueueEvent[]; parseErrors: string[] } {
  const events: QueueEvent[] = [];
  const parseErrors: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        parseErrors.push(`docs/queue.jsonl:${i + 1}: line is not a JSON object`);
        continue;
      }
      events.push(parsed as QueueEvent);
    } catch (err) {
      parseErrors.push(`docs/queue.jsonl:${i + 1}: invalid JSON (${(err as Error).message})`);
    }
  }
  return { events, parseErrors };
}

export function readQueueEvents(filePath = DEFAULT_QUEUE_FILE): QueueEvent[] {
  if (!existsSync(filePath)) return [];
  const { events, parseErrors } = parseQueueText(readFileSync(filePath, "utf8"));
  if (parseErrors.length > 0) throw new Error(parseErrors.join("\n"));
  return events;
}

// ── validation & pure reducer ────────────────────────────────────────────────

export function validateOpenedEvent(ev: QueueOpenedEvent, where: string): string[] {
  const errs: string[] = [];
  if (parseUtcDay(ev.ts) === null) errs.push(`${where}: invalid ts "${String(ev.ts)}" (expected YYYY-MM-DD)`);
  if (!ID_RE.test(ev.id ?? "")) errs.push(`${where}: invalid id "${String(ev.id)}" (expected q-NNN)`);
  if (!ev.source || typeof ev.source !== "object" || !SOURCE_KINDS.has(ev.source.kind)) {
    errs.push(`${where} (${ev.id}): source.kind must be watch, field or lab`);
  } else if (!nonEmptyStr(ev.source.ref)) {
    errs.push(`${where} (${ev.id}): source.ref must be a non-empty string`);
  }
  if (!nonEmptyStr(ev.claim)) errs.push(`${where} (${ev.id}): claim is required`);
  if (!ev.backfilled) {
    if (!nonEmptyStr(ev.expect)) {
      errs.push(`${where} (${ev.id}): expect is required before running (Ground Rule 8)`);
    }
    if (!nonEmptyStr(ev.falsified_if)) {
      errs.push(`${where} (${ev.id}): falsified_if is required before running (Ground Rule 8)`);
    }
  } else {
    if (ev.expect !== null && !nonEmptyStr(ev.expect)) {
      errs.push(`${where} (${ev.id}): backfilled expect must be null or non-empty string`);
    }
    if (ev.falsified_if !== null && !nonEmptyStr(ev.falsified_if)) {
      errs.push(`${where} (${ev.id}): backfilled falsified_if must be null or non-empty string`);
    }
  }
  if (!nonEmptyStr(ev.control)) {
    errs.push(`${where} (${ev.id}): control is required (a control must run in the same sweep)`);
  }
  if (typeof ev.budget_usd !== "number" || !Number.isFinite(ev.budget_usd) || ev.budget_usd <= 0) {
    errs.push(`${where} (${ev.id}): budget_usd must be a positive number`);
  } else if (ev.budget_usd > QUEUE_LIMITS.maxBudgetUsd) {
    errs.push(
      `${where} (${ev.id}): budget_usd $${ev.budget_usd} exceeds the $${QUEUE_LIMITS.maxBudgetUsd} per-hypothesis limit`,
    );
  }
  if (ev.estimate_usd !== undefined) {
    if (typeof ev.estimate_usd !== "number" || !Number.isFinite(ev.estimate_usd) || ev.estimate_usd < 0) {
      errs.push(`${where} (${ev.id}): estimate_usd must be a non-negative number`);
    } else if (typeof ev.budget_usd === "number" && ev.estimate_usd > ev.budget_usd) {
      errs.push(
        `${where} (${ev.id}): estimate_usd ($${ev.estimate_usd}) exceeds budget_usd ($${ev.budget_usd}); narrow the sweep or drop it`,
      );
    }
  }
  if (!nonEmptyStrOrList(ev.lands_in)) {
    errs.push(`${where} (${ev.id}): lands_in must name at least one guide, source or candidate path`);
  }

  const kind = ev.source?.kind;
  if (kind === "watch") {
    if (!ev.brief || typeof ev.brief !== "object") {
      errs.push(`${where} (${ev.id}): watch items require a brief object`);
    } else {
      for (const k of WATCH_BRIEF_KEYS) {
        if (!nonEmptyStr(ev.brief[k])) {
          errs.push(`${where} (${ev.id}): watch brief.${k} must be a non-empty string`);
        }
      }
    }
  } else if (kind === "field") {
    if (!nonEmptyStr(ev.detail)) errs.push(`${where} (${ev.id}): field items require a non-empty detail`);
    if (!nonEmptyStr(ev.data)) errs.push(`${where} (${ev.id}): field items require a non-empty data pointer`);
  } else if (kind === "lab") {
    if (!nonEmptyStr(ev.detail)) errs.push(`${where} (${ev.id}): lab items require a non-empty detail`);
  }
  return errs;
}

export function validateRanEvent(ev: QueueRanEvent, where: string): string[] {
  const errs: string[] = [];
  if (parseUtcDay(ev.ts) === null) errs.push(`${where}: invalid ts "${String(ev.ts)}" (expected YYYY-MM-DD)`);
  if (!ID_RE.test(ev.id ?? "")) errs.push(`${where}: invalid id "${String(ev.id)}"`);
  if (typeof ev.spent_usd !== "number" || !Number.isFinite(ev.spent_usd) || ev.spent_usd < 0) {
    errs.push(`${where} (${ev.id}): spent_usd must be a non-negative number`);
  }
  if (!nonEmptyStr(ev.runs)) errs.push(`${where} (${ev.id}): runs path is required`);
  if (!nonEmptyStrOrList(ev.model)) errs.push(`${where} (${ev.id}): model must be a non-empty string or string[]`);
  if (typeof ev.n !== "number" || !Number.isInteger(ev.n) || ev.n < 1) {
    errs.push(`${where} (${ev.id}): n (runs per cell) must be a positive integer`);
  }
  if (!nonEmptyStr(ev.result)) errs.push(`${where} (${ev.id}): result summary is required`);
  if (ev.sweep !== undefined) errs.push(...validateSweepRef(ev.sweep, `${where} (${ev.id})`));
  return errs;
}

export function validateClosedEvent(ev: QueueClosedEvent, where: string): string[] {
  const errs: string[] = [];
  if (parseUtcDay(ev.ts) === null) errs.push(`${where}: invalid ts "${String(ev.ts)}" (expected YYYY-MM-DD)`);
  if (!ID_RE.test(ev.id ?? "")) errs.push(`${where}: invalid id "${String(ev.id)}"`);
  if (!CLOSED_OUTCOMES.has(ev.outcome)) {
    errs.push(`${where} (${ev.id}): outcome must be guide-changed, no-change or inconclusive`);
  }
  if (!Array.isArray(ev.changed) || !ev.changed.every((c) => nonEmptyStr(c))) {
    errs.push(`${where} (${ev.id}): changed must be an array of file paths`);
  } else if (ev.outcome === "guide-changed" && ev.changed.length === 0) {
    errs.push(`${where} (${ev.id}): outcome "guide-changed" requires at least one path in changed`);
  }
  return errs;
}

export function validateDroppedEvent(ev: QueueDroppedEvent, where: string): string[] {
  const errs: string[] = [];
  if (parseUtcDay(ev.ts) === null) errs.push(`${where}: invalid ts "${String(ev.ts)}" (expected YYYY-MM-DD)`);
  if (!ID_RE.test(ev.id ?? "")) errs.push(`${where}: invalid id "${String(ev.id)}"`);
  if (!nonEmptyStr(ev.reason)) errs.push(`${where} (${ev.id}): dropped event requires a non-empty reason`);
  return errs;
}

export function deriveQueue(events: readonly QueueEvent[], today = todayIso()): DerivedQueue {
  const problems: string[] = [];
  const byId = new Map<string, DerivedQueueItem>();
  let maxNum = 0;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    const where = `docs/queue.jsonl line ${i + 1}`;
    const m = ID_RE.exec(ev.id ?? "");
    if (m) maxNum = Math.max(maxNum, Number.parseInt(m[1]!, 10));

    if (ev.event === "opened") {
      problems.push(...validateOpenedEvent(ev, where));
      if (byId.has(ev.id)) {
        problems.push(`${where}: duplicate opened event for ${ev.id}`);
        continue;
      }
      byId.set(ev.id, {
        id: ev.id,
        status: "open",
        opened: ev,
        runs: [],
        spent_usd: 0,
        last_ts: ev.ts,
        age_days: 0,
        expired: false,
        over_budget: false,
      });
    } else if (ev.event === "ran") {
      problems.push(...validateRanEvent(ev, where));
      const item = byId.get(ev.id);
      if (!item) {
        problems.push(`${where}: ran event for unknown id ${ev.id}`);
        continue;
      }
      if (item.status !== "open") {
        problems.push(`${where}: ran event after ${ev.id} was already ${item.status}`);
      }
      if (parseUtcDay(ev.ts) !== null && parseUtcDay(item.last_ts) !== null && ev.ts < item.last_ts) {
        problems.push(`${where} (${ev.id}): ts ${ev.ts} precedes previous event ${item.last_ts}`);
      }
      item.runs.push(ev);
      item.spent_usd = roundUsd(item.spent_usd + (typeof ev.spent_usd === "number" ? ev.spent_usd : 0));
      item.last_ts = ev.ts;
    } else if (ev.event === "closed") {
      problems.push(...validateClosedEvent(ev, where));
      const item = byId.get(ev.id);
      if (!item) {
        problems.push(`${where}: closed event for unknown id ${ev.id}`);
        continue;
      }
      if (item.status !== "open") {
        problems.push(`${where}: closed event after ${ev.id} was already ${item.status}`);
      }
      if (item.runs.length === 0) {
        problems.push(`${where} (${ev.id}): closed without any ran event (use dropped if it never ran)`);
      }
      if (parseUtcDay(ev.ts) !== null && parseUtcDay(item.last_ts) !== null && ev.ts < item.last_ts) {
        problems.push(`${where} (${ev.id}): ts ${ev.ts} precedes previous event ${item.last_ts}`);
      }
      item.status = "closed";
      item.terminal = ev;
      item.last_ts = ev.ts;
    } else if (ev.event === "dropped") {
      problems.push(...validateDroppedEvent(ev, where));
      const item = byId.get(ev.id);
      if (!item) {
        problems.push(`${where}: dropped event for unknown id ${ev.id}`);
        continue;
      }
      if (item.status !== "open") {
        problems.push(`${where}: dropped event after ${ev.id} was already ${item.status}`);
      }
      if (parseUtcDay(ev.ts) !== null && parseUtcDay(item.last_ts) !== null && ev.ts < item.last_ts) {
        problems.push(`${where} (${ev.id}): ts ${ev.ts} precedes previous event ${item.last_ts}`);
      }
      item.status = "dropped";
      item.terminal = ev;
      item.last_ts = ev.ts;
    } else {
      problems.push(`${where}: unknown event "${String((ev as { event?: unknown }).event)}"`);
    }
  }

  const items = [...byId.values()];
  for (const item of items) {
    if (item.status === "open") {
      item.age_days = Math.max(0, daysBetween(item.last_ts, today));
      item.expired = item.age_days > QUEUE_LIMITS.maxAgeDays;
    } else {
      item.age_days = Math.max(0, daysBetween(item.opened.ts, item.last_ts));
      item.expired = false;
    }
    const cap = Math.min(item.opened.budget_usd, QUEUE_LIMITS.maxBudgetUsd);
    item.over_budget = item.spent_usd > cap;
    if (item.over_budget && (item.status === "open" || item.spent_usd > QUEUE_LIMITS.maxBudgetUsd)) {
      problems.push(
        `${item.id}: cumulative spend $${item.spent_usd} exceeds its $${cap} budget (${item.status})`,
      );
    }
    if (item.expired) {
      problems.push(
        `${item.id}: open and untouched for ${item.age_days} days since ${item.last_ts} (limit ${QUEUE_LIMITS.maxAgeDays} days; drop or run it)`,
      );
    }
  }

  const open = items.filter((i) => i.status === "open");
  if (open.length > QUEUE_LIMITS.maxOpen) {
    problems.push(
      `${open.length} hypotheses are open (${open.map((o) => o.id).join(", ")}), exceeding the limit of ${QUEUE_LIMITS.maxOpen}`,
    );
  }

  const nextId = `q-${String(maxNum + 1).padStart(3, "0")}`;
  return { items, byId, open, nextId, problems };
}

export function checkQueueText(text: string, today = todayIso()): string[] {
  const { events, parseErrors } = parseQueueText(text);
  const derived = deriveQueue(events, today);
  return [...parseErrors, ...derived.problems];
}

// ── receipt validation & lookup ──────────────────────────────────────────────

const SWEEP_JOB_RE = /^q-\d{3,}(?:\.[a-z0-9-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export function validateSweepRef(sweep: unknown, where: string): string[] {
  const s = sweep as SweepRef | null;
  if (!s || typeof s !== "object" || Array.isArray(s)) return [`${where}: sweep must be an object { job, attempt, run_sha256 }`];
  const problems: string[] = [];
  if (typeof s.job !== "string" || !SWEEP_JOB_RE.test(s.job)) problems.push(`${where}: sweep.job must be a rioja job id like q-009`);
  if (typeof s.attempt !== "number" || !Number.isInteger(s.attempt) || s.attempt < 1) {
    problems.push(`${where}: sweep.attempt must be a positive integer`);
  }
  if (typeof s.run_sha256 !== "string" || !SHA256_RE.test(s.run_sha256)) {
    problems.push(`${where}: sweep.run_sha256 must be 64 lowercase hex characters`);
  }
  return problems;
}

export function validateReceipt(receipt: unknown, where = "receipt.json"): { receipt?: QueueReceipt; problems: string[] } {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    return { problems: [`${where}: receipt must be a JSON object`] };
  }
  const r = receipt as QueueReceipt;
  const problems: string[] = [];
  if (!ID_RE.test(r.id ?? "")) problems.push(`${where}: invalid id "${String(r.id)}" (expected q-NNN)`);
  if (r.ts !== undefined && parseUtcDay(r.ts) === null) {
    problems.push(`${where}: invalid ts "${String(r.ts)}" (expected YYYY-MM-DD)`);
  }
  if (typeof r.spent_usd !== "number" || !Number.isFinite(r.spent_usd) || r.spent_usd < 0) {
    problems.push(`${where}: spent_usd must be a non-negative number`);
  }
  if (!nonEmptyStr(r.runs)) problems.push(`${where}: runs path is required`);
  if (!nonEmptyStrOrList(r.model)) problems.push(`${where}: model must be a non-empty string or string[]`);
  if (typeof r.n !== "number" || !Number.isInteger(r.n) || r.n < 1) {
    problems.push(`${where}: n (runs per cell) must be a positive integer`);
  }
  if (!nonEmptyStr(r.result)) problems.push(`${where}: result summary is required`);
  if (r.sweep !== undefined) problems.push(...validateSweepRef(r.sweep, where));
  if (r.proposed_close !== undefined) {
    if (!r.proposed_close || typeof r.proposed_close !== "object") {
      problems.push(`${where}: proposed_close must be an object`);
    } else {
      if (!CLOSED_OUTCOMES.has(r.proposed_close.outcome)) {
        problems.push(`${where}: proposed_close.outcome must be guide-changed, no-change or inconclusive`);
      }
      if (!Array.isArray(r.proposed_close.changed) || !r.proposed_close.changed.every((c) => nonEmptyStr(c))) {
        problems.push(`${where}: proposed_close.changed must be an array of paths`);
      } else if (r.proposed_close.outcome === "guide-changed" && r.proposed_close.changed.length === 0) {
        problems.push(`${where}: proposed_close "guide-changed" requires at least one path in changed`);
      }
    }
  }
  return problems.length === 0 ? { receipt: r, problems } : { problems };
}

/** Whether `receipt` has already been logged as a `ran` event on its queue item. */
export function isReceiptLogged(derived: DerivedQueue, receipt: Pick<QueueReceipt, "id" | "runs">): boolean {
  const item = derived.byId.get(receipt.id);
  if (!item) return false;
  return item.runs.some((r) => r.runs === receipt.runs);
}

/**
 * Check whether an experiment directory holds an unlogged `receipt.json`.
 * Used by `scripts/retire.ts` so `npm run retire` refuses to delete a run's
 * receipt before the queue keeper records it in `docs/queue.jsonl`.
 */
export function unloggedReceiptBlocker(root: string, expRel: string, queueFile = join(root, "docs", "queue.jsonl")): string | null {
  const receiptRel = posix.join(expRel.replaceAll("\\", "/"), "receipt.json");
  const receiptAbs = join(root, receiptRel);
  if (!existsSync(receiptAbs)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(receiptAbs, "utf8"));
  } catch (err) {
    return `${receiptRel} has invalid JSON (${(err as Error).message}); fix or log it in docs/queue.jsonl before retiring`;
  }
  const { receipt, problems } = validateReceipt(parsed, receiptRel);
  if (!receipt) {
    return `${receiptRel} is malformed (${problems[0]}); fix and log it in docs/queue.jsonl before retiring`;
  }
  const derived = deriveQueue(readQueueEvents(queueFile));
  if (isReceiptLogged(derived, receipt)) return null;
  return (
    `${receiptRel} for ${receipt.id} has not been logged in docs/queue.jsonl yet.\n` +
    `  Log it first with: npm run queue -- ran --from-receipt ${receiptRel}`
  );
}

function collectReceiptPaths(root: string): string[] {
  const relPaths: string[] = [];
  const expDir = join(root, "experiments");
  if (existsSync(expDir)) {
    const dirs = readdirSync(expDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const d of dirs) {
      const dirAbs = join(expDir, d);
      const files = readdirSync(dirAbs, { withFileTypes: true })
        .filter((f) => f.isFile() && (f.name === "receipt.json" || f.name.endsWith(".receipt.json")))
        .map((f) => f.name)
        .sort();
      for (const f of files) {
        relPaths.push(posix.join("experiments", d, f));
      }
    }
  }
  const fieldDir = join(root, "field");
  if (existsSync(fieldDir)) {
    const harnesses = readdirSync(fieldDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const h of harnesses) {
      const runsDir = join(fieldDir, h, "runs");
      if (!existsSync(runsDir)) continue;
      const files = readdirSync(runsDir, { withFileTypes: true })
        .filter((f) => f.isFile() && f.name.endsWith(".receipt.json"))
        .map((f) => f.name)
        .sort();
      for (const f of files) {
        relPaths.push(posix.join("field", h, "runs", f));
      }
    }
  }
  const labRunsDir = join(root, "scripts", "sweeps", "runs");
  if (existsSync(labRunsDir)) {
    const files = readdirSync(labRunsDir, { withFileTypes: true })
      .filter((f) => f.isFile() && f.name.endsWith(".receipt.json"))
      .map((f) => f.name)
      .sort();
    for (const f of files) {
      relPaths.push(posix.join("scripts", "sweeps", "runs", f));
    }
  }
  return relPaths;
}

export function scanPendingReceipts(root: string, derived: DerivedQueue): PendingReceiptEntry[] {
  const pending: PendingReceiptEntry[] = [];
  for (const relPath of collectReceiptPaths(root)) {
    const absPath = join(root, relPath);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(absPath, "utf8"));
    } catch (err) {
      pending.push({
        path: relPath,
        receipt: { id: "?", spent_usd: 0, runs: "", model: "", n: 0, result: "" },
        problems: [`${relPath}: invalid JSON (${(err as Error).message})`],
      });
      continue;
    }
    const { receipt, problems } = validateReceipt(raw, relPath);
    if (receipt && isReceiptLogged(derived, receipt)) continue;
    pending.push({
      path: relPath,
      receipt: (raw as QueueReceipt) ?? { id: "?", spent_usd: 0, runs: "", model: "", n: 0, result: "" },
      problems,
    });
  }
  return pending;
}

// ── field claims & watch intake ──────────────────────────────────────────────

const SELF_DISPOSED_CLAIM_RE = /^(none|domain[- ]only|from the lab)\b/i;

export function isSelfDisposedVersion(v: Pick<VersionLine, "origin" | "claim">): boolean {
  if (v.origin === "lab-upgrade") return true;
  return SELF_DISPOSED_CLAIM_RE.test(v.claim.trim());
}

export function isVersionLinkedToQueue(harness: string, versionId: string, items: readonly DerivedQueueItem[]): boolean {
  const tag = `${harness}@${versionId}`;
  return items.some(
    (item) =>
      item.opened.source.kind === "field" &&
      (item.opened.source.ref === tag || item.opened.source.ref.includes(versionId)),
  );
}

export function classifyFieldClaims(
  harnesses: readonly { harness: string; versions: readonly VersionLine[] }[],
  queueItems: readonly DerivedQueueItem[],
  since: string | null,
  planOpenItems: readonly FieldPlanOpenItem[] = [],
): FieldClaimsReport {
  const newClaims: FieldClaimEntry[] = [];
  const watchingClaims: FieldClaimEntry[] = [];
  let linkedCount = 0;
  let ignoredCount = 0;

  for (const { harness, versions } of harnesses) {
    for (const v of versions) {
      if (isSelfDisposedVersion(v)) {
        ignoredCount++;
        continue;
      }
      if ((v.lab !== null && v.lab.trim() !== "") || isVersionLinkedToQueue(harness, v.id, queueItems)) {
        linkedCount++;
        continue;
      }
      const entry: FieldClaimEntry = {
        harness,
        id: v.id,
        ts: v.ts,
        origin: v.origin,
        what: v.what,
        eval: v.eval,
        claim: v.claim,
      };
      if (!since || v.ts >= since) newClaims.push(entry);
      else watchingClaims.push(entry);
    }
  }
  return { newClaims, watchingClaims, planOpenItems: [...planOpenItems], linkedCount, ignoredCount };
}

/**
 * Extract top-level bullets under `## Open` in `field/<harness>/PLAN.md`,
 * skipping items already referenced in `queue.jsonl`.
 */
export function scanFieldPlanOpenItems(
  root: string,
  queueItems: readonly DerivedQueueItem[],
): FieldPlanOpenItem[] {
  const fieldDir = join(root, "field");
  if (!existsSync(fieldDir)) return [];
  const out: FieldPlanOpenItem[] = [];
  const names = readdirSync(fieldDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  for (const harness of names) {
    const relPlan = posix.join("field", harness, "PLAN.md");
    const absPlan = join(root, relPlan);
    if (!existsSync(absPlan)) continue;
    const lines = readFileSync(absPlan, "utf8").split(/\r?\n/);
    const openIdx = lines.findIndex((l) => /^##\s+Open\s*$/i.test(l));
    if (openIdx === -1) continue;

    const bullets: string[][] = [];
    for (let i = openIdx + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (/^##\s+/.test(line)) break;
      if (/^-\s+/.test(line)) {
        bullets.push([line.replace(/^-\s+/, "")]);
      } else if (bullets.length > 0 && /^\s+\S/.test(line)) {
        bullets[bullets.length - 1]!.push(line.trim());
      }
    }

    for (const rawLines of bullets) {
      const joined = rawLines.join(" ").replace(/\s+/g, " ").trim();
      if (!joined) continue;
      const bold = /^\*\*(.+?)\*\*(?:\s*(.*))?$/.exec(joined);
      const rawTitle = (bold ? bold[1]! : (joined.split(/(?<=\.)\s+/)[0] ?? joined)).replace(/\.$/, "").trim();
      const rest = bold ? (bold[2] ?? "").trim() : joined;
      const summary = rest.length > 180 ? `${rest.slice(0, 177)}...` : rest;
      const refPath = `${relPlan}#open`;

      const titleNorm = rawTitle.replace(/`/g, "").toLowerCase();
      const alreadyQueued = queueItems.some((item) => {
        if (item.opened.source.kind !== "field") return false;
        const ref = item.opened.source.ref.toLowerCase();
        if (!ref.includes(relPlan.toLowerCase()) && !ref.includes(harness.toLowerCase())) return false;
        const hay = `${ref} ${item.opened.claim} ${item.opened.detail ?? ""}`.replace(/`/g, "").toLowerCase();
        return hay.includes(titleNorm);
      });
      if (alreadyQueued) continue;

      out.push({ harness, path: refPath, title: rawTitle, summary });
    }
  }
  return out;
}

export function readFieldHarnesses(root: string): { harness: string; versions: VersionLine[] }[] {
  const fieldDir = join(root, "field");
  if (!existsSync(fieldDir)) return [];
  const out: { harness: string; versions: VersionLine[] }[] = [];
  const names = readdirSync(fieldDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const harness of names) {
    const vFile = join(fieldDir, harness, "versions.jsonl");
    if (!existsSync(vFile)) continue;
    const versions = readFileSync(vFile, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as VersionLine);
    out.push({ harness, versions });
  }
  return out;
}

export function latestSinceFromChanges(changesPath: string): string | null {
  if (!existsSync(changesPath)) return null;
  const m = readFileSync(changesPath, "utf8").match(/^##\s+(\d{4}-\d{2}-\d{2})\b/m);
  return m?.[1] ?? null;
}

/**
 * In a linked git worktree, resolve the main checkout's root directory (same
 * convention as `./run`), or null if `root` is already the main checkout or not git.
 */
export function resolveMainCheckoutRoot(root: string): string | null {
  try {
    const commonGit = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (!commonGit || basename(commonGit) !== ".git") return null;
    const mainRoot = dirname(commonGit);
    return resolve(mainRoot) === resolve(root) ? null : mainRoot;
  } catch {
    return null;
  }
}

export function loadUnqueuedWatchPicks(
  root: string,
  queueItems: readonly DerivedQueueItem[],
  fallbackRoot: string | null = resolveMainCheckoutRoot(root),
): { meta_file: string | null; candidates: MetaTrackBCandidate[] } {
  const findLatestMeta = (base: string): { dir: string; file: string } | null => {
    const dir = join(base, "scratch", "meta");
    if (!existsSync(dir)) return null;
    const latest = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .at(-1);
    return latest ? { dir, file: latest } : null;
  };

  const localHit = findLatestMeta(root);
  const fallbackHit = !localHit && fallbackRoot ? findLatestMeta(fallbackRoot) : null;
  const hit = localHit ?? fallbackHit;
  if (!hit) return { meta_file: null, candidates: [] };

  const relMeta = localHit
    ? posix.join("scratch", "meta", hit.file)
    : `${posix.join("scratch", "meta", hit.file)} (main checkout)`;
  const artifact = JSON.parse(readFileSync(join(hit.dir, hit.file), "utf8")) as CrossRepoMetaArtifact;
  const picks = artifact.synthesis?.top_track_b_candidates ?? [];
  const decisionPaths = [
    join(root, "watch", "decisions.jsonl"),
    ...(fallbackRoot ? [join(fallbackRoot, "watch", "decisions.jsonl")] : []),
  ];
  const candidates = picks.filter((cand) => {
    for (const dp of decisionPaths) {
      if (loadSettledIds(dp, cand.repo).has(cand.id)) return false;
    }
    const alreadyQueued = queueItems.some(
      (item) => item.opened.source.kind === "watch" && item.opened.source.ref.includes(cand.id),
    );
    return !alreadyQueued;
  });
  return { meta_file: relMeta, candidates };
}

// ── write operations (enforcing limits & Ground Rule 8) ──────────────────────

export type OpenInput = Omit<QueueOpenedEvent, "event" | "id" | "ts" | "budget_usd"> & {
  ts?: string;
  budget_usd?: number;
};

export function prepareOpenEvent(
  derived: DerivedQueue,
  input: OpenInput,
  today = todayIso(),
): QueueOpenedEvent {
  if (derived.open.length >= QUEUE_LIMITS.maxOpen) {
    const openSummary = derived.open
      .map((o) => `${o.id} (${o.age_days}d, $${o.spent_usd}/$${o.opened.budget_usd})`)
      .join(", ");
    throw new Error(
      `Cannot open a new hypothesis: ${derived.open.length} are already open (${openSummary}), matching the limit of ${QUEUE_LIMITS.maxOpen}.\n` +
        `Close or drop an open item first (for example one past ${QUEUE_LIMITS.maxAgeDays} days untouched).`,
    );
  }
  const ev: QueueOpenedEvent = {
    ts: input.ts ?? today,
    id: derived.nextId,
    event: "opened",
    ...(input.backfilled ? { backfilled: true } : {}),
    source: input.source,
    claim: input.claim,
    expect: input.expect,
    falsified_if: input.falsified_if,
    ...(input.note ? { note: input.note } : {}),
    control: input.control,
    budget_usd: input.budget_usd ?? QUEUE_LIMITS.maxBudgetUsd,
    ...(input.estimate_usd !== undefined ? { estimate_usd: input.estimate_usd } : {}),
    lands_in: input.lands_in,
    ...(input.brief ? { brief: input.brief } : {}),
    ...(input.detail !== undefined ? { detail: input.detail } : {}),
    ...(input.data !== undefined ? { data: input.data } : {}),
  };
  const problems = validateOpenedEvent(ev, "open");
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return ev;
}

export type RanInput = Omit<QueueRanEvent, "event" | "ts"> & { ts?: string };

export function prepareRanEvent(
  derived: DerivedQueue,
  input: RanInput,
  today = todayIso(),
): { event: QueueRanEvent; warning?: string } {
  const item = derived.byId.get(input.id);
  if (!item) throw new Error(`Unknown queue id "${input.id}". Run "npm run queue -- status" to see active IDs.`);
  if (item.status !== "open") {
    throw new Error(`Cannot log a run on ${input.id}: it is already ${item.status}.`);
  }
  const cap = Math.min(item.opened.budget_usd, QUEUE_LIMITS.maxBudgetUsd);
  if (item.spent_usd >= cap) {
    throw new Error(
      `Cannot log another sweep on ${input.id}: it has already spent $${item.spent_usd} of its $${cap} budget. Close or drop it instead.`,
    );
  }
  const ev: QueueRanEvent = {
    ts: input.ts ?? today,
    id: input.id,
    event: "ran",
    ...(input.backfilled ? { backfilled: true } : {}),
    spent_usd: input.spent_usd,
    ...(input.spent_note ? { spent_note: input.spent_note } : {}),
    runs: input.runs,
    model: input.model,
    ...(input.harness ? { harness: input.harness } : {}),
    n: input.n,
    result: input.result,
    ...(input.sweep ? { sweep: input.sweep } : {}),
  };
  const problems = validateRanEvent(ev, "ran");
  if (ev.ts < item.last_ts) {
    problems.push(`ran (${ev.id}): ts ${ev.ts} precedes previous event ${item.last_ts}`);
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));

  const nextSpent = roundUsd(item.spent_usd + ev.spent_usd);
  const warning =
    nextSpent >= cap
      ? `Warning: ${ev.id} has now spent $${nextSpent} of its $${cap} budget; close or drop it before any further sweep.`
      : undefined;
  return { event: ev, ...(warning ? { warning } : {}) };
}

export type CloseInput = Omit<QueueClosedEvent, "event" | "ts"> & { ts?: string };

export function prepareCloseEvent(
  derived: DerivedQueue,
  input: CloseInput,
  today = todayIso(),
): QueueClosedEvent {
  const item = derived.byId.get(input.id);
  if (!item) throw new Error(`Unknown queue id "${input.id}".`);
  if (item.status !== "open") {
    throw new Error(`Cannot close ${input.id}: it is already ${item.status}.`);
  }
  if (item.runs.length === 0) {
    throw new Error(
      `Cannot close ${input.id}: no "ran" event has been logged for it yet. Log its run first, or use "drop" if it never ran.`,
    );
  }
  const ev: QueueClosedEvent = {
    ts: input.ts ?? today,
    id: input.id,
    event: "closed",
    ...(input.backfilled ? { backfilled: true } : {}),
    outcome: input.outcome,
    changed: input.changed,
    ...(input.commit ? { commit: input.commit } : {}),
    ...(input.note ? { note: input.note } : {}),
  };
  const problems = validateClosedEvent(ev, "close");
  if (ev.ts < item.last_ts) {
    problems.push(`close (${ev.id}): ts ${ev.ts} precedes previous event ${item.last_ts}`);
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return ev;
}

export type DropInput = Omit<QueueDroppedEvent, "event" | "ts"> & { ts?: string };

export function prepareDropEvent(
  derived: DerivedQueue,
  input: DropInput,
  today = todayIso(),
): QueueDroppedEvent {
  const item = derived.byId.get(input.id);
  if (!item) throw new Error(`Unknown queue id "${input.id}".`);
  if (item.status !== "open") {
    throw new Error(`Cannot drop ${input.id}: it is already ${item.status}.`);
  }
  const ev: QueueDroppedEvent = {
    ts: input.ts ?? today,
    id: input.id,
    event: "dropped",
    ...(input.backfilled ? { backfilled: true } : {}),
    reason: input.reason,
  };
  const problems = validateDroppedEvent(ev, "drop");
  if (ev.ts < item.last_ts) {
    problems.push(`drop (${ev.id}): ts ${ev.ts} precedes previous event ${item.last_ts}`);
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return ev;
}

export function appendQueueEvent(filePath: string, event: QueueEvent): void {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, JSON.stringify(event) + "\n", "utf8");
}

/** Parse `"openclaw pr:#210125"` or `"anomalyco/opencode commit:0d11353"` into `{ repo, id }`. */
export function parseWatchRef(ref: string): { repo: string; id: string } | null {
  const m = /^(\S+)\s+(\S+)$/.exec(ref.trim());
  if (!m) return null;
  return { repo: m[1]!, id: m[2]! };
}

// ── digest & formatting ──────────────────────────────────────────────────────

const OVERRIDE_LABELS = ["walls-change", "kit-reviewed", "big-slice"] as const;

function tryGitLog(root: string, since: string | null, paths: readonly string[]): { ok: boolean; lines: string[] } {
  try {
    const args = ["log", "--oneline", ...(since ? [`--since=${since}`] : ["-n", "15"]), "--", ...paths];
    const out = execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return { ok: true, lines: out ? out.split("\n") : [] };
  } catch {
    return { ok: false, lines: [] };
  }
}

function collectLabelOverrides(
  root: string,
  since: string | null,
  skipGh: boolean,
): KeeperDigest["walls"]["label_overrides"] {
  const counts: Record<string, number> = { "walls-change": 0, "kit-reviewed": 0, "big-slice": 0 };
  if (skipGh) return { available: false, note: "skipped (--no-gh)", counts, prs: [] };
  try {
    const search = since ? `merged:>=${since}` : "is:merged";
    const out = execFileSync(
      "gh",
      ["pr", "list", "--state", "merged", "--limit", "100", "--search", search, "--json", "number,title,labels"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const raw = JSON.parse(out) as { number: number; title: string; labels: { name: string }[] }[];
    const prs: { number: number; title: string; labels: string[] }[] = [];
    for (const pr of raw) {
      const matched = pr.labels.map((l) => l.name).filter((n) => (OVERRIDE_LABELS as readonly string[]).includes(n));
      if (matched.length > 0) {
        for (const lbl of matched) counts[lbl] = (counts[lbl] ?? 0) + 1;
        prs.push({ number: pr.number, title: pr.title, labels: matched });
      }
    }
    return { available: true, counts, prs };
  } catch {
    return {
      available: false,
      note: "gh unavailable or unauthenticated; run outside sandbox or inspect GitHub PRs for label counts",
      counts,
      prs: [],
    };
  }
}

async function collectTripwires(root: string): Promise<{ wall: string; message: string }[]> {
  try {
    const checks = await import("./walls/checks.ts");
    let repo: ReturnType<typeof checks.gitRepo>;
    try {
      execFileSync("git", ["rev-parse", "--git-dir"], { cwd: root, stdio: "ignore" });
      repo = checks.gitRepo(root);
    } catch {
      repo = walkRepoFallback(root);
    }
    return [
      ...checks.w4GuideRefs(repo),
      ...checks.w8DeadExports(repo),
      ...checks.wQueueLimits(repo),
    ];
  } catch {
    return [];
  }
}

function walkRepoFallback(root: string): { files: readonly string[]; read(p: string): string; commitHas(): boolean } {
  const skip = new Set([".git", "node_modules", "scratch", "state", "traces"]);
  const files: string[] = [];
  const walk = (relDir: string) => {
    const abs = relDir ? join(root, relDir) : root;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) files.push(rel);
    }
  };
  walk("");
  files.sort();
  return {
    files,
    read: (p) => readFileSync(join(root, p), "utf8"),
    commitHas: () => false,
  };
}

export async function buildKeeperDigest(opts: {
  root?: string;
  queueFile?: string;
  since?: string;
  today?: string;
  noGh?: boolean;
} = {}): Promise<KeeperDigest> {
  const root = opts.root ?? ROOT;
  const today = opts.today ?? todayIso();
  const queueFile = opts.queueFile ?? join(root, "docs", "queue.jsonl");
  const since = opts.since ?? latestSinceFromChanges(join(root, "docs", "changes.md"));
  const events = readQueueEvents(queueFile);
  const derived = deriveQueue(events, today);

  const pendingReceipts = scanPendingReceipts(root, derived);
  const planOpenItems = scanFieldPlanOpenItems(root, derived.items);
  const fieldClaims = classifyFieldClaims(readFieldHarnesses(root), derived.items, since, planOpenItems);
  const watchPicks = loadUnqueuedWatchPicks(root, derived.items);

  const guidesGit = tryGitLog(root, since, ["docs/guides"]);
  const sourcesGit = tryGitLog(root, since, ["docs/sources.md"]);
  const candidatesGit = tryGitLog(root, since, ["templates/CANDIDATES.md"]);
  const ecosystemGit = tryGitLog(root, since, ["docs/ecosystem.md"]);
  const tripwires = await collectTripwires(root);
  const labelOverrides = collectLabelOverrides(root, since, Boolean(opts.noGh));

  return {
    today,
    since,
    queue: {
      open_count: derived.open.length,
      max_open: QUEUE_LIMITS.maxOpen,
      next_id: derived.nextId,
      open: derived.open.map((o) => ({
        id: o.id,
        source: o.opened.source,
        claim: o.opened.claim,
        spent_usd: o.spent_usd,
        budget_usd: o.opened.budget_usd,
        age_days: o.age_days,
        expired: o.expired,
        over_budget: o.over_budget,
      })),
      recent_events: since ? events.filter((e) => e.ts >= since) : events,
      alerts: derived.problems,
    },
    pending_receipts: pendingReceipts,
    field_claims: fieldClaims,
    watch_picks: watchPicks,
    git_deltas: {
      available: guidesGit.ok,
      guides: guidesGit.lines,
      sources: sourcesGit.lines,
      candidates: candidatesGit.lines,
      ecosystem: ecosystemGit.lines,
    },
    walls: {
      tripwires,
      label_overrides: labelOverrides,
    },
  };
}

export function renderStatusText(derived: DerivedQueue, today = todayIso()): string {
  const lines: string[] = [
    `Queue (${today}): ${derived.open.length}/${QUEUE_LIMITS.maxOpen} open · ${derived.items.length} total · next id ${derived.nextId}`,
  ];
  if (derived.open.length === 0) {
    lines.push("  No open hypotheses.");
  } else {
    for (const o of derived.open) {
      const flags = [
        o.expired ? `EXPIRED >${QUEUE_LIMITS.maxAgeDays}d` : "",
        o.over_budget ? "OVER BUDGET" : "",
      ]
        .filter(Boolean)
        .join(", ");
      lines.push(
        `  ${o.id} [${o.opened.source.kind}: ${o.opened.source.ref}] $${o.spent_usd}/$${o.opened.budget_usd} · ${o.age_days}d untouched${flags ? ` (${flags})` : ""}`,
      );
      lines.push(`    claim: ${o.opened.claim}`);
    }
  }
  if (derived.problems.length > 0) {
    lines.push("", "Alerts:");
    for (const p of derived.problems) lines.push(`  ! ${p}`);
  }
  return lines.join("\n");
}

export function renderDigestMarkdown(d: KeeperDigest): string {
  const out: string[] = [
    `# Queue Keeper Digest (${d.today}${d.since ? `, since ${d.since}` : ""})`,
    "",
    `## 1. Queue (${d.queue.open_count}/${d.queue.max_open} open · next \`${d.queue.next_id}\`)`,
  ];
  if (d.queue.open.length === 0) {
    out.push("- No open hypotheses.");
  } else {
    for (const o of d.queue.open) {
      const badge = [o.expired ? "**EXPIRED**" : "", o.over_budget ? "**OVER BUDGET**" : ""].filter(Boolean).join(" ");
      out.push(
        `- \`${o.id}\` (${o.source.kind}: \`${o.source.ref}\`) — $${o.spent_usd}/$${o.budget_usd}, ${o.age_days}d untouched ${badge}`.trimEnd(),
      );
      out.push(`  - ${o.claim}`);
    }
  }
  if (d.queue.alerts.length > 0) {
    out.push("- **Alerts:**");
    for (const a of d.queue.alerts) out.push(`  - ${a}`);
  }
  if (d.queue.recent_events.length > 0) {
    out.push(`- **Events since ${d.since ?? "start"}:** ${d.queue.recent_events.map((e) => `\`${e.id}:${e.event}\` (${e.ts})`).join(", ")}`);
  }

  out.push("", `## 2. Pending Runner Receipts (${d.pending_receipts.length})`);
  if (d.pending_receipts.length === 0) {
    out.push("- None waiting in `experiments/*/receipt.json` or `field/*/runs/*.receipt.json`.");
  } else {
    for (const p of d.pending_receipts) {
      if (p.problems.length > 0) {
        out.push(`- \`${p.path}\` — **invalid**: ${p.problems.join("; ")}`);
      } else {
        out.push(
          `- \`${p.path}\` → \`${p.receipt.id}\` ($${p.receipt.spent_usd}, n=${p.receipt.n}): ${p.receipt.result}`,
        );
        out.push(`  - Ingest: \`npm run queue -- ran --from-receipt ${p.path}\``);
        if (p.receipt.proposed_close) {
          out.push(
            `  - Proposed close: \`${p.receipt.proposed_close.outcome}\` (${p.receipt.proposed_close.changed.join(", ") || "no files"})`,
          );
        }
      }
    }
  }

  out.push(
    "",
    `## 3. Field Claims & Open Items (${d.field_claims.newClaims.length} new claims, ${d.field_claims.watchingClaims.length} watching, ${d.field_claims.planOpenItems.length} plan open)`,
  );
  if (
    d.field_claims.newClaims.length === 0 &&
    d.field_claims.watchingClaims.length === 0 &&
    d.field_claims.planOpenItems.length === 0
  ) {
    out.push(
      `- None unqueued (${d.field_claims.linkedCount} linked to lab, ${d.field_claims.ignoredCount} domain-only/bookkeeping).`,
    );
  } else {
    if (d.field_claims.newClaims.length === 0 && d.field_claims.watchingClaims.length === 0) {
      out.push(
        `- Version claims: none unqueued (${d.field_claims.linkedCount} linked to lab, ${d.field_claims.ignoredCount} domain-only/bookkeeping).`,
      );
    }
    if (d.field_claims.newClaims.length > 0) {
      out.push("- **New version claims since last entry (check against guides):**");
      for (const c of d.field_claims.newClaims) {
        out.push(`  - \`${c.harness}@${c.id}\` (${c.ts}, ${c.origin}): ${c.claim}`);
      }
    }
    if (d.field_claims.watchingClaims.length > 0) {
      out.push("- **Watching for 2nd-harness recurrence (seen in 1 harness):**");
      for (const c of d.field_claims.watchingClaims) {
        out.push(`  - \`${c.harness}@${c.id}\` (${c.ts}): ${c.claim}`);
      }
    }
    if (d.field_claims.planOpenItems.length > 0) {
      out.push("- **Open items in `field/*/PLAN.md`:**");
      for (const p of d.field_claims.planOpenItems) {
        out.push(`  - \`${p.path}\` — **${p.title}**: ${p.summary}`);
      }
    }
  }

  out.push(
    "",
    `## 4. Watch Track B Candidates (${d.watch_picks.candidates.length}${d.watch_picks.meta_file ? ` from \`${d.watch_picks.meta_file}\`` : ""})`,
  );
  if (d.watch_picks.candidates.length === 0) {
    out.push(
      d.watch_picks.meta_file
        ? "- All Track B picks in latest meta synthesis are settled or already queued."
        : "- No `scratch/meta/*.json` found (run `npm run watch && npm run watch:meta` to refresh).",
    );
  } else {
    for (const c of d.watch_picks.candidates) {
      out.push(`- #${c.rank} \`${c.repo} ${c.id}\`: ${c.title} — ${c.minimal_trap_hypothesis}`);
    }
  }

  out.push("", "## 5. Moved & Seams (git commits)");
  if (!d.git_deltas.available) {
    out.push("- Git history unavailable in current environment.");
  } else {
    const sections: [string, string[]][] = [
      ["Guides (`docs/guides/`)", d.git_deltas.guides],
      ["Sources (`docs/sources.md`)", d.git_deltas.sources],
      ["Candidates (`templates/CANDIDATES.md`)", d.git_deltas.candidates],
      ["Ecosystem / Seams (`docs/ecosystem.md`)", d.git_deltas.ecosystem],
    ];
    for (const [label, commits] of sections) {
      out.push(`- **${label}:** ${commits.length === 0 ? "none" : `${commits.length} commit(s)`}`);
      for (const c of commits) out.push(`  - \`${c}\``);
    }
  }

  out.push("", "## 6. Walls Telemetry");
  if (d.walls.tripwires.length === 0) {
    out.push("- **Tripwire warnings:** none.");
  } else {
    out.push(`- **Tripwire warnings (${d.walls.tripwires.length}):**`);
    for (const w of d.walls.tripwires) out.push(`  - \`${w.wall}\`: ${w.message}`);
  }
  const ov = d.walls.label_overrides;
  if (!ov.available) {
    out.push(`- **PR label overrides:** ${ov.note ?? "unavailable"}`);
  } else {
    const summary = OVERRIDE_LABELS.map((l) => `${ov.counts[l] ?? 0} \`${l}\``).join(", ");
    out.push(`- **PR label overrides:** ${summary}`);
    for (const pr of ov.prs) {
      out.push(`  - #${pr.number} (${pr.labels.join(", ")}): ${pr.title}`);
    }
  }

  return out.join("\n");
}

// ── CLI entrypoint ───────────────────────────────────────────────────────────

function splitCsv(val: string | undefined): string[] {
  if (!val) return [];
  return val
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const USAGE = `usage: npm run queue -- <command> [options]

Commands:
  status [--json]                            Show open slots, spend, age and alerts (default)
  digest [--since YYYY-MM-DD] [--no-gh] [--json]
                                             Build keeper triage + weekly-log packet
  check                                      Validate docs/queue.jsonl format and limits
  open   [--from <json>] | [--kind <watch|field|lab> --ref <ref> --claim <text>
          --expect <text> --falsified-if <text> --control <text> --lands-in <p1,p2> ...]
  ran    --from-receipt <path> | (--id <q-NNN> --spent <usd> --runs <path> --model <m> --n <int> --result <text>)
  close  --id <q-NNN> --outcome <guide-changed|no-change|inconclusive> [--changed <p1,p2>] [--commit <sha>] [--record-watch]
  drop   --id <q-NNN> --reason <text>`;

async function runCli(argv: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv as string[],
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h", default: false },
      json: { type: "boolean", default: false },
      "queue-file": { type: "string", default: DEFAULT_QUEUE_FILE },
      ts: { type: "string" },
      since: { type: "string" },
      "no-gh": { type: "boolean", default: false },
      from: { type: "string" },
      "from-receipt": { type: "string" },
      id: { type: "string" },
      kind: { type: "string" },
      ref: { type: "string" },
      claim: { type: "string" },
      expect: { type: "string" },
      "falsified-if": { type: "string" },
      control: { type: "string" },
      budget: { type: "string" },
      estimate: { type: "string" },
      "lands-in": { type: "string" },
      detail: { type: "string" },
      data: { type: "string" },
      mechanism: { type: "string" },
      baseline: { type: "string" },
      "env-or-trap": { type: "string" },
      metric: { type: "string" },
      "retire-path": { type: "string" },
      note: { type: "string" },
      spent: { type: "string" },
      "spent-note": { type: "string" },
      runs: { type: "string" },
      model: { type: "string" },
      harness: { type: "string" },
      n: { type: "string" },
      result: { type: "string" },
      outcome: { type: "string" },
      changed: { type: "string" },
      commit: { type: "string" },
      reason: { type: "string" },
      "record-watch": { type: "boolean", default: false },
    },
  });

  if (values.help) {
    console.log(USAGE);
    return;
  }

  const cmd = positionals[0] ?? "status";
  const queueFile = values["queue-file"]!;
  const today = values.ts ?? todayIso();

  if (cmd === "status") {
    const derived = deriveQueue(readQueueEvents(queueFile), today);
    if (values.json) {
      console.log(
        JSON.stringify(
          {
            today,
            open_count: derived.open.length,
            max_open: QUEUE_LIMITS.maxOpen,
            next_id: derived.nextId,
            open: derived.open,
            problems: derived.problems,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(renderStatusText(derived, today));
    }
    return;
  }

  if (cmd === "check") {
    const text = existsSync(queueFile) ? readFileSync(queueFile, "utf8") : "";
    const problems = checkQueueText(text, today);
    if (problems.length === 0) problems.push(...checkJobFiles(ROOT, deriveQueue(parseQueueText(text).events, today)));
    if (problems.length > 0) {
      for (const p of problems) console.error(`FAIL ${p}`);
      process.exitCode = 1;
      return;
    }
    const derived = deriveQueue(parseQueueText(text).events, today);
    console.log(
      `OK ${relative(ROOT, queueFile)}: ${derived.items.length} hypothesis item(s), ${derived.open.length}/${QUEUE_LIMITS.maxOpen} open; ${collectJobPaths(ROOT).length} rioja job file(s).`,
    );
    return;
  }

  if (cmd === "digest") {
    const digest = await buildKeeperDigest({
      root: ROOT,
      queueFile,
      ...(values.since ? { since: values.since } : {}),
      today,
      noGh: values["no-gh"],
    });
    if (values.json) console.log(JSON.stringify(digest, null, 2));
    else console.log(renderDigestMarkdown(digest));
    return;
  }

  const derived = deriveQueue(readQueueEvents(queueFile), today);

  if (cmd === "open") {
    let input: OpenInput;
    if (values.from) {
      input = JSON.parse(readFileSync(values.from, "utf8")) as OpenInput;
      if (values.ts) input.ts = values.ts;
    } else {
      const kind = values.kind as QueueSourceKind | undefined;
      const lands = splitCsv(values["lands-in"]);
      const brief: WatchBrief | undefined =
        kind === "watch"
          ? {
              mechanism: values.mechanism ?? "",
              baseline: values.baseline ?? "",
              env_or_trap: values["env-or-trap"] ?? "",
              metric: values.metric ?? "",
              retire_path: values["retire-path"] ?? "",
            }
          : undefined;
      input = {
        ...(values.ts ? { ts: values.ts } : {}),
        source: { kind: (kind ?? "") as QueueSourceKind, ref: values.ref ?? "" },
        claim: values.claim ?? "",
        expect: values.expect ?? "",
        falsified_if: values["falsified-if"] ?? "",
        control: values.control ?? "",
        ...(values.budget !== undefined ? { budget_usd: Number(values.budget) } : {}),
        ...(values.estimate !== undefined ? { estimate_usd: Number(values.estimate) } : {}),
        lands_in: lands,
        ...(values.note ? { note: values.note } : {}),
        ...(brief ? { brief } : {}),
        ...(values.detail !== undefined ? { detail: values.detail } : {}),
        ...(values.data !== undefined ? { data: values.data } : {}),
      };
    }
    const ev = prepareOpenEvent(derived, input, today);
    appendQueueEvent(queueFile, ev);
    console.log(`Opened ${ev.id} [${ev.source.kind}: ${ev.source.ref}] in ${relative(ROOT, queueFile)}`);
    return;
  }

  if (cmd === "ran") {
    let ranInput: RanInput;
    if (values["from-receipt"]) {
      const rPath = values["from-receipt"];
      const { receipt, problems } = validateReceipt(JSON.parse(readFileSync(rPath, "utf8")), rPath);
      if (!receipt) throw new Error(problems.join("\n"));
      if (isReceiptLogged(derived, receipt)) {
        console.log(`Receipt ${rPath} (${receipt.id}) is already logged in ${relative(ROOT, queueFile)}.`);
        return;
      }
      ranInput = {
        ...(values.ts ? { ts: values.ts } : receipt.ts ? { ts: receipt.ts } : {}),
        id: receipt.id,
        spent_usd: receipt.spent_usd,
        ...(receipt.spent_note ? { spent_note: receipt.spent_note } : {}),
        runs: receipt.runs,
        model: receipt.model,
        ...(receipt.harness ? { harness: receipt.harness } : {}),
        n: receipt.n,
        result: receipt.result,
        ...(receipt.sweep ? { sweep: receipt.sweep } : {}),
      };
    } else {
      const models = splitCsv(values.model);
      ranInput = {
        ...(values.ts ? { ts: values.ts } : {}),
        id: values.id ?? "",
        spent_usd: values.spent !== undefined ? Number(values.spent) : Number.NaN,
        ...(values["spent-note"] ? { spent_note: values["spent-note"] } : {}),
        runs: values.runs ?? "",
        model: models.length === 1 ? models[0]! : models,
        ...(values.harness ? { harness: values.harness } : {}),
        n: values.n !== undefined ? Number(values.n) : Number.NaN,
        result: values.result ?? "",
      };
    }
    const { event, warning } = prepareRanEvent(derived, ranInput, today);
    appendQueueEvent(queueFile, event);
    console.log(`Logged ran for ${event.id} ($${event.spent_usd}, n=${event.n}) in ${relative(ROOT, queueFile)}`);
    if (warning) console.warn(warning);
    return;
  }

  if (cmd === "close") {
    let closeInput: CloseInput;
    if (values["from-receipt"]) {
      const rPath = values["from-receipt"];
      const { receipt, problems } = validateReceipt(JSON.parse(readFileSync(rPath, "utf8")), rPath);
      if (!receipt) throw new Error(problems.join("\n"));
      if (!receipt.proposed_close) {
        throw new Error(`${rPath} has no proposed_close field; pass --id, --outcome and --changed explicitly.`);
      }
      closeInput = {
        ...(values.ts ? { ts: values.ts } : {}),
        id: values.id ?? receipt.id,
        outcome: (values.outcome as ClosedOutcome | undefined) ?? receipt.proposed_close.outcome,
        changed: values.changed !== undefined ? splitCsv(values.changed) : receipt.proposed_close.changed,
        ...(values.commit ?? receipt.proposed_close.commit
          ? { commit: values.commit ?? receipt.proposed_close.commit }
          : {}),
        ...(values.note ? { note: values.note } : {}),
      };
    } else {
      closeInput = {
        ...(values.ts ? { ts: values.ts } : {}),
        id: values.id ?? "",
        outcome: (values.outcome ?? "") as ClosedOutcome,
        changed: splitCsv(values.changed),
        ...(values.commit ? { commit: values.commit } : {}),
        ...(values.note ? { note: values.note } : {}),
      };
    }
    const ev = prepareCloseEvent(derived, closeInput, today);
    appendQueueEvent(queueFile, ev);
    console.log(`Closed ${ev.id} (${ev.outcome}) in ${relative(ROOT, queueFile)}`);

    const item = derived.byId.get(ev.id)!;
    if (item.opened.source.kind === "watch") {
      const parsedRef = parseWatchRef(item.opened.source.ref);
      const lastRun = item.runs.at(-1);
      if (parsedRef && lastRun) {
        if (values["record-watch"]) {
          const wlPath = join(ROOT, "watch", "watchlist.json");
          const decPath = join(ROOT, "watch", "decisions.jsonl");
          const wl = existsSync(wlPath) ? (JSON.parse(readFileSync(wlPath, "utf8")) as Watchlist) : null;
          const repoEntry = wl?.repos.find((r) => r.name === parsedRef.repo || r.repo === parsedRef.repo);
          appendDecision(decPath, {
            date: ev.ts,
            repo: repoEntry?.repo ?? parsedRef.repo,
            name: repoEntry?.name ?? parsedRef.repo,
            id: parsedRef.id,
            outcome: "experimented",
            note: lastRun.result,
            artifact: lastRun.runs,
          });
          console.log(`Recorded [experimented] ${parsedRef.id} in watch/decisions.jsonl`);
        } else {
          console.log(
            `Watch close-out: npm run watch:record -- --repo ${parsedRef.repo} --id ${parsedRef.id} --outcome experimented --artifact ${lastRun.runs} --note "..."`,
          );
        }
      }
    }
    return;
  }

  if (cmd === "drop") {
    const ev = prepareDropEvent(
      derived,
      {
        ...(values.ts ? { ts: values.ts } : {}),
        id: values.id ?? "",
        reason: values.reason ?? "",
      },
      today,
    );
    appendQueueEvent(queueFile, ev);
    console.log(`Dropped ${ev.id} in ${relative(ROOT, queueFile)}`);
    return;
  }

  throw new Error(`Unknown queue command "${cmd}".\n\n${USAGE}`);
}

const isMain =
  import.meta.main ?? (Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === resolve(process.argv[1]!));
if (isMain) {
  runCli(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
