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
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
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
import { type OfflinePersistenceRow, runOfflinePersistenceBenchmark } from "./persistence-probes.ts";
import { sumUsage, wrapRecordedModel } from "./usage.ts";

export { type OfflinePersistenceRow, runOfflinePersistenceBenchmark };

function makeStore(shape: PersistenceShape, dir: string, snapshotEvery: number): CheckpointStore {
  if (shape === "jsonl-replay") return createJsonlReplayStore(dir);
  if (shape === "full-snapshots") return createFullSnapshotStore(dir);
  return createDeltaPeriodicStore(dir, snapshotEvery);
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
