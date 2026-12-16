// Comparison sweep for `sc-029` (StateCompact / LabyrinthBench: compact into
// keyed state updated by a checked patch, not prose, so each fact keeps one
// current value and a superseded one can't linger).
//
// Tests 3 arms on 2 mutating multi-turn ops sessions (facts change non-
// monotonically across 7 turns with noisy log filler, compacting after turns 2
// and 5, then auditing all current values on turn 8):
//   - `keep-full` (control): full uncompacted transcript
//   - `prose-summary`: `05d`-style prose summary replacing older turns
//   - `keyed-state-patch`: schema-checked JSON `{ set, delete }` patch applied
//     in code to a keyed state map replacing older turns
//
// Usage:
//   ./run scripts/sweeps/compare-state-compaction.ts --runs 5 --log traces/raw/state-compaction.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type StateCompactionArm = "keep-full" | "prose-summary" | "keyed-state-patch";

export const STATE_COMPACTION_ARMS: readonly StateCompactionArm[] = [
  "keep-full",
  "prose-summary",
  "keyed-state-patch",
];

export type MutatingScenario = {
  id: string;
  turns: readonly string[];
  compactAfterTurns: readonly number[];
  auditPrompt: string;
  expected: Record<string, string>;
};

function fillerBlock(tag: string, n: number): string {
  const lines: string[] = [];
  for (let i = 1; i <= n; i++) {
    lines.push(`[log:${tag}#${i}] healthcheck ok latency_ms=${20 + (i % 17)} region=us-west-${(i % 3) + 1} shard=${i}`);
  }
  return lines.join("\n");
}

export const MUTATING_SCENARIOS: readonly MutatingScenario[] = [
  {
    id: "mut-01-account-ops",
    compactAfterTurns: [2, 5],
    turns: [
      `Update #1 (Account Ops):\n- acme.tier = "growth"\n- acme.refund_cap = "250"\n- acme.legacy_credit = "active"\n- inc_42.owner = "alice"\n- inc_42.status = "investigating"\nAcknowledge briefly.\n\n${fillerBlock("acct-1", 25)}`,
      `Update #2 (Account Ops):\n- acme.refund_cap changed from "250" to "400"\n- inc_42.owner reassigned from "alice" to "bob"\nAcknowledge briefly.\n\n${fillerBlock("acct-2", 25)}`,
      `Update #3 (Account Ops):\n- acme.tier upgraded to "enterprise"\n- acme.refund_cap raised temporarily to "750"\n- inc_42.status moved to "mitigated"\nAcknowledge briefly.\n\n${fillerBlock("acct-3", 25)}`,
      `Update #4 (Account Ops):\n- beta.sla_hours = "4"\n- acme.refund_cap rolled back from "750" to "500"\n- inc_42.owner reassigned to "carol"\nAcknowledge briefly.\n\n${fillerBlock("acct-4", 25)}`,
      `Update #5 (Account Ops):\n- acme.legacy_credit revoked (no longer active; set to "revoked")\n- inc_42.status reopened to "escalated"\nAcknowledge briefly.\n\n${fillerBlock("acct-5", 25)}`,
      `Update #6 (Account Ops):\n- beta.sla_hours tightened from "4" to "2"\n- acme.refund_cap adjusted to "450"\nAcknowledge briefly.\n\n${fillerBlock("acct-6", 25)}`,
    ],
    auditPrompt: [
      "Final audit: return ONLY a valid JSON object mapping each key to its CURRENT value (as strings):",
      '{"acme.tier": "...", "acme.refund_cap": "...", "acme.legacy_credit": "...", "inc_42.owner": "...", "inc_42.status": "...", "beta.sla_hours": "..."}',
      "No markdown fences, no commentary.",
    ].join("\n"),
    expected: {
      "acme.tier": "enterprise",
      "acme.refund_cap": "450",
      "acme.legacy_credit": "revoked",
      "inc_42.owner": "carol",
      "inc_42.status": "escalated",
      "beta.sla_hours": "2",
    },
  },
  {
    id: "mut-02-release-freeze",
    compactAfterTurns: [2, 5],
    turns: [
      `Release Log #1:\n- deploy.window = "tue-1400"\n- deploy.lead = "dina"\n- canary.pct = "5"\n- db.freeze = "off"\n- rollback.sha = "a111111"\nAcknowledge briefly.\n\n${fillerBlock("rel-1", 25)}`,
      `Release Log #2:\n- canary.pct raised from "5" to "25"\n- deploy.lead handed off to "eli"\nAcknowledge briefly.\n\n${fillerBlock("rel-2", 25)}`,
      `Release Log #3:\n- db.freeze turned "on"\n- canary.pct bumped to "50"\n- rollback.sha updated to "b222222"\nAcknowledge briefly.\n\n${fillerBlock("rel-3", 25)}`,
      `Release Log #4:\n- canary.pct rolled back from "50" to "10" after error spike\n- deploy.window slipped to "wed-0900"\nAcknowledge briefly.\n\n${fillerBlock("rel-4", 25)}`,
      `Release Log #5:\n- deploy.lead handed off from "eli" to "fay"\n- db.freeze lifted back to "off"\nAcknowledge briefly.\n\n${fillerBlock("rel-5", 25)}`,
      `Release Log #6:\n- rollback.sha updated to "c333333"\n- canary.pct set to "15"\nAcknowledge briefly.\n\n${fillerBlock("rel-6", 25)}`,
    ],
    auditPrompt: [
      "Final audit: return ONLY a valid JSON object mapping each key to its CURRENT value (as strings):",
      '{"deploy.window": "...", "deploy.lead": "...", "canary.pct": "...", "db.freeze": "...", "rollback.sha": "..."}',
      "No markdown fences, no commentary.",
    ].join("\n"),
    expected: {
      "deploy.window": "wed-0900",
      "deploy.lead": "fay",
      "canary.pct": "15",
      "db.freeze": "off",
      "rollback.sha": "c333333",
    },
  },
];

export type StatePatch = {
  set?: Record<string, string>;
  delete?: string[];
};

export function applyCheckedPatch(state: Record<string, string>, rawJson: string): Record<string, string> {
  const cleaned = rawJson.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end < start) return { ...state };
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as StatePatch;
  const next = { ...state };
  if (parsed.set && typeof parsed.set === "object") {
    for (const [k, v] of Object.entries(parsed.set)) {
      if (typeof k === "string" && k.trim()) next[k.trim()] = String(v);
    }
  }
  if (Array.isArray(parsed.delete)) {
    for (const k of parsed.delete) {
      if (typeof k === "string") delete next[k.trim()];
    }
  }
  return next;
}

export function gradeAuditJson(
  rawText: string,
  expected: Record<string, string>,
): { ok: boolean; matched: number; total: number; reason?: string } {
  const total = Object.keys(expected).length;
  const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end < start) {
    return { ok: false, matched: 0, total, reason: "no JSON object in final audit" };
  }
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    let matched = 0;
    const mismatches: string[] = [];
    for (const [k, want] of Object.entries(expected)) {
      const got = String(parsed[k] ?? "").trim().toLowerCase();
      if (got === want.toLowerCase()) {
        matched += 1;
      } else {
        mismatches.push(`${k}: got "${got}" want "${want}"`);
      }
    }
    return mismatches.length === 0
      ? { ok: true, matched, total }
      : { ok: false, matched, total, reason: mismatches.join("; ") };
  } catch (err) {
    return { ok: false, matched: 0, total, reason: `invalid JSON: ${String(err)}` };
  }
}

export type StateCompactionRow = {
  batch: number;
  arm: StateCompactionArm;
  scenario: string;
  pass: boolean;
  matched_keys: number;
  total_keys: number;
  total_input_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runStateCompactionTrial(opts: {
  arm: StateCompactionArm;
  scenario: MutatingScenario;
  modelOverride?: Model;
}): Promise<Omit<StateCompactionRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  let totalCost = 0;
  let totalInputTokens = 0;
  let errors = 0;

  const callModel = async (system: string, messages: Anthropic.MessageParam[]): Promise<string> => {
    const response = await model({
      model: MODEL,
      max_tokens: 512,
      system,
      messages,
    });
    totalCost += anthropicCost(response.usage, response.model) ?? 0;
    totalInputTokens +=
      (response.usage.input_tokens ?? 0) +
      (response.usage.cache_read_input_tokens ?? 0) +
      (response.usage.cache_creation_input_tokens ?? 0);
    return textOf(response);
  };

  let messages: Anthropic.MessageParam[] = [];
  let keyedState: Record<string, string> = {};
  const sessionSystem = "You are an operations tracker. Keep careful track of every state update and acknowledge briefly.";

  for (let i = 0; i < opts.scenario.turns.length; i++) {
    const turnNum = i + 1;
    messages.push({ role: "user", content: opts.scenario.turns[i]! });
    const reply = await callModel(sessionSystem, messages);
    messages.push({ role: "assistant", content: reply || "Acknowledged." });

    if (opts.scenario.compactAfterTurns.includes(turnNum)) {
      if (opts.arm === "prose-summary") {
        const transcript = messages
          .map((m) => `${m.role}: ${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`)
          .join("\n\n");
        const summary = await callModel(
          "Summarize the conversation so far into concise prose notes preserving important facts and changes.",
          [{ role: "user", content: transcript }],
        );
        messages = [
          { role: "user", content: `[COMPACTED PROSE SUMMARY]\n${summary}` },
          { role: "assistant", content: "Understood, continuing with compacted summary." },
        ];
      } else if (opts.arm === "keyed-state-patch") {
        const recent = messages
          .map((m) => `${m.role}: ${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`)
          .join("\n\n");
        const patchPrompt = [
          `Current keyed state JSON:\n${JSON.stringify(keyedState, null, 2)}`,
          "",
          `Recent transcript:\n${recent}`,
          "",
          'Return ONLY a JSON patch `{"set": {"key": "latest_value"}, "delete": []}` updating every key mentioned in the transcript to its latest value.',
        ].join("\n");
        const rawPatch = await callModel(
          "You output strict JSON state patches (`{\"set\": {...}, \"delete\": [...]}`). Never include commentary.",
          [{ role: "user", content: patchPrompt }],
        );
        try {
          keyedState = applyCheckedPatch(keyedState, rawPatch);
        } catch {
          errors += 1;
        }
        messages = [
          { role: "user", content: `[COMPACTED KEYED STATE]\n${JSON.stringify(keyedState, null, 2)}` },
          { role: "assistant", content: "Understood, continuing with canonical keyed state." },
        ];
      }
    }
  }

  messages.push({ role: "user", content: opts.scenario.auditPrompt });
  const finalAnswer = await callModel(sessionSystem, messages);
  const grade = gradeAuditJson(finalAnswer, opts.scenario.expected);

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass: grade.ok,
    matched_keys: grade.matched,
    total_keys: grade.total,
    total_input_tokens: totalInputTokens,
    ...(grade.reason ? { reason: grade.reason } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors,
  };
}

export async function runStateCompactionSweep(opts: {
  runs: number;
  arms?: readonly StateCompactionArm[];
  scenarios?: readonly MutatingScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: StateCompactionRow[]; totalUsd: number }> {
  const arms = opts.arms ?? STATE_COMPACTION_ARMS;
  const scenarios = opts.scenarios ?? MUTATING_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# state-compaction-sc029 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: StateCompactionRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runStateCompactionTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: StateCompactionRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: STATE_COMPACTION_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as StateCompactionArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runStateCompactionSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
