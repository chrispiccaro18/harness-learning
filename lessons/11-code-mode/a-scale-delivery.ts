// 11a: Tool delivery at scale (>100 tools & multi-step cross-table joins).
//
// Revisits 07h (where 40 tools broke nothing on single-step lookups) on a
// 120-tool catalog across 12 namespaces and tasks that require multi-page
// ticket scanning + 4-table joins:
//
//   1. upfront-120         All 120 JSON tool schemas sent on every turn (cached)
//   2. dynamic-bind-120    `langgraph-bigtool` style: mutates top-level `tools`
//                          as `search_tools` discovers tools (busting the cache!)
//   3. inline-disclose-120 `deepagents` style: fixed `[search_tools, call_tool]`
//                          list; schemas disclosed inside `tool_result` (cache warm)
//   4. bash-files          `04c` / `kit/shell.ts`: one `bash` tool over Markdown
//                          tickets + TSV tables
//   5. code-mode           `opencode` / `open-swe` / `deepagentsjs` style:
//                          `[search_tools, execute_code]` with compact TS
//                          signatures and isolated Worker+VM JS execution
//
// The catalog is in catalog.ts (decoys in decoy-tools.ts), the world and its two
// graded tasks in ops-world.ts, the bash-files arm's files in ops-files.ts, the
// schemas/regrader in scale-schemas.ts, and the arm loop in scale-runner.ts.
//
//   ./run lessons/11-code-mode/a-scale-delivery.ts --runs 2
//   ./run lessons/11-code-mode/a-scale-delivery.ts --arms upfront-120,code-mode --runs 1
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { main } from "../../kit/anthropic/client.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { createCatalog, NAMESPACES } from "./catalog.ts";
import { createOpsWorld, SCALE_TASKS } from "./ops-world.ts";
import { runScaleArm } from "./scale-runner.ts";
import {
  CALL_TOOL_SCHEMA,
  DELIVERY_ARMS,
  type DeliveryArm,
  EXECUTE_CODE_SCHEMA,
  regradeScaleTraces,
  type ScaleRunStats,
  SEARCH_TOOLS_SCHEMA,
  stripBoundThinkingOnMutation,
} from "./scale-schemas.ts";

export {
  CALL_TOOL_SCHEMA,
  DELIVERY_ARMS,
  type DeliveryArm,
  EXECUTE_CODE_SCHEMA,
  regradeScaleTraces,
  runScaleArm,
  type ScaleRunStats,
  SEARCH_TOOLS_SCHEMA,
  stripBoundThinkingOnMutation,
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        arms: { type: "string", default: DELIVERY_ARMS.join(",") },
        tasks: { type: "string", default: SCALE_TASKS.map((t) => t.id).join(",") },
        runs: { type: "string", default: "2" },
        regrade: { type: "boolean", default: false },
        verbose: { type: "boolean", default: false },
      },
    });

    const arms = values.arms.split(",") as DeliveryArm[];
    for (const a of arms) {
      if (!DELIVERY_ARMS.includes(a)) throw new Error(`Unknown arm "${a}". Choose from: ${DELIVERY_ARMS.join(", ")}`);
    }
    const selectedTasks = SCALE_TASKS.filter((t) => values.tasks.split(",").includes(t.id));
    if (!selectedTasks.length) throw new Error(`No matching tasks for "${values.tasks}".`);
    const runs = Number(values.runs);

    const world = createOpsWorld(60, 4);
    const catalog = createCatalog();
    console.log(cyan(`11a · Tool delivery at scale (${catalog.length} tools across ${NAMESPACES.length} namespaces, ${world.desk.tickets.length} tickets)`));
    for (const t of selectedTasks) {
      console.log(dim(`  ground truth [${t.id}]: ${t.expectedSummary(world)}`));
    }

    const allStats: ScaleRunStats[] = [];
    if (values.regrade) {
      allStats.push(
        ...regradeScaleTraces(world).filter((s) => arms.includes(s.arm) && selectedTasks.some((t) => t.id === s.taskId)),
      );
      console.log(dim(`  regraded ${allStats.length} recorded trace files from traces/raw/*-11a-*.jsonl`));
    } else {
      // Interleave runs and tasks so API load affects every arm symmetrically, using
      // a distinct nonce per (arm, run) so each multi-turn run starts cache-cold on turn 1.
      for (let r = 1; r <= runs; r++) {
        const runNonce = randomUUID().slice(0, 8);
        for (const task of selectedTasks) {
          for (const arm of arms) {
            console.log(dim(`── run ${r}/${runs} · ${task.id} · ${arm}`));
            const stat = await runScaleArm({
              arm,
              task,
              run: r,
              world,
              catalog,
              sessionNonce: `${runNonce}-${task.id}-r${r}`,
              quiet: !values.verbose,
            });
            allStats.push(stat);
            console.log(
              dim(
                `   ${stat.ok ? "PASS" : "FAIL"} | turns=${stat.turns} calls=${stat.toolCalls} 1st=${stat.firstPromptTokens} ` +
                  `in=${stat.totalPromptTokens} cacheRead=${stat.totalPromptTokens ? Math.round((100 * stat.cacheReadTokens) / stat.totalPromptTokens) : 0}% ` +
                  `out=${stat.outputTokens} $${stat.costUsd.toFixed(4)} ${stat.wallMs}ms (${stat.gradeDetail})`,
              ),
            );
          }
        }
      }
    }

    console.log(cyan("\nSummary across tasks and runs"));
    table(
      arms.map((arm) => {
        const rs = allStats.filter((s) => s.arm === arm);
        const n = Math.max(1, rs.length);
        const sumIn = rs.reduce((acc, s) => acc + s.totalPromptTokens, 0);
        const sumCache = rs.reduce((acc, s) => acc + s.cacheReadTokens, 0);
        return {
          arm,
          passed: `${rs.filter((s) => s.ok).length}/${rs.length}`,
          "avg turns": (rs.reduce((a, s) => a + s.turns, 0) / n).toFixed(1),
          "avg calls": (rs.reduce((a, s) => a + s.toolCalls, 0) / n).toFixed(1),
          "1st-req tok": Math.round(rs.reduce((a, s) => a + s.firstPromptTokens, 0) / n),
          "total in tok": Math.round(sumIn / n),
          "cache read %": sumIn ? `${((100 * sumCache) / sumIn).toFixed(1)}%` : "0.0%",
          "out tok": Math.round(rs.reduce((a, s) => a + s.outputTokens, 0) / n),
          "prefix muts": (rs.reduce((a, s) => a + s.prefixMutations, 0) / n).toFixed(1),
          "slow_eval_s": (rs.reduce((a, s) => a + s.slowEvalSeconds, 0) / n).toFixed(2),
          "avg cost": `$${(rs.reduce((a, s) => a + s.costUsd, 0) / n).toFixed(4)}`,
          "avg ms": Math.round(rs.reduce((a, s) => a + s.wallMs, 0) / n),
        };
      }),
    );

    console.log(cyan("\nPer-task breakdown"));
    table(
      selectedTasks.flatMap((task) =>
        arms.map((arm) => {
          const rs = allStats.filter((s) => s.arm === arm && s.taskId === task.id);
          const n = Math.max(1, rs.length);
          const sumIn = rs.reduce((acc, s) => acc + s.totalPromptTokens, 0);
          const sumCache = rs.reduce((acc, s) => acc + s.cacheReadTokens, 0);
          return {
            task: task.id,
            arm,
            passed: `${rs.filter((s) => s.ok).length}/${rs.length}`,
            turns: (rs.reduce((a, s) => a + s.turns, 0) / n).toFixed(1),
            "1st tok": Math.round(rs.reduce((a, s) => a + s.firstPromptTokens, 0) / n),
            "in tok": Math.round(sumIn / n),
            "cache %": sumIn ? `${((100 * sumCache) / sumIn).toFixed(1)}%` : "0.0%",
            "out tok": Math.round(rs.reduce((a, s) => a + s.outputTokens, 0) / n),
            cost: `$${(rs.reduce((a, s) => a + s.costUsd, 0) / n).toFixed(4)}`,
            ms: Math.round(rs.reduce((a, s) => a + s.wallMs, 0) / n),
          };
        }),
      ),
    );
  });
}
