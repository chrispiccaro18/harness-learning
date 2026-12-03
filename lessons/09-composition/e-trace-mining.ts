// Trace-mining orchestrator & prototype -> production handoff.
//
// Demonstrates two core threads from docs/ecosystem.md:
//   1. Deterministic work becomes code (Thread 2): an orchestrator mines worker
//      traces for repeated tool errors and repeated workaround sequences, then
//      proposes a tool or check. Proposals are NEVER hot-installed mid-session
//      (mutating `tools` mid-session invalidates history & prompt caches, 01d);
//      instead they are evaluated between sessions against an eval suite and
//      gated for human approval.
//   2. Prototype -> production handoff (Thread 3): a loose prototyping worker
//      explores the desk and emits a machine-checkable `HandoffBundle` (rules +
//      deterministic checks + eval cases), not prose or prototype code. A gated
//      production worker then runs inside those hard checks.
//
// The miner is in trace-miner.ts; the tool-stability check, the bundle and
// the eval gate are in eval-gate.ts. This script runs them and prints the
// results.
//
//   ./run lessons/09-composition/e-trace-mining.ts
//   ./run lessons/09-composition/e-trace-mining.ts --runs 2
import { parseArgs } from "node:util";
import { createDesk } from "../../envs/desk/desk.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { realModel } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { buildHandoffBundle, runBetweenSessionsEval } from "./eval-gate.ts";
import { mineTraceFiles } from "./trace-miner.ts";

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
    const initialBundle = buildHandoffBundle([]);

    console.log(cyan(`1. Baseline worker runs (${runs} sweeps × ${initialBundle.evalCases.length} cases)`));
    const baseTraces: string[] = [];
    let basePass = 0;
    let baseTotal = 0;
    let baseErrors = 0;
    let baseCalls = 0;
    let baseStable = true;
    for (let i = 0; i < runs; i++) {
      const r = await runBetweenSessionsEval({ arm: "baseline", bundle: initialBundle, desk, model });
      basePass += r.passed;
      baseTotal += r.total;
      baseErrors += r.errors;
      baseCalls += r.calls;
      baseStable = baseStable && r.toolsStable;
      baseTraces.push(...r.traces);
    }

    console.log(cyan("\n2. Trace miner inspecting baseline worker traces"));
    const proposals = mineTraceFiles(baseTraces);
    if (proposals.length === 0) {
      console.log(dim("  No repeated friction patterns found in baseline traces."));
    } else {
      for (const p of proposals) {
        console.log(dim(`  [${p.kind}] ${p.title} — ${p.occurrences}x across ${p.traceIds.length} trace(s)`));
      }
    }

    const handoff = buildHandoffBundle(proposals);
    console.log(cyan(`\n3. Between-sessions eval gate: candidate tools (${runs} sweeps × ${handoff.evalCases.length} cases)`));
    let candPass = 0;
    let candTotal = 0;
    let candErrors = 0;
    let candCalls = 0;
    let candStable = true;
    for (let i = 0; i < runs; i++) {
      const r = await runBetweenSessionsEval({ arm: "candidate", bundle: handoff, desk, model });
      candPass += r.passed;
      candTotal += r.total;
      candErrors += r.errors;
      candCalls += r.calls;
      candStable = candStable && r.toolsStable;
    }

    const improved = candPass >= basePass && (candPass > basePass || candErrors < baseErrors || candCalls < baseCalls);
    for (const p of proposals) {
      p.status = improved ? "verified_pending_approval" : "rejected";
    }

    table([
      {
        arm: "baseline (pre-mine)",
        passed: `${basePass}/${baseTotal}`,
        "tool errors": baseErrors,
        "tool calls": baseCalls,
        "tools stable": baseStable ? "yes" : "NO",
      },
      {
        arm: "candidate (post-mine)",
        passed: `${candPass}/${candTotal}`,
        "tool errors": candErrors,
        "tool calls": candCalls,
        "tools stable": candStable ? "yes" : "NO",
      },
    ]);

    console.log(
      dim(
        `Handoff bundle ${handoff.version}: ${handoff.rules.length} rules, ${handoff.evalCases.length} eval cases, ` +
          `${proposals.length} proposal(s) -> ${improved ? "VERIFIED (awaiting human approval)" : "NOT IMPROVED (rejected)"}.`,
      ),
    );
  });
}
