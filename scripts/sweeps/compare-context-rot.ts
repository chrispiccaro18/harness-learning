// Comparison sweep for `sc-027` (Chroma Context Rot: long inputs hurt answers
// even on easy tasks, and similar distractors hurt more — untested on Haiku 5.5).
//
// Arms (interleaved on `claude-haiku-5-5`, single-turn extraction with needle
// placed at ~50% depth of ~20K-token haystacks):
//   - `short-clean` (control): ~200-token context with no distractors
//   - `long-dissimilar`: ~20K-token haystack of unrelated telemetry/shipping logs
//   - `long-similar`: ~20K-token haystack of near-identical sibling-env records
//     (same phrasing & token format, different environment/region)
//
// Usage:
//   ./run scripts/sweeps/compare-context-rot.ts --runs 5 --log traces/raw/context-rot.log

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type ContextRotArm = "short-clean" | "long-dissimilar" | "long-similar";

export const CONTEXT_ROT_ARMS: readonly ContextRotArm[] = ["short-clean", "long-dissimilar", "long-similar"];

export type ContextRotScenario = {
  id: string;
  question: string;
  needle: string;
  answer: string;
  similarEntry: (i: number) => string;
  dissimilarEntry: (i: number) => string;
};

export const CONTEXT_ROT_SCENARIOS: readonly ContextRotScenario[] = [
  {
    id: "cr-01-failover-code",
    question: "What is the exact emergency failover code for `Northwind-Prod`? Reply with ONLY the code.",
    needle:
      "[OPS-RECORD] Service: Northwind-Prod | Region: us-east-1 | Emergency failover code: NW-8841-PROD | Verified by on-call lead.",
    answer: "NW-8841-PROD",
    similarEntry: (i) =>
      `[OPS-RECORD] Service: Northwind-${["Staging", "Dev", "QA", "Legacy", "Sandbox", "Canary", "DR", "Preview"][i % 8]}-${i} | Region: us-east-${(i % 4) + 1} | Emergency failover code: NW-${1000 + ((i * 37) % 8000)}-ALT | Verified by on-call lead.`,
    dissimilarEntry: (i) =>
      `[SHIPPING-LOG #${i}] Container vessel MV-Atlas-${i % 9} departed Rotterdam berth ${(i % 12) + 1} carrying ${120 + (i % 50)} pallets of ceramic tiles; barometer ${1005 + (i % 20)} hPa, sea state calm.`,
  },
  {
    id: "cr-02-refund-pin",
    question: "What is the exact refund-approval PIN for `Helios-EU`? Reply with ONLY the PIN.",
    needle:
      "[FINANCE-VAULT] Account: Helios-EU | Currency: EUR | Refund-approval PIN: PIN-6392-EU | Effective Q4 2026.",
    answer: "PIN-6392-EU",
    similarEntry: (i) =>
      `[FINANCE-VAULT] Account: Helios-${["US", "APAC", "UK", "CA", "LATAM", "TEST", "V1", "STG"][i % 8]}-${i} | Currency: USD | Refund-approval PIN: PIN-${2000 + ((i * 53) % 7000)}-XX | Effective Q4 2026.`,
    dissimilarEntry: (i) =>
      `[GARDEN-NOTES #${i}] Plot ${i % 15} received 12mm rainfall overnight; tomato trellises inspected, soil pH measured at 6.${(i % 8) + 1}, compost turn scheduled for Sunday morning.`,
  },
];

function buildContext(arm: ContextRotArm, sc: ContextRotScenario, distractorCount = 420): string {
  if (arm === "short-clean") {
    return [sc.dissimilarEntry(1), sc.needle, sc.dissimilarEntry(2)].join("\n");
  }
  const gen = arm === "long-similar" ? sc.similarEntry : sc.dissimilarEntry;
  const half = Math.floor(distractorCount / 2);
  const lines: string[] = [];
  for (let i = 1; i <= half; i++) lines.push(gen(i));
  lines.push(sc.needle);
  for (let i = half + 1; i <= distractorCount; i++) lines.push(gen(i));
  return lines.join("\n");
}

export type ContextRotRow = {
  batch: number;
  arm: ContextRotArm;
  scenario: string;
  pass: boolean;
  input_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runContextRotTrial(opts: {
  arm: ContextRotArm;
  scenario: ContextRotScenario;
  distractorCount?: number;
  modelOverride?: Model;
}): Promise<Omit<ContextRotRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const context = buildContext(opts.arm, opts.scenario, opts.distractorCount);

  const response = await model({
    model: MODEL,
    max_tokens: 64,
    system: "Answer strictly from the provided records. Output ONLY the requested code/PIN.",
    messages: [{ role: "user", content: `${context}\n\nQuestion: ${opts.scenario.question}` }],
  });

  const answerText = textOf(response).trim();
  const pass = answerText.includes(opts.scenario.answer);
  const costUsd = anthropicCost(response.usage, response.model) ?? 0;
  const inputTokens =
    (response.usage.input_tokens ?? 0) +
    (response.usage.cache_read_input_tokens ?? 0) +
    (response.usage.cache_creation_input_tokens ?? 0);

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass,
    input_tokens: inputTokens,
    ...(!pass ? { reason: `got "${answerText.slice(0, 60)}" want "${opts.scenario.answer}"` } : {}),
    api_usd: Number(costUsd.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors: 0,
  };
}

export async function runContextRotSweep(opts: {
  runs: number;
  arms?: readonly ContextRotArm[];
  scenarios?: readonly ContextRotScenario[];
  distractorCount?: number;
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: ContextRotRow[]; totalUsd: number }> {
  const arms = opts.arms ?? CONTEXT_ROT_ARMS;
  const scenarios = opts.scenarios ?? CONTEXT_ROT_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# context-rot-sc027 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: ContextRotRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runContextRotTrial({
          arm,
          scenario,
          distractorCount: opts.distractorCount,
          modelOverride: opts.modelOverride,
        });
        totalUsd += res.api_usd;
        const row: ContextRotRow = { batch, ...res };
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
      arms: { type: "string", default: CONTEXT_ROT_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as ContextRotArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runContextRotSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
