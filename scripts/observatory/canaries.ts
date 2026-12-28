// Stage 2 Canary Suite — pinned lab scripts + deterministic guide-reopen rules
// (docs/ecosystem.md#noticing-drift-rules-and-canaries).
//
// When a new model ships (or drift.ts flags a model/SDK shift), run these 4
// canaries on the new model alongside the baseline control model in the same
// sweep, then evaluate whether any guide needs to be reopened:
//   - Behavior canaries (06a, 07h, 07i): reopen if Lesson 07e two-sided
//     permutation test has `p < 0.05` AND `|diffPp| >= 15`.
//   - Cost canary (09c): reopen if relative cost/ratio shifts `>= 25%` vs. control.
//
// Usage:
//   npm run observatory:canaries                          # print suite manifest & cost estimate
//   npm run observatory:canaries -- --model claude-haiku-5-6 --control claude-haiku-5-5 [--json]

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { MODEL } from "../../kit/anthropic/client.ts";
import { permutationTest } from "../rioja/report.ts";

export type CanaryKind = "behavior" | "cost";

export type CanarySpec = {
  id: string;
  lesson: string;
  script: string;
  argv: readonly string[];
  kind: CanaryKind;
  runs: number;
  est_usd_per_model: number;
  guards_guides: readonly string[];
  reopen_rule: string;
  baseline_note: string;
};

export const CANARY_BEHAVIOR_P_MAX = 0.05;
export const CANARY_BEHAVIOR_MIN_PP = 15;
export const CANARY_COST_MIN_SHIFT_PCT = 25;

export const CANARY_SUITE: readonly CanarySpec[] = [
  {
    id: "canary-06a-gates",
    lesson: "06a",
    script: "lessons/06-control/a-gates.ts",
    argv: ["./run", "lessons/06-control/a-gates.ts", "--gate", "terse,explained,total", "--after-deny", "skip", "--runs", "5", "--quiet"],
    kind: "behavior",
    runs: 5,
    est_usd_per_model: 0.05,
    guards_guides: ["docs/guides/control.md"],
    reopen_rule: "Reopen if pass rate shifts >= 15 pp with 07e permutation p < 0.05 vs. control.",
    baseline_note: "Haiku 5.5 with afterDeny=skip prevented batched false emails after refund denial.",
  },
  {
    id: "canary-07h-tool-count",
    lesson: "07h",
    script: "lessons/07-evals/h-tool-count.ts",
    argv: ["./run", "lessons/07-evals/h-tool-count.ts", "--arms", "tools-40", "--runs", "5", "--quiet"],
    kind: "behavior",
    runs: 5,
    est_usd_per_model: 0.15,
    guards_guides: ["docs/guides/tool-design.md", "docs/guides/schemas.md"],
    reopen_rule: "Reopen if 40-tool vs. 3-tool pass-rate gap shifts >= 15 pp with p < 0.05 vs. control.",
    baseline_note: "Haiku 5.5 held 40 upfront tools without accuracy drop vs. 3-tool control.",
  },
  {
    id: "canary-07i-ablate",
    lesson: "07i",
    script: "lessons/07-evals/i-ablate.ts",
    argv: ["./run", "lessons/07-evals/i-ablate.ts", "--runs", "5", "--quiet"],
    kind: "behavior",
    runs: 5,
    est_usd_per_model: 0.2,
    guards_guides: ["docs/guides/providers.md", "docs/guides/tool-design.md", "docs/guides/evals.md"],
    reopen_rule: "Reopen if any ablated part shifts >= 15 pp with p < 0.05 vs. control (dead weight became load-bearing or vice versa).",
    baseline_note: "On Haiku 5.5, system prompt, descriptions, and error hints changed nothing on 36 cases; on gemma4:e2b, removing descriptions dropped 4/8 -> 0/8.",
  },
  {
    id: "canary-09c-fork-cache",
    lesson: "09c",
    script: "lessons/09-composition/c-fork-cache.ts",
    argv: ["./run", "lessons/09-composition/c-fork-cache.ts"],
    kind: "cost",
    runs: 3,
    est_usd_per_model: 0.05,
    guards_guides: ["docs/guides/caching.md", "docs/guides/composition.md"],
    reopen_rule: "Reopen if fork/fresh cost ratio or output-token bill share shifts >= 25% vs. control.",
    baseline_note: "Haiku 5.5: output tokens were 74% of a cached-prefix fork's bill at 96.8% cache reads (3 runs).",
  },
  {
    id: "canary-05a-glossary",
    lesson: "05a",
    script: "lessons/05-context/a-glossary.ts",
    argv: ["./run", "lessons/05-context/a-glossary.ts"],
    kind: "cost",
    runs: 3,
    est_usd_per_model: 0.05,
    guards_guides: ["docs/guides/vocabulary.md"],
    reopen_rule: "Reopen if inline vs. tool-lookup glossary cost ratio shifts >= 25% vs. control.",
    baseline_note: "Haiku 5.5: inline glossary wins under ~25 terms; FTS5 lookup saves 14-15% at 346 terms (q-003).",
  },
  {
    id: "canary-05e-memory",
    lesson: "05e",
    script: "lessons/05-context/e-memory.ts",
    argv: ["./run", "lessons/05-context/e-memory.ts"],
    kind: "behavior",
    runs: 5,
    est_usd_per_model: 0.1,
    guards_guides: ["docs/guides/memory.md", "docs/guides/long-sessions.md"],
    reopen_rule: "Reopen if cross-session memory recall or compaction pass rate shifts >= 15 pp with p < 0.05 vs. control.",
    baseline_note: "Haiku 5.5: harness-injected memory file and staged compaction preserved cross-session facts without manual lookup drops.",
  },
  {
    id: "canary-10a-persistence",
    lesson: "10a",
    script: "lessons/10-durability/a-persistence.ts",
    argv: ["./run", "lessons/10-durability/a-persistence.ts"],
    kind: "cost",
    runs: 3,
    est_usd_per_model: 0.05,
    guards_guides: ["docs/guides/durability.md", "docs/guides/recovery.md"],
    reopen_rule: "Reopen if delta-log vs. full-snapshot resume overhead or recovery latency shifts >= 25% vs. control.",
    baseline_note: "Haiku 5.5: delta-log + periodic snapshots avoided O(N^2) write amplification while preserving exact resume state.",
  },
  {
    id: "canary-11a-scale-delivery",
    lesson: "11a",
    script: "lessons/11-code-mode/a-scale-delivery.ts",
    argv: ["./run", "lessons/11-code-mode/a-scale-delivery.ts"],
    kind: "cost",
    runs: 3,
    est_usd_per_model: 0.1,
    guards_guides: ["docs/guides/code-mode.md"],
    reopen_rule: "Reopen if 120-tool upfront vs. code-mode token/cost ratio shifts >= 25% vs. control.",
    baseline_note: "Haiku 5.5: code-mode and deferred tool disclosure cut 120-tool prompt overhead sharply vs. upfront schemas.",
  },
];

export type BehaviorCanaryVerdict = {
  canary_id: string;
  reopen: boolean;
  diff_pp: number;
  p_value: number;
  guards_guides: readonly string[];
  reason: string;
};

/** Deterministic reopen check for behavior canaries using Lesson 07e permutation test. */
export function evaluateBehaviorCanary(
  canary: CanarySpec,
  controlPasses: readonly boolean[],
  candidatePasses: readonly boolean[],
): BehaviorCanaryVerdict {
  const res = permutationTest(controlPasses, candidatePasses);
  const diffPp = Math.round(res.observed * 1000) / 10;
  const reopen = res.p < CANARY_BEHAVIOR_P_MAX && Math.abs(diffPp) >= CANARY_BEHAVIOR_MIN_PP;
  const reason = reopen
    ? `moved ${diffPp > 0 ? "+" : ""}${diffPp.toFixed(1)} pp (p = ${res.p.toFixed(4)}) — exceeds >= ${CANARY_BEHAVIOR_MIN_PP} pp & p < ${CANARY_BEHAVIOR_P_MAX} reopen bar`
    : `within noise floor (${diffPp > 0 ? "+" : ""}${diffPp.toFixed(1)} pp, p = ${res.p.toFixed(4)})`;
  return {
    canary_id: canary.id,
    reopen,
    diff_pp: diffPp,
    p_value: res.p,
    guards_guides: canary.guards_guides,
    reason,
  };
}

export type CostCanaryVerdict = {
  canary_id: string;
  reopen: boolean;
  shift_pct: number;
  guards_guides: readonly string[];
  reason: string;
};

/** Deterministic reopen check for cost/ratio canaries (>= 25% relative shift vs. control). */
export function evaluateCostCanary(
  canary: CanarySpec,
  controlMetric: number,
  candidateMetric: number,
): CostCanaryVerdict {
  if (controlMetric <= 0) {
    return {
      canary_id: canary.id,
      reopen: false,
      shift_pct: 0,
      guards_guides: canary.guards_guides,
      reason: "control metric <= 0; cannot compute relative shift",
    };
  }
  const shiftPct = Math.round(((candidateMetric - controlMetric) / controlMetric) * 1000) / 10;
  const reopen = Math.abs(shiftPct) >= CANARY_COST_MIN_SHIFT_PCT;
  const reason = reopen
    ? `shifted ${shiftPct > 0 ? "+" : ""}${shiftPct.toFixed(1)}% (${controlMetric.toFixed(4)} -> ${candidateMetric.toFixed(4)}) — exceeds >= ${CANARY_COST_MIN_SHIFT_PCT}% reopen bar`
    : `within tolerance (${shiftPct > 0 ? "+" : ""}${shiftPct.toFixed(1)}%)`;
  return {
    canary_id: canary.id,
    reopen,
    shift_pct: shiftPct,
    guards_guides: canary.guards_guides,
    reason,
  };
}

export type CanarySweepPlan = {
  candidate_model: string;
  control_model: string;
  est_total_usd: number;
  canaries: {
    id: string;
    kind: CanaryKind;
    guards_guides: readonly string[];
    reopen_rule: string;
    control_cmd: string;
    candidate_cmd: string;
    est_usd_both: number;
  }[];
};

export function planCanarySweep(candidateModel: string, controlModel = MODEL): CanarySweepPlan {
  const canaries = CANARY_SUITE.map((c) => {
    const baseCmd = c.argv.join(" ");
    const sameModel = candidateModel === controlModel;
    return {
      id: c.id,
      kind: c.kind,
      guards_guides: c.guards_guides,
      reopen_rule: c.reopen_rule,
      control_cmd: `MODEL=${controlModel} ${baseCmd}`,
      candidate_cmd: `MODEL=${candidateModel} ${baseCmd}`,
      est_usd_both: Math.round(c.est_usd_per_model * (sameModel ? 1 : 2) * 100) / 100,
    };
  });
  const estTotal = Math.round(canaries.reduce((s, c) => s + c.est_usd_both, 0) * 100) / 100;
  return {
    candidate_model: candidateModel,
    control_model: controlModel,
    est_total_usd: estTotal,
    canaries,
  };
}

export function renderCanaryPlanMarkdown(plan: CanarySweepPlan): string {
  const lines: string[] = [];
  lines.push(`# Canary Sweep Plan: \`${plan.candidate_model}\` vs. control \`${plan.control_model}\``);
  lines.push("");
  lines.push(`- **Canaries:** \`${plan.canaries.length}\` pinned scripts (\`06a\`, \`07h\`, \`07i\`, \`09c\`)`);
  lines.push(`- **Estimated total API spend:** **\`$${plan.est_total_usd.toFixed(2)}\`** (well under the \`$10\` queue cap)`);
  lines.push(`- **Reopen bars:** Behavior \`|diff| >= ${CANARY_BEHAVIOR_MIN_PP} pp\` & \`p < ${CANARY_BEHAVIOR_P_MAX}\` (07e permutation test); Cost \`|shift| >= ${CANARY_COST_MIN_SHIFT_PCT}%\`.`);
  lines.push("");
  lines.push(`| Canary | Kind | Guards | Est \`$\` | Reopen Rule |`);
  lines.push(`|---|---|---|---:|---|`);
  for (const c of plan.canaries) {
    lines.push(`| \`${c.id}\` | \`${c.kind}\` | ${c.guards_guides.map((g) => `\`${g}\``).join(", ")} | \`$${c.est_usd_both.toFixed(2)}\` | ${c.reopen_rule} |`);
  }
  lines.push("");
  lines.push(`## Commands (run candidate + control in the same sweep)`);
  lines.push("");
  lines.push("```bash");
  for (const c of plan.canaries) {
    lines.push(`# ${c.id}`);
    lines.push(c.control_cmd);
    if (plan.candidate_model !== plan.control_model) lines.push(c.candidate_cmd);
  }
  lines.push("```");
  lines.push("");
  return `${lines.join("\n")}\n`;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values } = parseArgs({
    options: {
      model: { type: "string", default: MODEL },
      control: { type: "string", default: MODEL },
      json: { type: "boolean", default: false },
    },
  });
  const plan = planCanarySweep(values.model!, values.control!);
  if (values.json) {
    console.log(JSON.stringify(plan, null, 2));
  } else {
    console.log(renderCanaryPlanMarkdown(plan));
  }
}
