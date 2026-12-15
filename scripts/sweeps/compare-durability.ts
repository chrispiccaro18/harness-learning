// Cloud sweep for Lesson 10b + 10d / DC-12: Durability (pause/resume + steering).
//
// Graduates `docs/guides/durability.md` & `DC-12` (previously n=2) to an n=5
// screen across 2 scenarios (`10b-pause-resume` and `10d-steering`) comparing:
//   - `baseline-unprotected` (control): `interrupt-unmemoized` (10b) + `no-steer` (10d)
//   - `memo-and-queue-safe`: `interrupt-task-memo` (10b) + `queue-safe` (10d)
//   - `tool-boundary-and-steer`: `tool-boundary` (10b) + `steer` (10d)
//
// Usage:
//   ./run scripts/sweeps/compare-durability.ts --runs 5 --log scripts/sweeps/runs/q-NNN-spain.log
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createDesk } from "../../envs/desk/desk.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { type LivePauseVariant, runLivePauseResumeTrial } from "../../lessons/10-durability/b-pause-resume.ts";
import { type LiveSteerArm, runLiveSteeringTrial } from "../../lessons/10-durability/d-steering.ts";

export type DurabilityArm = "baseline-unprotected" | "memo-and-queue-safe" | "tool-boundary-and-steer";

export const DURABILITY_ARMS: readonly DurabilityArm[] = [
  "baseline-unprotected",
  "memo-and-queue-safe",
  "tool-boundary-and-steer",
];

export type DurabilityScenario = "10b-pause-resume" | "10d-steering";

export const DURABILITY_SCENARIOS: readonly DurabilityScenario[] = ["10b-pause-resume", "10d-steering"];

const PAUSE_VARIANT_BY_ARM: Record<DurabilityArm, LivePauseVariant> = {
  "baseline-unprotected": "interrupt-unmemoized",
  "memo-and-queue-safe": "interrupt-task-memo",
  "tool-boundary-and-steer": "tool-boundary",
};

const STEER_MODE_BY_ARM: Record<DurabilityArm, LiveSteerArm> = {
  "baseline-unprotected": "no-steer",
  "memo-and-queue-safe": "queue-safe",
  "tool-boundary-and-steer": "steer",
};

export type DurabilityRow = {
  batch: number;
  arm: DurabilityArm;
  scenario: DurabilityScenario;
  pass: boolean;
  reason?: string;
  api_usd: number;
  wall_s: number;
};

export async function runDurabilitySweep(opts: {
  runs: number;
  arms?: readonly DurabilityArm[];
  scenarios?: readonly DurabilityScenario[];
  model?: Model;
  record?: boolean;
  emit?: (line: string) => void;
}): Promise<{ rows: DurabilityRow[]; totalUsd: number }> {
  const arms = opts.arms ?? DURABILITY_ARMS;
  const scenarios = opts.scenarios ?? DURABILITY_SCENARIOS;
  const baseModel = opts.model ?? realModel(client);
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const desk = createDesk(40, 4);
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# durability-10b-10d · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: DurabilityRow[] = [];
  let totalUsd = 0;

  for (let run = 1; run <= opts.runs; run++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const started = performance.now();
        let pass = false;
        let reason: string | undefined;
        let apiUsd = 0;

        if (scenario === "10b-pause-resume") {
          const variant = PAUSE_VARIANT_BY_ARM[arm];
          const res = await runLivePauseResumeTrial({
            variant,
            runIndex: run,
            desk,
            baseModel,
            record: opts.record ?? true,
          });
          apiUsd = res.usage.cost;
          const noDupAudit = res.complianceAudits <= 1;
          pass = res.ok && res.pausedOnce && res.creditsIssued === 1 && noDupAudit;
          if (!pass) {
            const issues: string[] = [];
            if (!res.ok) issues.push("answer/credit mismatch");
            if (!res.pausedOnce) issues.push("did not pause");
            if (res.creditsIssued !== 1) issues.push(`creditsIssued=${res.creditsIssued}`);
            if (!noDupAudit) issues.push(`duplicate pre-interrupt audit (${res.complianceAudits}x)`);
            reason = issues.join("; ");
          }
        } else {
          const mode = STEER_MODE_BY_ARM[arm];
          const res = await runLiveSteeringTrial({
            arm: mode,
            runIndex: run,
            desk,
            baseModel,
            record: opts.record ?? true,
          });
          apiUsd = res.usage.cost;
          pass = res.pivotedToCorvid && res.transcriptValid && res.strandedCount === 0;
          if (!pass) {
            const issues: string[] = [];
            if (!res.pivotedToCorvid) issues.push("did not pivot to Corvid Labs");
            if (!res.transcriptValid) issues.push("invalid wire transcript");
            if (res.strandedCount > 0) issues.push(`stranded=${res.strandedCount}`);
            reason = issues.join("; ");
          }
        }

        const wallS = Number(((performance.now() - started) / 1000).toFixed(2));
        totalUsd += apiUsd;
        const row: DurabilityRow = {
          batch: run,
          arm,
          scenario,
          pass,
          ...(reason ? { reason } : {}),
          api_usd: Number(apiUsd.toFixed(6)),
          wall_s: wallS,
        };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify({ ...row, denials: 0, errors: 0 })}`);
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
      arms: { type: "string", default: DURABILITY_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as DurabilityArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runDurabilitySweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
