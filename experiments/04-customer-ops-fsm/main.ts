// Interleaved comparison runner: `deterministic-fsm` vs. `react-orchestrator`
// on `evals/customer-ops.jsonl` (`dev` split).
//
// Usage:
//   ./run experiments/04-customer-ops-fsm/main.ts --dry-run
//   ./run experiments/04-customer-ops-fsm/main.ts --runs 3 --arm all
//   ./run experiments/04-customer-ops-fsm/main.ts --runs 1 --arm fsm --thread TH-04
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  createCustomerOpsWorld,
  gradeOpsScenario,
  type OpsEvalCase,
} from "../../envs/customer-ops/world.ts";
import { client, main, MODEL } from "../../kit/anthropic/client.ts";
import { realModel } from "../../kit/anthropic/fakes.ts";
import { readJsonl } from "../../kit/jsonl.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { autoApproveHuman, createReviewStore } from "../../field/customer-ops/human.ts";
import { runCustomerOpsThread } from "../../field/customer-ops/orchestrator.ts";
import { runCustomerOpsFsm } from "./fsm.ts";

const EVAL_FILE = fileURLToPath(new URL("../../evals/customer-ops.jsonl", import.meta.url));

type ArmName = "fsm" | "react";

type TrialRow = {
  arm: ArmName;
  caseId: string;
  threadId: string;
  pass: boolean;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  ms: number;
  reasons: string[];
};

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        arm: { type: "string", default: "all" }, // "all" | "fsm" | "react"
        runs: { type: "string", default: "1" },
        thread: { type: "string" },
        model: { type: "string", default: MODEL },
        "dry-run": { type: "boolean", default: false },
      },
    });

    const runs = Math.max(1, Number.parseInt(values.runs ?? "1", 10) || 1);
    const arms: ArmName[] =
      values.arm === "fsm" ? ["fsm"] : values.arm === "react" ? ["react"] : ["fsm", "react"];
    const modelId = values.model ?? MODEL;

    const allCases = readJsonl<OpsEvalCase>(EVAL_FILE).filter((c) => c.split === "dev");
    const cases = values.thread ? allCases.filter((c) => c.threadId === values.thread) : allCases;
    if (cases.length === 0) throw new Error(`No dev eval cases matched thread="${values.thread}"`);

    const world = createCustomerOpsWorld();

    if (values["dry-run"]) {
      console.log(
        cyan(
          `Dry-run: ${cases.length} dev cases × ${runs} runs × [${arms.join(", ")}] on ${modelId} (no API calls made)`,
        ),
      );
      for (const c of cases) {
        console.log(dim(`  ${c.threadId}  ${c.id}  tags=[${c.tags.join(",")}]`));
      }
      return;
    }

    const model = realModel(client);
    const rows: TrialRow[] = [];

    console.log(
      cyan(`=== 04 · customer-ops FSM vs ReAct (${modelId}, ${cases.length} cases × ${runs} runs) ===`),
    );

    for (let r = 0; r < runs; r++) {
      for (const evalCase of cases) {
        // Interleave arms per case to reduce temporal/cache drift
        for (const arm of arms) {
          if (arm === "fsm") {
            const res = await runCustomerOpsFsm({
              world,
              threadId: evalCase.threadId,
              model,
              modelId,
            });
            const grade = gradeOpsScenario(evalCase, world, res.state, res.escalations);
            rows.push({
              arm,
              caseId: evalCase.id,
              threadId: evalCase.threadId,
              pass: grade.pass,
              calls: res.llmCalls,
              inputTokens: res.usage.input,
              outputTokens: res.usage.output,
              costUsd: res.usage.cost,
              ms: res.ms,
              reasons: grade.reasons,
            });
            const mark = grade.pass ? "PASS" : "FAIL";
            console.log(
              `  r${r + 1} ${evalCase.threadId} [fsm]   ${mark} calls=${res.llmCalls} cost=$${res.usage.cost.toFixed(4)} ${res.ms}ms${grade.pass ? "" : ` (${grade.reasons[0]})`}`,
            );
          } else {
            const started = Date.now();
            const reviewStore = createReviewStore();
            const res = await runCustomerOpsThread({
              world,
              threadId: evalCase.threadId,
              model,
              knowledgeMode: "auto",
              reviewStore,
              human: autoApproveHuman,
              patches: [],
            });
            const grade = gradeOpsScenario(
              evalCase,
              world,
              res.state,
              reviewStore.items.map((e) => ({ kind: e.kind, threadId: e.threadId })),
            );
            rows.push({
              arm,
              caseId: evalCase.id,
              threadId: evalCase.threadId,
              pass: grade.pass,
              calls: res.totalStats.calls,
              inputTokens: res.totalStats.input,
              outputTokens: res.totalStats.output,
              costUsd: res.totalStats.cost,
              ms: Date.now() - started,
              reasons: grade.reasons,
            });
            const mark = grade.pass ? "PASS" : "FAIL";
            console.log(
              `  r${r + 1} ${evalCase.threadId} [react] ${mark} calls=${res.totalStats.calls} cost=$${res.totalStats.cost.toFixed(4)} ${Date.now() - started}ms${grade.pass ? "" : ` (${grade.reasons[0]})`}`,
            );
          }
        }
      }
    }

    const summary = arms.map((arm) => {
      const subset = rows.filter((x) => x.arm === arm);
      const passed = subset.filter((x) => x.pass).length;
      const avgCalls = subset.reduce((s, x) => s + x.calls, 0) / subset.length;
      const totalCost = subset.reduce((s, x) => s + x.costUsd, 0);
      const avgMs = Math.round(subset.reduce((s, x) => s + x.ms, 0) / subset.length);
      return {
        arm,
        pass: `${passed}/${subset.length}`,
        "avg calls": avgCalls.toFixed(1),
        "avg cost": `$${(totalCost / subset.length).toFixed(4)}`,
        "total cost": `$${totalCost.toFixed(4)}`,
        "avg ms": `${avgMs}ms`,
      };
    });

    console.log("");
    console.log(table(summary));
  });
}
