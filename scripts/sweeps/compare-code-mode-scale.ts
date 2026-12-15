// Cloud sweep for Lesson 11a / DC-10: 120-tool delivery at scale.
//
// Graduates `docs/guides/code-mode.md` & `DC-10` (11a, previously n=2/cell)
// to an n=5 screen (or n=10 confirmation) comparing:
//   - `upfront-120` (control): all 120 tool schemas sent every turn (cached)
//   - `inline-disclose-120`: fixed `[search_tools, call_tool]` (cache warm)
//   - `code-mode`: `[search_tools, execute_code]` in hardened Worker+VM sandbox
//
// Usage:
//   ./run scripts/sweeps/compare-code-mode-scale.ts --runs 5 --log scripts/sweeps/runs/q-NNN-spain.log
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { MODEL } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { type DeliveryArm, runScaleArm, type ScaleRunStats } from "../../lessons/11-code-mode/a-scale-delivery.ts";
import { createCatalog } from "../../lessons/11-code-mode/catalog.ts";
import { createOpsWorld, SCALE_TASKS } from "../../lessons/11-code-mode/ops-world.ts";

export const CODE_MODE_SCALE_ARMS: readonly DeliveryArm[] = [
  "upfront-120",
  "inline-disclose-120",
  "code-mode",
];

export function formatScaleRiojaRow(stats: ScaleRunStats): string {
  return `RIOJA_ROW ${JSON.stringify({
    batch: stats.run,
    arm: stats.arm,
    scenario: stats.taskId,
    pass: stats.ok,
    reason: stats.ok ? undefined : stats.gradeDetail,
    denials: 0,
    errors: stats.errors,
    api_usd: Number(stats.costUsd.toFixed(6)),
    wall_s: Number((stats.wallMs / 1000).toFixed(2)),
    turns: stats.turns,
    total_prompt_tokens: stats.totalPromptTokens,
    cache_read_tokens: stats.cacheReadTokens,
  })}`;
}

export async function runCodeModeScaleSweep(opts: {
  runs: number;
  arms?: readonly DeliveryArm[];
  model?: Model;
  record?: boolean;
  emit?: (line: string) => void;
}): Promise<{ rows: ScaleRunStats[]; totalUsd: number }> {
  const arms = opts.arms ?? CODE_MODE_SCALE_ARMS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const world = createOpsWorld(60, 4);
  const catalog = createCatalog();
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# code-mode-scale · date=${today} · model=${MODEL} · arms=${arms.join(",")} · tasks=${SCALE_TASKS.length} · runs=${opts.runs}`,
  );

  const rows: ScaleRunStats[] = [];
  let totalUsd = 0;

  for (let run = 1; run <= opts.runs; run++) {
    for (const task of SCALE_TASKS) {
      for (const arm of arms) {
        const stats = await runScaleArm({
          arm,
          task,
          run,
          world,
          catalog,
          model: opts.model,
          record: opts.record ?? true,
          quiet: true,
        });
        rows.push(stats);
        totalUsd += stats.costUsd;
        emit(formatScaleRiojaRow(stats));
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
      arms: { type: "string", default: CODE_MODE_SCALE_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as DeliveryArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runCodeModeScaleSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
