// An example entry point: the notes domain, wired up with claudeAgent.
//
//   ./run templates/tool-loop/examples/ask.ts "What's the refund policy?"
//
// It prints each tool call, the answer, what it cost, and the trace file.
// Your own entry point would look like this, with your domain instead of
// notes.ts.
import { describeCall, textOf } from "../../../kit/anthropic/blocks.ts";
import { main } from "../../../kit/anthropic/client.ts";
import { cost } from "../../../kit/anthropic/usage.ts";
import { cyan, dim } from "../../../kit/term.ts";
import { claudeAgent } from "../anthropic.ts";
import { execute, SYSTEM, TOOLS } from "./notes.ts";

main(async () => {
  const prompt = process.argv.slice(2).join(" ") || "What's the refund policy, and how do I reach support?";
  let spent = 0;
  let answer = "";
  const { ask, trace } = claudeAgent({
    label: "tool-loop-notes",
    env: { kind: "notes", notes: 3 },
    system: SYSTEM,
    tools: TOOLS,
    execute,
    maxTurns: 10,
    onTurn: ({ turn, response, results }) => {
      spent += cost(response.usage, response.model) ?? 0;
      for (const call of response.content.filter((b) => b.type === "tool_use")) console.log(dim(`${turn} ${describeCall(call)}`));
      if (!results.length) answer = textOf(response);
    },
  });
  const outcome = await ask(prompt);
  console.log(cyan(answer || `(no answer: stopped with ${outcome.reason})`));
  console.log(dim(`${outcome.turns} turns, stopped with ${outcome.reason}, $${spent.toFixed(5)}, ${trace}`));
});
