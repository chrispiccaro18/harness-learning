// 11b: Isolated JS execution — host escapes, fuel/timeouts, warm snapshots,
// and live model recovery inside `execute_code`.
//
// Part 1 (deterministic probes, 0 API calls; in vm-probes.ts + vm-sandbox.ts):
//   - Naive `node:vm` exposing host functions vs. Hardened Worker + VM JSON-RPC
//     isolate (`env: {}`, VM-realm Proxy, `codeGeneration: { strings: false,
//     wasm: false }`, `worker.terminate()` wall timeout, fuel cap, byte cap).
//   - Startup vs. isolation benchmark (15 iterations each): `cold-worker`,
//     `warm-shared-context`, and `warm-fresh-frozen`.
//
// Part 2 (bounded live `claude-haiku-5-5` runs, in vm-live.ts, `--runs 2`):
//   - `strict-pagination-trap`, `json-as-text-trap`, and `slow-upstream-eval`.
//
//   ./run lessons/11-code-mode/b-vm-isolation.ts --runs 2
//   ./run lessons/11-code-mode/b-vm-isolation.ts --probes-only
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { MODEL, main } from "../../kit/anthropic/client.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { createOpsWorld } from "./ops-world.ts";
import {
  expectedTierOpenBugs,
  LIVE_CODE_SCENARIOS,
  type LiveCodeRunResult,
  type LiveCodeScenario,
  runLiveCodeScenario,
} from "./vm-live.ts";
import {
  type EscapeProbeRow,
  type LifecycleBenchRow,
  runLifecycleBenchmark,
  runSecurityProbes,
} from "./vm-probes.ts";

export {
  type EscapeProbeRow,
  expectedTierOpenBugs,
  type LifecycleBenchRow,
  LIVE_CODE_SCENARIOS,
  type LiveCodeRunResult,
  type LiveCodeScenario,
  runLifecycleBenchmark,
  runLiveCodeScenario,
  runSecurityProbes,
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        runs: { type: "string", default: "2" },
        scenarios: { type: "string", default: LIVE_CODE_SCENARIOS.join(",") },
        "probes-only": { type: "boolean", default: false },
      },
    });

    console.log(cyan("11b · Part 1A: Deterministic VM escape & containment probes"));
    const probes = await runSecurityProbes();
    table(
      probes.map((p) => ({
        probe: p.probe,
        "naive node:vm (host fns)": p.naiveVm,
        "hardened Worker + VM RPC": p.hardenedIsolate,
      })),
    );

    console.log(cyan("\n11b · Part 1B: Cold worker vs. warm shared context vs. warm fresh-frozen context (15 runs each)"));
    const bench = await runLifecycleBenchmark(15);
    table(
      bench.map((b) => ({
        lifecycle: b.lifecycle,
        runs: b.iterations,
        "avg ms": b.avgMs,
        "median ms": b.medianMs,
        "global bleed": b.globalBleed ? "YES (leaked!)" : "no",
        "prototype pollution": b.prototypePollution ? "YES (polluted!)" : "no (frozen)",
      })),
    );

    if (values["probes-only"]) return;

    const runs = Number(values.runs);
    const world = createOpsWorld(60, 4);
    const scenarios = values.scenarios.split(",") as LiveCodeScenario[];
    for (const s of scenarios) {
      if (!LIVE_CODE_SCENARIOS.includes(s)) {
        throw new Error(`Unknown scenario "${s}". Choose from: ${LIVE_CODE_SCENARIOS.join(", ")}`);
      }
    }
    console.log(cyan(`\n11b · Part 2: Live code-mode error recovery & slow_eval_seconds (${MODEL}, n=${runs}/scenario)`));

    const liveRows: LiveCodeRunResult[] = [];
    for (let r = 1; r <= runs; r++) {
      for (const scenario of scenarios) {
        console.log(dim(`── run ${r}/${runs} · ${scenario}`));
        const res = await runLiveCodeScenario({ scenario, run: r, world });
        liveRows.push(res);
        console.log(
          dim(
            `   ${res.ok ? "PASS" : "FAIL"} | turns=${res.turns} execs=${res.execCalls} errs=${res.sandboxErrors} ` +
              `parallel=${res.usedParallelBatch} slow_eval_s=${res.slowEvalSeconds} $${res.costUsd.toFixed(4)} ${res.wallMs}ms (${res.detail})`,
          ),
        );
      }
    }

    console.log(cyan("\nLive scenario summary"));
    table(
      scenarios.map((sc) => {
        const rs = liveRows.filter((x) => x.scenario === sc);
        const n = Math.max(1, rs.length);
        return {
          scenario: sc,
          passed: `${rs.filter((x) => x.ok).length}/${rs.length}`,
          "avg turns": (rs.reduce((a, x) => a + x.turns, 0) / n).toFixed(1),
          "avg exec_code": (rs.reduce((a, x) => a + x.execCalls, 0) / n).toFixed(1),
          "sandbox errs": rs.reduce((a, x) => a + x.sandboxErrors, 0),
          "Promise.all runs": `${rs.filter((x) => x.usedParallelBatch).length}/${rs.length}`,
          "avg slow_eval_s": (rs.reduce((a, x) => a + x.slowEvalSeconds, 0) / n).toFixed(2),
          "avg cost": `$${(rs.reduce((a, x) => a + x.costUsd, 0) / n).toFixed(4)}`,
          "avg ms": Math.round(rs.reduce((a, x) => a + x.wallMs, 0) / n),
        };
      }),
    );
  });
}
