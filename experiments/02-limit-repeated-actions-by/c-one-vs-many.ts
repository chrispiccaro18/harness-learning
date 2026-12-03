// One general tool, several narrow ones, or one built for the job?
//
// The same two questions, three tool designs over the same desk:
//
//   bash    Anthropic's bash tool, run by the fake shell in kit/shell.ts
//   narrow  list_tickets, get_ticket, search_tickets (envs/desk/tools.ts)
//   task    count_tickets, built for counting, plus get_ticket
//
//   ./run experiments/02-limit-repeated-actions-by/c-one-vs-many.ts --design bash --question bugs
//   ./run experiments/02-limit-repeated-actions-by/c-one-vs-many.ts --design all --question timeouts --quiet
//   ./run experiments/02-limit-repeated-actions-by/c-one-vs-many.ts --design all --question all --runs 3 --quiet
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { createDesk, type Desk, deskFiles, QUESTIONS } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, NARROW_TOOLS, narrowExecute } from "../../envs/desk/tools.ts";
import { main } from "../../kit/anthropic/client.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { measure, row } from "../../kit/anthropic/measure.ts";
import { createShell } from "../../kit/shell.ts";
import { dim, table } from "../../kit/term.ts";

type Design = { tools: Anthropic.ToolUnion[]; execute: (desk: Desk) => Execute; system: string };

const DESIGNS: Record<string, Design> = {
  bash: {
    // Anthropic-defined: no description or schema. The model already knows
    // this tool, so it has to be told where things are instead.
    tools: [{ type: "bash_20250124", name: "bash" }],
    system: "The tickets are Markdown files in ./tickets/, one file per ticket.",
    execute: (desk) => {
      const shell = createShell(deskFiles(desk), "/desk"); // one session per run, so cd persists
      return (call) => {
        const input = call.input as { command?: string; restart?: boolean };
        if (input.restart) {
          shell.restart();
          return "Shell restarted.";
        }
        return shell.run(input.command ?? "");
      };
    },
  },
  narrow: { tools: NARROW_TOOLS, system: "", execute: narrowExecute },
  // No search tool on purpose: it's built for counting, and nothing else.
  task: { tools: [COUNT_TICKETS, GET_TICKET], system: "", execute: narrowExecute },
};

main(async () => {
  const { values } = parseArgs({
    options: {
      design: { type: "string", default: "all" },
      question: { type: "string", default: "bugs" },
      runs: { type: "string", default: "1" },
      tickets: { type: "string", default: "40" },
      quiet: { type: "boolean", default: false },
    },
  });
  const designs = values.design === "all" ? Object.keys(DESIGNS) : [values.design];
  const questions = values.question === "all" ? Object.keys(QUESTIONS) : [values.question];
  for (const d of designs) if (!DESIGNS[d]) throw new Error(`--design must be all or one of: ${Object.keys(DESIGNS).join(", ")}`);
  for (const q of questions) if (!QUESTIONS[q]) throw new Error(`--question must be all or one of: ${Object.keys(QUESTIONS).join(", ")}`);

  const desk = createDesk(Number(values.tickets));
  const rows = [];
  for (const q of questions) {
    const question = QUESTIONS[q]!;
    for (const name of designs) {
      const design = DESIGNS[name]!;
      for (let run = 1; run <= Number(values.runs); run++) {
        console.log(dim(`\n── ${name}, ${q}, run ${run}`));
        const stats = await measure({
          label: `design-${name}-${q}`,
          env: { kind: "desk", size: desk.tickets.length, design: name, question: q },
          prompt: question.prompt,
          system: `You answer questions about a support desk with ${desk.tickets.length} tickets, using your tools. ${design.system}`.trim(),
          tools: design.tools,
          execute: design.execute(desk),
          quiet: values.quiet,
        });
        const check = question.check(stats.answer, desk);
        rows.push({ question: q, design: name, run, ...row(stats, check.ok), expected: check.expected });
      }
    }
  }
  console.log();
  table(rows);
});
