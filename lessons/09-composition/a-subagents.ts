// Subagent isolation, handoff loss, worker world-view & way out, and recursion cap.
//
// Three small experiments on the support desk:
//   1. handoff:    single agent vs. orchestrator + subagent with prose summary
//                  handoff vs. structured line-per-ticket handoff on a detail-heavy
//                  audit (IDs + exact opened dates for Corvid Labs' open bugs).
//   2. way-out:    a worker whose first request asks for data the desk does not
//                  have (SLA tier & contract value) vs. an answerable task,
//                  comparing no-way-out against a sanctioned `cannot_answer` tool.
//   3. recursion:  an orchestrator (depth 0) delegating to a worker (depth 1)
//                  that tries to delegate again (depth 2), refused in code by
//                  `maxDepth = 1` so the worker must finish the job itself.
//
// Each experiment is in its own file: handoff-loss.ts, way-out.ts and
// recursion-cap.ts. This script runs them and prints the results.
//
//   ./run lessons/09-composition/a-subagents.ts
//   ./run lessons/09-composition/a-subagents.ts --runs 2
import { parseArgs } from "node:util";
import { createDesk } from "../../envs/desk/desk.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { realModel } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { type HandoffMode, runHandoffArm } from "./handoff-loss.ts";
import { runRecursionCapTest } from "./recursion-cap.ts";
import { runWayOutCase } from "./way-out.ts";

// ── CLI entry point ─────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        runs: { type: "string", default: "2" },
      },
    });
    const runs = Number(values.runs);
    const desk = createDesk(40, 4);
    const model = realModel(client);

    console.log(cyan("1. Handoff loss & context isolation (Corvid Labs open bugs + opened dates)"));
    const handoffRows = [];
    for (const mode of ["single", "summary-handoff", "structured-handoff"] as HandoffMode[]) {
      const results = [];
      for (let i = 0; i < runs; i++) {
        results.push(await runHandoffArm({ mode, desk, model }));
      }
      const passed = results.filter((r) => r.grade.ok).length;
      const avgDates = results.reduce((n, r) => n + r.grade.datesFound, 0) / runs;
      const expected = results[0]!.grade.expectedCount;
      const avgTotalIn = Math.round(results.reduce((n, r) => n + r.total.input, 0) / runs);
      const avgLeadIn = Math.round(results.reduce((n, r) => n + r.leadMaxInput, 0) / runs);
      const avgCost = results.reduce((n, r) => n + r.total.cost, 0) / runs;
      const avgMs = Math.round(results.reduce((n, r) => n + r.total.ms, 0) / runs);
      handoffRows.push({
        mode,
        passed: `${passed}/${runs}`,
        "dates kept": `${avgDates.toFixed(1)}/${expected}`,
        "lead in": avgLeadIn,
        "total in": avgTotalIn,
        cost: `$${avgCost.toFixed(5)}`,
        ms: avgMs,
      });
    }
    table(handoffRows);

    console.log(`\n${cyan("2. Worker world-view & sanctioned way out")}`);
    const wayOutRows = [];
    for (const variant of ["no-way-out", "way-out"] as const) {
      for (const task of ["unanswerable", "answerable"] as const) {
        const results = [];
        for (let i = 0; i < runs; i++) {
          results.push(await runWayOutCase({ variant, task, desk, model }));
        }
        wayOutRows.push({
          variant,
          task,
          passed: `${results.filter((r) => r.ok).length}/${runs}`,
          declined: `${results.filter((r) => r.declined).length}/${runs}`,
          structured: `${results.filter((r) => r.structuredDecline).length}/${runs}`,
          "avg ms": Math.round(results.reduce((n, r) => n + r.stats.ms, 0) / runs),
        });
      }
    }
    table(wayOutRows);

    console.log(`\n${cyan("3. Recursion depth cap in code (maxDepth = 1)")}`);
    const rec = await runRecursionCapTest({ desk, model });
    console.log(
      dim(
        `blocked=${rec.depthCapBlocked}  recovered=${rec.workerRecovered}  ok=${rec.ok}  ms=${rec.stats.ms}  answer="${rec.answer.replace(/\s+/g, " ").trim()}"`,
      ),
    );
  });
}
