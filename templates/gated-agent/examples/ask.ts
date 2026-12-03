// Example entry point for `templates/gated-agent/`:
//   ./run templates/gated-agent/examples/ask.ts "Refund the overcharge on ORD-102 and email the customer."
import { describeCall, textOf } from "../../../kit/anthropic/blocks.ts";
import { main } from "../../../kit/anthropic/client.ts";
import { cost } from "../../../kit/anthropic/usage.ts";
import { cyan, dim } from "../../../kit/term.ts";
import { claudeGatedAgent } from "../anthropic.ts";
import { createExecutor, createRefundDesk, EFFECT_BUDGETS, RULES, SYSTEM, TOOLS } from "./refunds.ts";

main(async () => {
  const prompt = process.argv.slice(2).join(" ") || "Check ORD-102, refund any overcharge, and let the customer know.";
  const desk = createRefundDesk();
  let spent = 0;
  let answer = "";

  const { ask, trace } = claudeGatedAgent({
    label: "gated-agent-refunds",
    env: { kind: "refunds-example", cap: desk.autonomousCapUsd },
    system: SYSTEM,
    rules: RULES,
    context: desk,
    effectBudgets: EFFECT_BUDGETS,
    tools: TOOLS,
    execute: createExecutor(desk),
    maxTurns: 8,
    onTurn: ({ turn, response, results, decisions }) => {
      spent += cost(response.usage, response.model) ?? 0;
      const calls = response.content.filter((b) => b.type === "tool_use");
      calls.forEach((c, i) => {
        const d = decisions[i];
        const status = d?.allow ? "allow" : d?.skipped ? "skip" : "DENY";
        console.log(dim(`${turn} [${status}] ${describeCall(c)}`));
      });
      if (!results.length) answer = textOf(response);
    },
  });

  const outcome = await ask(prompt);
  console.log(cyan(answer || `(no answer: stopped with ${outcome.reason})`));
  console.log(
    dim(
      `${outcome.turns} turns, denials=${outcome.denials}, checks=${outcome.checks}, stopped=${outcome.reason}, $${spent.toFixed(5)}, ${trace}`,
    ),
  );
});
