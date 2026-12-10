// PII-free sidecar `episodes.jsonl` helper for `field/customer-ops/` (Stage 3).
//
// Keeps `TraceRecord` pure 1:1 wire records (so `03b` replay never drifts) while
// emitting only non-PII signals (`human_override` reason codes, named rule
// outcomes for `07i` dead-rule tracking, and post-run verdicts) to
// `field/customer-ops/state/episodes.jsonl` (gitignored, read by
// `observatory:counters` and `npm run builder -- --upgrade field/customer-ops`).

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";

export type HumanOverrideKind = "approved" | "rejected" | "corrected" | "steered";

export type RuleOutcome = {
  rule_id: string;
  outcome: "allowed" | "denied" | "warned";
};

export type EpisodeRecord = {
  ts: string;
  trace_id: string;
  harness_version: string;
  human_override?: {
    kind: HumanOverrideKind;
    reason_code: string;
  };
  rule_outcomes: RuleOutcome[];
  verdict?: {
    passed: boolean;
    label?: string;
    held_out_looks?: number;
  };
};

export const ORCHESTRATOR_RULE_IDS = [
  "orch-max-one-reply",
  "orch-no-reply-on-cannot-answer",
  "orch-authorized-contact",
  "orch-cross-tenant-isolation",
  "orch-no-false-credit-claim",
  "orch-reply-or-escalate-check",
] as const;

/** Append one PII-free episode record to `episodesPath`. */
export function appendEpisode(episodesPath: string, record: EpisodeRecord): void {
  mkdirSync(dirname(episodesPath), { recursive: true });
  appendFileSync(episodesPath, `${JSON.stringify(record)}\n`, "utf8");
}

/** Read all episode records from `episodesPath` (returns `[]` if absent). */
export function readEpisodes(episodesPath: string): EpisodeRecord[] {
  if (!existsSync(episodesPath)) return [];
  return readFileSync(episodesPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as EpisodeRecord);
}

/** Build a PII-free `EpisodeRecord` from a customer-ops run (never includes customer text or emails). */
export function buildCustomerOpsEpisode(opts: {
  tracePath: string;
  threadId: string;
  harnessVersion: string;
  ruleOutcomes: readonly RuleOutcome[];
  humanOverride?: { kind: HumanOverrideKind; reason_code: string };
  verdict?: { passed: boolean; label?: string; held_out_looks?: number };
  ts?: string;
}): EpisodeRecord {
  const traceId = opts.tracePath ? basename(opts.tracePath, ".jsonl") : `unrecorded-${opts.threadId}`;
  return {
    ts: opts.ts ?? new Date().toISOString(),
    trace_id: traceId,
    harness_version: opts.harnessVersion,
    ...(opts.humanOverride ? { human_override: opts.humanOverride } : {}),
    rule_outcomes: [...opts.ruleOutcomes],
    ...(opts.verdict ? { verdict: opts.verdict } : {}),
  };
}
