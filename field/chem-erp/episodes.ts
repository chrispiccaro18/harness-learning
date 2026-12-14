// PII-free sidecar `episodes.jsonl` helper (Stage 3, docs/ecosystem.md#counters-a-trace-cant-give).
//
// Keeps `TraceRecord` pure 1:1 wire records (so `03b` replay never drifts) while
// capturing the three signals raw API traffic cannot provide:
//   1. Human overrides (reason codes only — never raw customer/user text)
//   2. Named code-side rule outcomes (`allowed` | `denied` | `warned`) for dead-rule tracking
//   3. Post-run grader verdicts & `held_out_looks`

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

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

export type RuleSummary = {
  rule_id: string;
  allowed: number;
  denied: number;
  warned: number;
  dead: boolean;
};

export type EpisodeSummary = {
  total_episodes: number;
  verdict_passed: number;
  verdict_total: number;
  human_overrides: number;
  overrides_by_kind: Record<HumanOverrideKind, number>;
  rules: RuleSummary[];
  dead_rules: string[];
};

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

/**
 * Summarize episodes and flag dead rules (any registered or observed rule with
 * `0` denials and `0` warnings across the window).
 */
export function summarizeEpisodes(
  records: readonly EpisodeRecord[],
  registeredRuleIds: readonly string[] = [],
): EpisodeSummary {
  const overridesByKind: Record<HumanOverrideKind, number> = {
    approved: 0,
    rejected: 0,
    corrected: 0,
    steered: 0,
  };
  const ruleMap = new Map<string, { allowed: number; denied: number; warned: number }>();
  for (const id of registeredRuleIds) {
    ruleMap.set(id, { allowed: 0, denied: 0, warned: 0 });
  }

  let verdictPassed = 0;
  let verdictTotal = 0;
  let humanOverrides = 0;

  for (const r of records) {
    if (r.verdict) {
      verdictTotal += 1;
      if (r.verdict.passed) verdictPassed += 1;
    }
    if (r.human_override) {
      humanOverrides += 1;
      overridesByKind[r.human_override.kind] += 1;
    }
    for (const ro of r.rule_outcomes) {
      const bucket = ruleMap.get(ro.rule_id) ?? { allowed: 0, denied: 0, warned: 0 };
      bucket[ro.outcome] += 1;
      ruleMap.set(ro.rule_id, bucket);
    }
  }

  const rules: RuleSummary[] = [...ruleMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rule_id, c]) => ({
      rule_id,
      ...c,
      dead: c.denied === 0 && c.warned === 0,
    }));

  return {
    total_episodes: records.length,
    verdict_passed: verdictPassed,
    verdict_total: verdictTotal,
    human_overrides: humanOverrides,
    overrides_by_kind: overridesByKind,
    rules,
    dead_rules: rules.filter((r) => r.dead).map((r) => r.rule_id),
  };
}
