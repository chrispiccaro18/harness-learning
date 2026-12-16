// 10b · Pausing & resuming mid-run: tool-boundary hooks vs. mid-node `interrupt()`.
//
// Compares three ways to pause a harness for human approval/clarification:
//   1. `tool-boundary`: explicit gate before executing a write tool, saving a
//      pending-call checkpoint to disk and resuming in a fresh runner (0 re-executed
//      pre-pause side effects).
//   2. `interrupt-unmemoized`: LangGraph-style exception-driven `interrupt()` inside
//      a node without `@task` memoization — resuming re-runs the node from line 1
//      and duplicates pre-pause side effects (`2` instead of `1`).
//   3. `interrupt-task-memo`: `interrupt()` with `ctx.task(name, fn)` memoization
//      (`0` duplicate side effects when deterministic, PLUS a probe showing what
//      breaks when a non-deterministic branch before `interrupt()` shifts call order).
//
// The mechanisms are in tool-boundary.ts (1) and interrupt.ts (2 and 3), the
// offline probes in pause-probes.ts, and the live trial runner in pause-live.ts.
//
//   ./run lessons/10-durability/b-pause-resume.ts --offline-only
//   ./run lessons/10-durability/b-pause-resume.ts --runs 2
import { parseArgs } from "node:util";
import { createDesk } from "../../envs/desk/desk.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { realModel } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import {
  acmeDuplicateChargeTicket,
  ISSUE_CREDIT_TOOL,
  type LivePauseVariant,
  mentionsCredit45,
  runLivePauseResumeTrial,
} from "./pause-live.ts";
import { type PauseProbeRow, runOfflinePauseProbes } from "./pause-probes.ts";
import type { UsageTotals } from "./usage.ts";

export {
  acmeDuplicateChargeTicket,
  ISSUE_CREDIT_TOOL,
  type LivePauseVariant,
  mentionsCredit45,
  type PauseProbeRow,
  runLivePauseResumeTrial,
  runOfflinePauseProbes,
};

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        runs: { type: "string", default: "2" },
        "offline-only": { type: "boolean", default: false },
      },
    });
    const runs = Number(values.runs);

    console.log(cyan("\n══ 10b · Part 1: Deterministic pause/resume & replay-order probes (offline) ══"));
    const probes = await runOfflinePauseProbes();
    table(
      probes.map((p) => ({
        probe: p.probe,
        "paused & resumed": p.pausedCleanly ? "yes" : "NO",
        "pre-pause effects": p.prePauseSideEffects,
        "credit runs": p.gatedEffectRuns,
        "task cache hits": p.taskCacheHits,
        "resume value": p.resumedValueUsed,
        anomaly: p.anomaly,
      })),
    );

    if (values["offline-only"]) return;

    console.log(cyan(`\n══ 10b · Part 2: Live desk credit approval pause & resume (n = ${runs}/arm) ══`));
    const desk = createDesk(40, 4);
    const baseModel = realModel(client);
    const variants: LivePauseVariant[] = ["tool-boundary", "interrupt-unmemoized", "interrupt-task-memo"];
    const summary: Record<string, string | number>[] = [];

    for (const variant of variants) {
      const batch: {
        variant: LivePauseVariant;
        ok: boolean;
        pausedOnce: boolean;
        complianceAudits: number;
        creditsIssued: number;
        usage: UsageTotals;
        answer: string;
      }[] = [];
      for (let r = 1; r <= runs; r++) {
        console.log(dim(`   running ${variant} trial ${r}/${runs}...`));
        batch.push(await runLivePauseResumeTrial({ variant, runIndex: r, desk, baseModel, record: true }));
      }
      const passed = batch.filter((x) => x.ok).length;
      const avg = (fn: (x: (typeof batch)[number]) => number) =>
        batch.reduce((s, x) => s + fn(x), 0) / batch.length;

      summary.push({
        variant,
        passed: `${passed}/${runs}`,
        "paused cleanly": `${batch.filter((x) => x.pausedOnce).length}/${runs}`,
        "audit effects (expected 1)": avg((x) => x.complianceAudits).toFixed(1),
        "credits issued": avg((x) => x.creditsIssued).toFixed(1),
        "model calls": avg((x) => x.usage.turns).toFixed(1),
        "avg $": `$${avg((x) => x.usage.cost).toFixed(5)}`,
        "avg ms": Math.round(avg((x) => x.usage.ms)),
      });
    }

    console.log();
    table(summary);
  });
}
