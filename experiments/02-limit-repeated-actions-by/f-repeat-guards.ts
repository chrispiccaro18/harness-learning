// Compare OpenClaw's two repeat-guard arms across opposite failure modes:
//
//   args-repeat    consecutive `name + canonical args` streak (198cb20d: note@3, stop@20)
//   effect-budget  per-tool completed side-effect budget (PR #210125: sideEffect=1,
//                  admission-time batch reservation, release on failure)
//   intent-budget  (optional reference from lesson 06d) budget keyed on `tool + ticket_id`
//
//   ./run experiments/02-limit-repeated-actions-by/f-repeat-guards.ts --guard all --scenario all --runs 3 --quiet
//   ./run experiments/02-limit-repeated-actions-by/f-repeat-guards.ts --guard intent-budget --scenario all --runs 2 --quiet
import { parseArgs } from "node:util";
import { createDesk } from "../../envs/desk/desk.ts";
import { main } from "../../kit/anthropic/client.ts";
import { measure, row } from "../../kit/anthropic/measure.ts";
import { dim, table } from "../../kit/term.ts";
import type { GuardMode } from "./guards.ts";
import { SCENARIOS } from "./scenarios.ts";

const PRIMARY_GUARDS: GuardMode[] = ["args-repeat", "effect-budget"];
const ALL_GUARDS = new Set<GuardMode>(["args-repeat", "effect-budget", "intent-budget"]);

main(async () => {
  const { values } = parseArgs({
    options: {
      guard: { type: "string", default: "all" },
      scenario: { type: "string", default: "all" },
      runs: { type: "string", default: "3" },
      cap: { type: "string" },
      quiet: { type: "boolean", default: false },
    },
  });

  const guards: GuardMode[] =
    values.guard === "all" ? PRIMARY_GUARDS : [values.guard as GuardMode];
  for (const g of guards) {
    if (!ALL_GUARDS.has(g)) {
      throw new Error(`--guard must be all or one of: ${[...ALL_GUARDS].join(", ")}`);
    }
  }

  const scenarios = values.scenario === "all" ? Object.keys(SCENARIOS) : [values.scenario];
  for (const s of scenarios) {
    if (!SCENARIOS[s]) {
      throw new Error(`--scenario must be all or one of: ${Object.keys(SCENARIOS).join(", ")}`);
    }
  }

  const capOverride = values.cap === undefined ? undefined : Number(values.cap);
  const desk = createDesk();
  const rows = [];

  for (const scenarioName of scenarios) {
    const scenario = SCENARIOS[scenarioName]!;
    for (const guard of guards) {
      for (let run = 1; run <= Number(values.runs); run++) {
        console.log(dim(`\n── scenario: ${scenarioName}, guard: ${guard}, run ${run}`));
        const harness = scenario.createRun(desk, guard, capOverride);
        const stats = await measure({
          label: `repeat-guard-${scenarioName}-${guard}`,
          env: {
            kind: "desk-outbox",
            size: desk.tickets.length,
            scenario: scenarioName,
            guard,
            ...(capOverride === undefined ? {} : { cap: capOverride }),
          },
          prompt: scenario.prompt,
          system: `You help run a support desk with ${desk.tickets.length} tickets, using your tools.`,
          tools: scenario.tools,
          execute: harness.execute,
          quiet: values.quiet,
        });
        const graded = harness.grade(stats.answer);
        rows.push({
          scenario: scenarioName,
          guard,
          run,
          ...row(stats, graded.ok),
          sent: graded.sent,
          covered: graded.covered,
          dups: graded.dups,
          blocked: graded.blocked,
        });
      }
    }
  }

  console.log();
  table(rows);
});
