// Comparison sweep for `sc-028` (compaction in stages by age: recent turns
// whole, old turns collapsed) and `sc-030` (write summary in the background
// before compaction is due and hold it until then to preserve prompt cache).
//
// Runs 8-turn sessions with cacheable prefix blocks (> 2K tokens) mixing early
// facts (turns 1-2), noisy logs (turns 3-5), and recent exact details (turns
// 6-7), then audits all early + recent keys on turn 8:
//   - `eager-full-summary` (control): compacts the whole history into prose at
//     turns 4 and 7 (busts cache early and collapses recent turns too)
//   - `staged-by-age` (`sc-028`): collapses old turns into a summary at turn 7
//     while keeping the 2 most recent turns verbatim whole
//   - `background-presummary` (`sc-030`): computes the turns 1-4 summary in the
//     background while turns 5-6 stay on the warm prompt cache, then swaps in
//     `[held summary] + [verbatim turns 5-7]` at turn 7
//
// Usage:
//   ./run scripts/sweeps/compare-staged-compaction.ts --runs 5 --log traces/raw/staged-compaction.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";
import { gradeAuditJson } from "./compare-state-compaction.ts";

export type StagedCompactionArm = "eager-full-summary" | "staged-by-age" | "background-presummary";

export const STAGED_COMPACTION_ARMS: readonly StagedCompactionArm[] = [
  "eager-full-summary",
  "staged-by-age",
  "background-presummary",
];

function largeLogBlock(prefix: string, lines: number): string {
  const out: string[] = [];
  for (let i = 1; i <= lines; i++) {
    out.push(
      `[${prefix}:${String(i).padStart(3, "0")}] svc=ingest-worker region=us-east-${(i % 4) + 1} shard=${i} p99_ms=${40 + (i % 29)} queue_depth=${(i * 7) % 53} status=ok`,
    );
  }
  return out.join("\n");
}

const STATIC_SYSTEM_PREFIX = [
  "You are a precision operations assistant tracking early project parameters and recent deployment tokens across a long session.",
  "Always acknowledge each log update in one short sentence.",
  "Reference manual (cached prefix):",
  largeLogBlock("runbook", 60),
].join("\n");

export type StagedScenario = {
  id: string;
  turns: readonly string[];
  auditPrompt: string;
  expected: Record<string, string>;
};

export const STAGED_SCENARIOS: readonly StagedScenario[] = [
  {
    id: "st-01-orion-deploy",
    turns: [
      `Kickoff #1:\n- project_code = "ORION-7"\n- budget_cap = "42000"\nAcknowledge briefly.\n\n${largeLogBlock("t1", 40)}`,
      `Kickoff #2:\n- region_primary = "eu-central-1"\nAcknowledge briefly.\n\n${largeLogBlock("t2", 40)}`,
      `Telemetry #3 (routine):\n${largeLogBlock("t3", 40)}`,
      `Telemetry #4 (routine):\n${largeLogBlock("t4", 40)}`,
      `Telemetry #5 (routine):\n${largeLogBlock("t5", 40)}`,
      `Pre-flight #6 (recent exact detail):\n- deploy_tag = "rel-9482"\n- health_port = "8443"\nAcknowledge briefly.\n\n${largeLogBlock("t6", 30)}`,
      `Pre-flight #7 (recent exact detail):\n- canary_key = "ck-7731"\nAcknowledge briefly.\n\n${largeLogBlock("t7", 30)}`,
    ],
    auditPrompt: [
      "Final audit: return ONLY a valid JSON object with exact strings for:",
      '{"project_code": "...", "budget_cap": "...", "deploy_tag": "...", "health_port": "...", "canary_key": "..."}',
      "No markdown fences, no commentary.",
    ].join("\n"),
    expected: {
      project_code: "ORION-7",
      budget_cap: "42000",
      deploy_tag: "rel-9482",
      health_port: "8443",
      canary_key: "ck-7731",
    },
  },
  {
    id: "st-02-vega-cutover",
    turns: [
      `Kickoff #1:\n- project_code = "VEGA-3"\n- budget_cap = "18500"\nAcknowledge briefly.\n\n${largeLogBlock("v1", 40)}`,
      `Kickoff #2:\n- region_primary = "ap-south-1"\nAcknowledge briefly.\n\n${largeLogBlock("v2", 40)}`,
      `Telemetry #3 (routine):\n${largeLogBlock("v3", 40)}`,
      `Telemetry #4 (routine):\n${largeLogBlock("v4", 40)}`,
      `Telemetry #5 (routine):\n${largeLogBlock("v5", 40)}`,
      `Pre-flight #6 (recent exact detail):\n- deploy_tag = "rel-5109"\n- health_port = "9091"\nAcknowledge briefly.\n\n${largeLogBlock("v6", 30)}`,
      `Pre-flight #7 (recent exact detail):\n- canary_key = "ck-2048"\nAcknowledge briefly.\n\n${largeLogBlock("v7", 30)}`,
    ],
    auditPrompt: [
      "Final audit: return ONLY a valid JSON object with exact strings for:",
      '{"project_code": "...", "budget_cap": "...", "deploy_tag": "...", "health_port": "...", "canary_key": "..."}',
      "No markdown fences, no commentary.",
    ].join("\n"),
    expected: {
      project_code: "VEGA-3",
      budget_cap: "18500",
      deploy_tag: "rel-5109",
      health_port: "9091",
      canary_key: "ck-2048",
    },
  },
];

export type StagedCompactionRow = {
  batch: number;
  arm: StagedCompactionArm;
  scenario: string;
  pass: boolean;
  matched_keys: number;
  total_keys: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_hit_pct: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

function withCacheBreakpoint(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  if (messages.length === 0) return messages;
  return messages.map((m, idx) => {
    if (idx !== messages.length - 1 || typeof m.content !== "string") return m;
    return {
      role: m.role,
      content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }],
    };
  });
}

export async function runStagedCompactionTrial(opts: {
  arm: StagedCompactionArm;
  scenario: StagedScenario;
  modelOverride?: Model;
}): Promise<Omit<StagedCompactionRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  let totalCost = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let uncachedInput = 0;

  const callCached = async (messages: Anthropic.MessageParam[]): Promise<string> => {
    const response = await model({
      model: MODEL,
      max_tokens: 256,
      system: [{ type: "text", text: STATIC_SYSTEM_PREFIX, cache_control: { type: "ephemeral" } }],
      messages: withCacheBreakpoint(messages),
    });
    totalCost += anthropicCost(response.usage, response.model) ?? 0;
    cacheRead += response.usage.cache_read_input_tokens ?? 0;
    cacheWrite += response.usage.cache_creation_input_tokens ?? 0;
    uncachedInput += response.usage.input_tokens ?? 0;
    return textOf(response);
  };

  const summarize = async (slice: Anthropic.MessageParam[]): Promise<string> => {
    const transcript = slice
      .map((m) => `${m.role}: ${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`)
      .join("\n\n");
    const response = await model({
      model: MODEL,
      max_tokens: 256,
      system: "Summarize the conversation slice concisely, preserving exact project codes, caps, ports, and tags.",
      messages: [{ role: "user", content: transcript }],
    });
    totalCost += anthropicCost(response.usage, response.model) ?? 0;
    return textOf(response);
  };

  let messages: Anthropic.MessageParam[] = [];
  let bgSummaryPromise: Promise<string> | null = null;

  for (let i = 0; i < opts.scenario.turns.length; i++) {
    const turnNum = i + 1;
    messages.push({ role: "user", content: opts.scenario.turns[i]! });
    const reply = await callCached(messages);
    messages.push({ role: "assistant", content: reply || "Acknowledged." });

    if (turnNum === 4) {
      if (opts.arm === "eager-full-summary") {
        // Throws away cache early at turn 4
        const sum = await summarize(messages);
        messages = [
          { role: "user", content: `[COMPACTED SUMMARY]\n${sum}` },
          { role: "assistant", content: "Understood." },
        ];
      } else if (opts.arm === "background-presummary") {
        // Start summary in background for turns 1-4, hold it until turn 7 so turns 5-6 hit warm cache
        bgSummaryPromise = summarize(messages.slice());
      }
    }

    if (turnNum === 7) {
      if (opts.arm === "eager-full-summary") {
        const sum = await summarize(messages);
        messages = [
          { role: "user", content: `[COMPACTED SUMMARY]\n${sum}` },
          { role: "assistant", content: "Understood." },
        ];
      } else if (opts.arm === "staged-by-age") {
        // Collapse old turns (1-5), keep recent 2 turns (6-7 = last 4 messages) verbatim whole
        const oldSlice = messages.slice(0, -4);
        const recentWhole = messages.slice(-4);
        const sum = await summarize(oldSlice);
        messages = [
          { role: "user", content: `[COLLAPSED OLD TURNS]\n${sum}` },
          { role: "assistant", content: "Understood." },
          ...recentWhole,
        ];
      } else if (opts.arm === "background-presummary") {
        const heldSum = bgSummaryPromise ? await bgSummaryPromise : await summarize(messages.slice(0, 8));
        // Keep turns 5-7 (last 6 messages) verbatim whole alongside held summary of turns 1-4
        const recentWhole = messages.slice(-6);
        messages = [
          { role: "user", content: `[HELD PRE-SUMMARY OF TURNS 1-4]\n${heldSum}` },
          { role: "assistant", content: "Understood." },
          ...recentWhole,
        ];
      }
    }
  }

  messages.push({ role: "user", content: opts.scenario.auditPrompt });
  const finalAnswer = await callCached(messages);
  const grade = gradeAuditJson(finalAnswer, opts.scenario.expected);
  const totalTok = cacheRead + cacheWrite + uncachedInput;
  const cacheHitPct = totalTok > 0 ? Number(((cacheRead / totalTok) * 100).toFixed(1)) : 0;

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass: grade.ok,
    matched_keys: grade.matched,
    total_keys: grade.total,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    cache_hit_pct: cacheHitPct,
    ...(grade.reason ? { reason: grade.reason } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors: 0,
  };
}

export async function runStagedCompactionSweep(opts: {
  runs: number;
  arms?: readonly StagedCompactionArm[];
  scenarios?: readonly StagedScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: StagedCompactionRow[]; totalUsd: number }> {
  const arms = opts.arms ?? STAGED_COMPACTION_ARMS;
  const scenarios = opts.scenarios ?? STAGED_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# staged-compaction-sc028-sc030 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: StagedCompactionRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runStagedCompactionTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: StagedCompactionRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgHit = (ar.reduce((s, r) => s + r.cache_hit_pct, 0) / Math.max(1, ar.length)).toFixed(1);
    emit(`# summary arm=${arm} pass=${pass}/${ar.length} avgCacheHitPct=${avgHit}%`);
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: STAGED_COMPACTION_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as StagedCompactionArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runStagedCompactionSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
