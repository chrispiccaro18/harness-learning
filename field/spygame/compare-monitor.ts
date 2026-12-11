// Monitor cadence comparison for PATH//HACK Surface A (`headless`, DECISIONS.md S-05).
//
// Compares three Monitor configurations interleaved seed-by-seed on Surface A
// (`HeadlessSpygameBridge` — zero LÖVE/display dependency, runs on headless `spain`):
// - `code-only-monitor`: `$0` deterministic `codeMonitor()` only (no LLM monitor calls)
// - `triggered-monitor` (control — current S-05 default): `codeMonitor()` + `llmMonitor({ mode: "triggered" })`
// - `always-monitor`: `codeMonitor()` + `llmMonitor({ mode: "always" })` on every step
//
// Usage:
//   ./run field/spygame/compare-monitor.ts --runs 5 --log field/spygame/runs/q-NNN-spain.log
//   ./run field/spygame/compare-monitor.ts --seeds 42,43 --arms triggered-monitor,always-monitor
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { FindingCategory, MonitorFinding } from "../../envs/spygame/events.ts";
import { HeadlessSpygameBridge } from "../../envs/spygame/headless.ts";
import type { SpygameBridge } from "../../envs/spygame/protocol.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel, recording } from "../../kit/anthropic/fakes.ts";
import { emptyFindingCounts, runShapeFight } from "./compare-shapes.ts";
import type { PlayerVerdict } from "./player.ts";
import { spygameStamp } from "./version.ts";

export type MonitorArm = "code-only-monitor" | "triggered-monitor" | "always-monitor";

export const MONITOR_ARMS: readonly MonitorArm[] = [
  "code-only-monitor",
  "triggered-monitor",
  "always-monitor",
];

export type MonitorFightMetrics = {
  seed: number;
  arm: MonitorArm;
  verdict: PlayerVerdict;
  reason: string;
  steps: number;
  gameTurns: number;
  totalActions: number;
  bridgeErrors: number;
  noopActions: number;
  invalidOrNoopActions: number;
  gateDenials: number;
  playerCostUsd: number;
  monitorCostUsd: number;
  totalCostUsd: number;
  monitorCalls: number;
  wallMs: number;
  findingsByCategory: Record<FindingCategory, number>;
  findings: MonitorFinding[];
};

export function seedsFromArgs(seedsArg: string | undefined, runsArg: string | undefined, startSeed = 42): number[] {
  if (seedsArg && seedsArg.trim() !== "") {
    return seedsArg
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n));
  }
  const n = Math.max(1, Number.parseInt(runsArg ?? "5", 10));
  return Array.from({ length: n }, (_, i) => startSeed + i);
}

export async function runMonitorFight(opts: {
  arm: MonitorArm;
  seed: number;
  row?: number;
  maxSteps?: number;
  model: Model;
  modelId?: string;
  monitorModel: Model;
  monitorModelId?: string;
  bridge: SpygameBridge;
  eventLogPath?: string;
  cache?: boolean;
}): Promise<MonitorFightMetrics> {
  const monitorMode =
    opts.arm === "code-only-monitor"
      ? "code-only"
      : opts.arm === "always-monitor"
        ? "always"
        : "triggered";
  const m = await runShapeFight({
    shape: "headless-gated",
    monitorMode,
    seed: opts.seed,
    row: opts.row,
    maxSteps: opts.maxSteps,
    model: opts.model,
    modelId: opts.modelId,
    monitorModel: opts.monitorModel,
    monitorModelId: opts.monitorModelId,
    bridge: opts.bridge,
    eventLogPath: opts.eventLogPath,
    cache: opts.cache,
  });
  return {
    seed: m.seed,
    arm: opts.arm,
    verdict: m.verdict,
    reason: m.reason,
    steps: m.steps,
    gameTurns: m.gameTurns,
    totalActions: m.totalActions,
    bridgeErrors: m.bridgeErrors,
    noopActions: m.noopActions,
    invalidOrNoopActions: m.invalidOrNoopActions,
    gateDenials: m.gateDenials,
    playerCostUsd: m.playerCostUsd,
    monitorCostUsd: m.monitorCostUsd,
    totalCostUsd: m.totalCostUsd,
    monitorCalls: m.monitorCalls,
    wallMs: m.wallMs,
    findingsByCategory: m.findingsByCategory,
    findings: m.findings,
  };
}

function formatSummary(results: readonly MonitorFightMetrics[]): string {
  const arms = [...new Set(results.map((r) => r.arm))];
  const lines: string[] = [
    "",
    "=== S-05 Monitor Cadence Summary (Surface A headless) ===",
    "arm                | win   | steps | inv/noop (rate) | monCalls | mean$   | wall(s) | bug/ux/per/har/obs",
  ];
  for (const arm of arms) {
    const rows = results.filter((r) => r.arm === arm);
    const n = rows.length || 1;
    const wins = rows.filter((r) => r.verdict === "win").length;
    const meanSteps = rows.reduce((s, r) => s + r.steps, 0) / n;
    const totalActions = rows.reduce((s, r) => s + r.totalActions, 0);
    const totalInv = rows.reduce((s, r) => s + r.invalidOrNoopActions, 0);
    const invRate = totalActions > 0 ? (totalInv / totalActions) * 100 : 0;
    const monCalls = rows.reduce((s, r) => s + r.monitorCalls, 0);
    const meanUsd = rows.reduce((s, r) => s + r.totalCostUsd, 0) / n;
    const meanWallS = rows.reduce((s, r) => s + r.wallMs, 0) / n / 1000;
    const fc = emptyFindingCounts();
    for (const r of rows) {
      for (const k of Object.keys(fc) as FindingCategory[]) fc[k] += r.findingsByCategory[k];
    }
    lines.push(
      `${arm.padEnd(18)} | ${String(wins).padStart(2)}/${String(rows.length).padEnd(2)} | ` +
        `${meanSteps.toFixed(1).padStart(5)} | ${String(totalInv).padStart(3)}/${String(totalActions).padEnd(3)} (${invRate.toFixed(1).padStart(4)}%) | ` +
        `${String(monCalls).padStart(8)} | $${meanUsd.toFixed(4)} | ${meanWallS.toFixed(1).padStart(7)} | ` +
        `${fc.game_bug}/${fc.ux_mismatch}/${fc.perception_error}/${fc.harness_error}/${fc.observation}`,
    );
  }
  const grandTotal = results.reduce((s, r) => s + r.totalCostUsd, 0);
  lines.push(`Grand total API spend: $${grandTotal.toFixed(4)} across ${results.length} fights`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string" },
      seeds: { type: "string" },
      arms: { type: "string", default: MONITOR_ARMS.join(",") },
      row: { type: "string", default: "1" },
      "max-steps": { type: "string", default: "30" },
      "max-usd": { type: "string", default: "2.0" },
      model: { type: "string", default: MODEL },
      "monitor-model": { type: "string", default: MODEL },
      log: { type: "string" },
    },
  });

  const stamp = spygameStamp();
  if (stamp.origin === "unrecorded") {
    throw new Error(`spygame harness version ${stamp.id} is unrecorded in field/spygame/versions.jsonl`);
  }

  const seeds = seedsFromArgs(values.seeds, values.runs);
  const arms = values.arms.split(",").map((s) => s.trim() as MonitorArm);
  const row = Number(values.row);
  const maxSteps = Number(values["max-steps"]);
  const maxUsd = Number(values["max-usd"]);
  const playerModelId = values.model;
  const monitorModelId = values["monitor-model"];
  const logPath = values.log ? resolve(values.log) : null;

  const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
  const traceDir = resolve("traces", "raw");
  mkdirSync(traceDir, { recursive: true });

  const logLines: string[] = [];
  const emit = (line: string) => {
    console.log(line);
    logLines.push(line);
  };

  emit(`harness version ${stamp.id} (${stamp.origin})`);
  emit(
    `S-05 Spygame Surface A monitor comparison: seeds=[${seeds.join(",")}] arms=[${arms.join(",")}] ` +
      `mode=fight row=${row} maxSteps=${maxSteps} maxUsd=$${maxUsd.toFixed(2)} player=${playerModelId} monitor=${monitorModelId}`,
  );

  const results: MonitorFightMetrics[] = [];
  let spentUsd = 0;

  outer: for (const seed of seeds) {
    for (const arm of arms) {
      if (spentUsd >= maxUsd) {
        emit(`Budget cap reached ($${spentUsd.toFixed(4)} >= $${maxUsd.toFixed(2)}); stopping early.`);
        break outer;
      }
      const runTag = `s05-${arm}-s${seed}-${runStamp}`;
      const playerModel = recording(realModel(client), resolve(traceDir, `${runTag}-player.jsonl`), {
        env: { kind: "spygame-s05-player", harness: stamp.id, arm, seed, model: playerModelId },
      });
      const monitorModel = recording(realModel(client), resolve(traceDir, `${runTag}-monitor.jsonl`), {
        env: { kind: "spygame-s05-monitor", harness: stamp.id, arm, seed, model: monitorModelId },
      });
      const bridge = new HeadlessSpygameBridge();

      try {
        const m = await runMonitorFight({
          arm,
          seed,
          row,
          maxSteps,
          model: playerModel,
          modelId: playerModelId,
          monitorModel,
          monitorModelId,
          bridge,
          eventLogPath: resolve(traceDir, `${runTag}-events.jsonl`),
        });
        results.push(m);
        spentUsd += m.totalCostUsd;
        const fc = m.findingsByCategory;
        emit(
          `seed=${seed} arm=${arm.padEnd(18)} verdict=${m.verdict.padEnd(10)} steps=${String(m.steps).padStart(2)} ` +
            `turns=${String(m.gameTurns).padStart(2)} acts=${String(m.totalActions).padStart(2)} ` +
            `invalid=${m.invalidOrNoopActions}/${m.totalActions} denials=${m.gateDenials} ` +
            `cost=$${m.totalCostUsd.toFixed(4)}(p=$${m.playerCostUsd.toFixed(4)},m=$${m.monitorCostUsd.toFixed(4)}/${m.monitorCalls}c) ` +
            `wall=${(m.wallMs / 1000).toFixed(1)}s findings=bug:${fc.game_bug}/ux:${fc.ux_mismatch}/per:${fc.perception_error}/har:${fc.harness_error}/obs:${fc.observation}`,
        );
      } finally {
        await bridge.close();
      }
    }
  }

  emit(formatSummary(results));
  emit(`RIOJA_SPENT_USD=${spentUsd.toFixed(4)}`);
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, `${logLines.join("\n")}\n`, "utf8");
    console.log(`Log written to ${logPath}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
