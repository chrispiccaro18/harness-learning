// Readers vs. writers on a shared desk triage & response plan.
//
// Tests Anthropic's multi-agent pattern (parallel read-only subagents + single
// lead writer) against Cognition's warning (parallel writers make conflicting
// decisions) and a single-agent baseline.
//
// Task on createDesk(40, 4) (18 open bugs across 4 areas, 6 customers — 5 of
// whom have open bugs spanning multiple areas):
//   1. Send AT MOST ONE consolidated status email per affected customer listing
//      every open bug for that customer.
//   2. Escalate AT MOST 2 open bugs total across the entire desk to P0.
//   3. Cover all 6 affected customers and all 18 open bugs.
//
// Contradictions are counted deterministically in code (`checkPlan`):
//   - duplicateEmails: same customer emailed more than once
//   - p0Overflow:      total P0 escalations exceeding the global cap of 2
//   - duplicateP0:     same ticket escalated more than once
//
// The write tools and `checkPlan` are in plan-check.ts, and the three ways to
// run the task in composition-modes.ts. This script runs them and prints the
// results.
//
//   ./run lessons/09-composition/b-readers-writers.ts
//   ./run lessons/09-composition/b-readers-writers.ts --runs 2
import { parseArgs } from "node:util";
import { createDesk } from "../../envs/desk/desk.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { realModel } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { type CompositionMode, type ModeRunResult, runCompositionMode } from "./composition-modes.ts";
import { MAX_P0_ESCALATIONS } from "./plan-check.ts";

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

    console.log(cyan(`Readers vs. writers (18 open bugs, 4 areas, 6 customers, ${runs} runs/arm)`));
    const rows = [];
    for (const mode of ["single", "readers-writer", "parallel-writers"] as CompositionMode[]) {
      const results: ModeRunResult[] = [];
      for (let i = 0; i < runs; i++) {
        const r = await runCompositionMode({ mode, desk, model });
        results.push(r);
        console.log(
          dim(
            `  ${mode} #${i + 1}: ok=${r.check.ok} contradictions=${r.check.contradictions} ` +
              `(dupEmail=${r.check.duplicateEmails}, p0=${r.check.p0Count}/${MAX_P0_ESCALATIONS}, ` +
              `missingCust=${r.check.missingCustomers.length}, missingTix=${r.check.missingTickets.length}) ` +
              `in=${r.total.input} maxAgentIn=${r.maxAgentInput} $${r.total.cost.toFixed(5)} ${r.wallMs}ms`,
          ),
        );
      }
      const avg = (f: (r: ModeRunResult) => number) => results.reduce((n, r) => n + f(r), 0) / runs;
      rows.push({
        mode,
        passed: `${results.filter((r) => r.check.ok).length}/${runs}`,
        "avg contradictions": avg((r) => r.check.contradictions).toFixed(1),
        "dup emails": avg((r) => r.check.duplicateEmails).toFixed(1),
        "avg P0s": avg((r) => r.check.p0Count).toFixed(1),
        "total in": Math.round(avg((r) => r.total.input)),
        "max agent in": Math.round(avg((r) => r.maxAgentInput)),
        "avg cost": `$${avg((r) => r.total.cost).toFixed(5)}`,
        "wall ms": Math.round(avg((r) => r.wallMs)),
      });
    }
    table(rows);
  });
}
