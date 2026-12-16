// Deterministic 100-turn storage, crash-window, and resume benchmark for 10a.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { type Model, reply, scripted, type Step } from "../../kit/anthropic/fakes.ts";
import {
  type CheckpointStore,
  createDeltaPeriodicStore,
  createFullSnapshotStore,
  createJsonlReplayStore,
  type DurabilityMode,
  type PersistenceShape,
} from "./checkpoints.ts";
import { runDurableAgent } from "./durable-run.ts";
import { sleep } from "./usage.ts";

function buildLongSessionScript(turns: number): Step[] {
  const steps: Step[] = [];
  for (let i = 1; i < turns; i++) {
    const padded = String((i % 40) + 1).padStart(4, "0");
    steps.push(
      reply({
        text: `Checking ticket T-${padded} on step ${i} to track recurring sync and billing symptoms.`,
        calls: [{ name: "inspect_step", input: { step: i, ticket_id: `T-${padded}` } }],
      }),
    );
  }
  steps.push(reply({ text: `Completed ${turns}-turn inspection. ANSWER: all ${turns} steps verified.` }));
  return steps;
}

const BENCH_TOOL: Anthropic.Tool = {
  name: "inspect_step",
  description: "Synthetic deterministic step tool returning ~260 bytes of structured ticket telemetry.",
  input_schema: {
    type: "object",
    properties: { step: { type: "number" }, ticket_id: { type: "string" } },
    required: ["step", "ticket_id"],
    additionalProperties: false,
  },
  strict: true,
};

function makeStore(shape: PersistenceShape, dir: string, snapshotEvery: number): CheckpointStore {
  if (shape === "jsonl-replay") return createJsonlReplayStore(dir);
  if (shape === "full-snapshots") return createFullSnapshotStore(dir);
  return createDeltaPeriodicStore(dir, snapshotEvery);
}

export type OfflinePersistenceRow = {
  shape: PersistenceShape;
  durability: DurabilityMode;
  turns: number;
  writtenKB: number;
  diskKB: number;
  fgPersistMs: number;
  coldResumeMs: number;
  crashLostTurns: number;
  recoveredStep: number;
};

export async function runOfflinePersistenceBenchmark(opts: {
  turns?: number;
  snapshotEvery?: number;
  ioFlushMs?: number;
}): Promise<OfflinePersistenceRow[]> {
  const turns = opts.turns ?? 100;
  const snapshotEvery = opts.snapshotEvery ?? 20;
  const ioFlushMs = opts.ioFlushMs ?? 2;
  const crashStep = Math.floor(turns / 2);

  const configs: { shape: PersistenceShape; durability: DurabilityMode }[] = [
    { shape: "jsonl-replay", durability: "sync" },
    { shape: "full-snapshots", durability: "sync" },
    { shape: "delta-periodic", durability: "sync" },
    { shape: "delta-periodic", durability: "async" },
    { shape: "delta-periodic", durability: "exit" },
  ];

  const results: OfflinePersistenceRow[] = [];

  for (const cfg of configs) {
    const root = mkdtempSync(join(tmpdir(), `10a-bench-${cfg.shape}-${cfg.durability}-`));
    try {
      const fullDir = join(root, "full");
      const fullStore = makeStore(cfg.shape, fullDir, snapshotEvery);
      const fullModel = scripted(buildLongSessionScript(turns));
      const fullRun = await runDurableAgent({
        model: fullModel,
        modelId: "fake",
        store: fullStore,
        durability: cfg.durability,
        prompt: `Audit ${turns} sequential desk events and report summary.`,
        tools: [BENCH_TOOL],
        execute: (call) => {
          const inp = call.input as { step: number; ticket_id: string };
          return `step=${inp.step} ticket=${inp.ticket_id} status=open area=sync customer="Corvid Labs" note="Progress bar stalls at 99% after reconnect; reproduced across 3 client logs."`;
        },
        maxTurns: turns + 5,
        ioFlushMs,
      });

      let totalColdMs = 0;
      const reloads = 25;
      for (let r = 0; r < reloads; r++) {
        const loaded = fullStore.loadCold();
        totalColdMs += loaded.coldResumeMs;
      }

      const crashDir = join(root, "crash");
      const crashStore = makeStore(cfg.shape, crashDir, snapshotEvery);
      const baseCrashModel = scripted(buildLongSessionScript(turns));
      const crashModel: Model = async (req) => {
        if (ioFlushMs > 0) await sleep(3);
        return baseCrashModel(req);
      };
      const crashed = await runDurableAgent({
        model: crashModel,
        modelId: "fake",
        store: crashStore,
        durability: cfg.durability,
        prompt: `Audit ${turns} sequential desk events and report summary.`,
        tools: [BENCH_TOOL],
        execute: (call) => {
          const inp = call.input as { step: number; ticket_id: string };
          return `step=${inp.step} ticket=${inp.ticket_id} status=open area=sync`;
        },
        maxTurns: turns + 5,
        ioFlushMs: cfg.durability === "async" ? 10 : ioFlushMs,
        crashAfterStep: crashStep,
      });
      const recovered = crashStore.loadCold();

      results.push({
        shape: cfg.shape,
        durability: cfg.durability,
        turns,
        writtenKB: Number((fullStore.cumulativeBytesWritten() / 1024).toFixed(1)),
        diskKB: Number((fullStore.retainedBytesOnDisk() / 1024).toFixed(1)),
        fgPersistMs: Number(fullRun.foregroundPersistMs.toFixed(1)),
        coldResumeMs: Number((totalColdMs / reloads).toFixed(3)),
        crashLostTurns: crashed.completedSteps - recovered.step,
        recoveredStep: recovered.step,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  return results;
}
