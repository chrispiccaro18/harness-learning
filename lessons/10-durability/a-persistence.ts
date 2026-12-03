// 10a · Persistence & replay shapes.
//
// Compares three checkpoint shapes (`jsonl-replay`, `full-snapshots`, `delta-periodic`)
// and three durability policies (`"sync"`, `"async"`, `"exit"`):
//   1. Deterministic 100-turn offline benchmark (`--turns 100`, up to 200):
//      cumulative bytes written (O(N) vs. O(N²)), retained disk bytes, foreground
//      persistence latency, crash loss window at turn 50, and cold resume latency.
//   2. Live `claude-haiku-5-5` desk audit across a simulated mid-run crash after
//      turn 1 and cold resume from disk (`--runs 2`), comparing `jsonl-replay`
//      (`sync`), `delta-periodic` (`sync`), and `durability: "exit"`.
//
// The shapes are in checkpoints.ts, and the run that uses them is durable-run.ts.
//
//   ./run lessons/10-durability/a-persistence.ts --offline-only
//   ./run lessons/10-durability/a-persistence.ts --turns 100 --runs 2
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, createDesk, type Desk, findIds } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { type Model, realModel, reply, scripted, type Step } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import {
  type CheckpointStore,
  createDeltaPeriodicStore,
  createFullSnapshotStore,
  createJsonlReplayStore,
  type DurabilityMode,
  type PersistenceShape,
} from "./checkpoints.ts";
import { runDurableAgent } from "./durable-run.ts";
import { sleep, sumUsage, wrapRecordedModel } from "./usage.ts";

// ── Part 1: Deterministic 100-turn storage, crash-window & resume benchmark ─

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
      // 1) Full uninterrupted N-turn run to measure total bytes written, disk footprint & cold resume.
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

      // Average 25 cold reloads so sub-millisecond resume latency is steady.
      let totalColdMs = 0;
      const reloads = 25;
      for (let r = 0; r < reloads; r++) {
        const loaded = fullStore.loadCold();
        totalColdMs += loaded.coldResumeMs;
      }

      // 2) Simulated hard process crash right after `crashStep` (turn 50 of 100).
      // Give the fake model a 3ms per-turn cadence so `"async"` (10ms background flush)
      // persists earlier turns while leaving its in-flight write window (~2–4 turns) exposed,
      // contrasting with `"sync"` (0 lost) and `"exit"` (all 50 uncommitted turns lost).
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

// ── Part 2: Live crash + cold-resume multi-step desk run ────────────────────

export function expectedCorvidBugs(desk: Desk) {
  return desk.tickets
    .filter((t) => t.customer === "Corvid Labs" && t.status === "open" && t.kind === "bug")
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function gradeCorvidOpenedDates(replyText: string, desk: Desk): {
  ok: boolean;
  datesMatched: number;
  expectedCount: number;
  detail: string;
} {
  const expected = expectedCorvidBugs(desk);
  const line = answerLine(replyText);
  if (!line) {
    return { ok: false, datesMatched: 0, expectedCount: expected.length, detail: "missing ANSWER line" };
  }
  const mentioned = new Set(findIds(line));
  const extras = [...mentioned].filter((id) => !expected.some((t) => t.id === id));
  let matched = 0;
  for (const t of expected) {
    if (new RegExp(`${t.id}[^\\n;,]*${t.opened}`).test(line)) matched += 1;
  }
  const ok = matched === expected.length && extras.length === 0;
  const detail = ok
    ? "exact"
    : `matched ${matched}/${expected.length}${extras.length ? `, extra ${extras.join(",")}` : ""}`;
  return { ok, datesMatched: matched, expectedCount: expected.length, detail };
}

export type LiveCrashArm = {
  name: string;
  shape: PersistenceShape;
  durability: DurabilityMode;
};

export const LIVE_CRASH_ARMS: LiveCrashArm[] = [
  { name: "jsonl-replay (sync)", shape: "jsonl-replay", durability: "sync" },
  { name: "delta-periodic (sync)", shape: "delta-periodic", durability: "sync" },
  { name: "exit-only (exit)", shape: "delta-periodic", durability: "exit" },
];

export async function runLiveCrashResumeTrial(opts: {
  arm: LiveCrashArm;
  runIndex: number;
  desk: Desk;
  baseModel: Model;
  record?: boolean;
}) {
  const { arm, runIndex, desk, baseModel, record = true } = opts;
  const dir = mkdtempSync(join(tmpdir(), `10a-live-${arm.shape}-${arm.durability}-`));
  const prompt =
    "Find every open bug for Corvid Labs on the support desk. First list their open bugs, then read each matching ticket in full with get_ticket to find its exact opened date (YYYY-MM-DD).\n" +
    "End with one line: ANSWER: T-XXXX=YYYY-MM-DD; T-YYYY=YYYY-MM-DD; ...";
  const system =
    "You are a support desk analyst. Always call list_tickets first to get matching IDs, then call get_ticket on those IDs to read opened dates.";

  let listTicketsCalls = 0;
  const baseExec = narrowExecute(desk);
  const execute = (call: Anthropic.ToolUseBlock): string => {
    if (call.name === "list_tickets") listTicketsCalls += 1;
    return baseExec(call);
  };

  try {
    const slug = arm.durability === "exit" ? "exit" : arm.shape;
    // Session 1: crashes right after turn 1 finishes (`crashAfterStep: 1`).
    const store1 = makeStore(arm.shape, dir, 2);
    const rec1 = wrapRecordedModel(
      baseModel,
      `10a-${slug}-r${runIndex}-s1`,
      { kind: "10a-persistence", arm: arm.name, run: runIndex, session: 1 },
      record,
    );
    const s1 = await runDurableAgent({
      model: rec1.model,
      store: store1,
      durability: arm.durability,
      prompt,
      system,
      tools: [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS],
      execute,
      crashAfterStep: 1,
      maxTurns: 10,
    });

    // Session 2: brand-new store instance cold-loading from `dir` after crash.
    const store2 = makeStore(arm.shape, dir, 2);
    const coldProbe = store2.loadCold();
    const rec2 = wrapRecordedModel(
      baseModel,
      `10a-${slug}-r${runIndex}-s2`,
      { kind: "10a-persistence", arm: arm.name, run: runIndex, session: 2, resumedStep: coldProbe.step },
      record,
    );
    const s2 = await runDurableAgent({
      model: rec2.model,
      store: store2,
      durability: arm.durability,
      prompt,
      resumeFromDisk: true,
      system,
      tools: [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS],
      execute,
      maxTurns: 10,
    });

    const grade = gradeCorvidOpenedDates(s2.answer, desk);
    const totalUsage = sumUsage([s1.usage, s2.usage]);

    return {
      arm: arm.name,
      ok: grade.ok,
      datesMatched: grade.datesMatched,
      expectedCount: grade.expectedCount,
      s1Completed: s1.completedSteps,
      lostSteps: s1.completedSteps - coldProbe.step,
      resumedAtStep: coldProbe.step,
      coldResumeMs: coldProbe.coldResumeMs,
      s2ModelCalls: s2.usage.turns,
      totalModelCalls: totalUsage.turns,
      listTicketsCalls,
      totalUsage,
      answer: s2.answer,
      traces: [rec1.trace, rec2.trace].filter(Boolean),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        turns: { type: "string", default: "100" },
        "snapshot-every": { type: "string", default: "20" },
        runs: { type: "string", default: "2" },
        "offline-only": { type: "boolean", default: false },
      },
    });
    const turns = Math.min(200, Math.max(10, Number(values.turns)));
    const snapshotEvery = Number(values["snapshot-every"]);
    const runs = Number(values.runs);

    console.log(cyan(`\n══ 10a · Part 1: Deterministic ${turns}-turn persistence & crash benchmark (offline) ══`));
    const benchRows = await runOfflinePersistenceBenchmark({ turns, snapshotEvery, ioFlushMs: 2 });
    table(
      benchRows.map((r) => ({
        shape: r.shape,
        durability: r.durability,
        turns: r.turns,
        "written KB": r.writtenKB.toFixed(1),
        "disk KB": r.diskKB.toFixed(1),
        "fg persist ms": r.fgPersistMs.toFixed(1),
        "cold resume ms": r.coldResumeMs.toFixed(3),
        [`crash@${Math.floor(turns / 2)} lost`]: r.crashLostTurns,
        "resumed step": r.recoveredStep,
      })),
    );

    if (values["offline-only"]) return;

    console.log(
      cyan(`\n══ 10a · Part 2: Live crash after turn 1 + cold resume from disk (n = ${runs}/arm) ══`),
    );
    const desk = createDesk(40, 4);
    const baseModel = realModel(client);
    const summaryRows: Record<string, string | number>[] = [];

    for (const arm of LIVE_CRASH_ARMS) {
      const armRuns: Awaited<ReturnType<typeof runLiveCrashResumeTrial>>[] = [];
      for (let r = 1; r <= runs; r++) {
        console.log(dim(`   running ${arm.name} trial ${r}/${runs}...`));
        const res = await runLiveCrashResumeTrial({ arm, runIndex: r, desk, baseModel, record: true });
        armRuns.push(res);
      }
      const passed = armRuns.filter((x) => x.ok).length;
      const avg = (fn: (x: (typeof armRuns)[number]) => number) =>
        armRuns.reduce((s, x) => s + fn(x), 0) / armRuns.length;

      summaryRows.push({
        arm: arm.name,
        passed: `${passed}/${runs}`,
        "dates kept": `${avg((x) => x.datesMatched).toFixed(1)}/${armRuns[0]?.expectedCount ?? 5}`,
        "lost steps": avg((x) => x.lostSteps).toFixed(1),
        "s2 calls": avg((x) => x.s2ModelCalls).toFixed(1),
        "total calls": avg((x) => x.totalModelCalls).toFixed(1),
        "list_tickets calls": avg((x) => x.listTicketsCalls).toFixed(1),
        "cold ms": avg((x) => x.coldResumeMs).toFixed(2),
        "total in": Math.round(avg((x) => x.totalUsage.input)),
        "avg $": `$${avg((x) => x.totalUsage.cost).toFixed(5)}`,
        "avg ms": Math.round(avg((x) => x.totalUsage.ms)),
      });
    }

    console.log();
    table(summaryRows);
  });
}
