// A tool result is everything the model sees. Its shape decides what the
// model can do with it, and what every later turn costs.
//
// One tool, list_tickets, with no filters, so the model has to count open bugs
// itself. Each --format returns the same tickets differently:
//
//   json    every ticket as a JSON object, message text included
//   lines   one line per ticket
//   paged   one line per ticket, 50 to a page, with a footer saying how to get more
//
//   ./run experiments/02-limit-repeated-actions-by/d-results.ts --format json
//   ./run experiments/02-limit-repeated-actions-by/d-results.ts --format all --quiet
//   ./run experiments/02-limit-repeated-actions-by/d-results.ts --format all --tickets 400 --quiet
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { createDesk, type Desk, QUESTIONS, ticketLine } from "../../envs/desk/desk.ts";
import { main } from "../../kit/anthropic/client.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { measure, row } from "../../kit/anthropic/measure.ts";
import { dim, table } from "../../kit/term.ts";

const PAGE = 50;

const LIST: Anthropic.Tool = {
  name: "list_tickets",
  description: "List every ticket on the support desk.",
  input_schema: {
    type: "object",
    properties: { page: { type: "integer", description: "Page number, starting at 1. Only some formats page." } },
    additionalProperties: false,
  },
  strict: true,
};

const FORMATS: Record<string, (desk: Desk) => Execute> = {
  json: (desk) => () => JSON.stringify(desk.tickets, null, 2),

  lines: (desk) => () => desk.tickets.map(ticketLine).join("\n"),

  paged: (desk) => (call) => {
    const pages = Math.ceil(desk.tickets.length / PAGE);
    const page = Math.min(Math.max(1, (call.input as { page?: number }).page ?? 1), pages);
    const slice = desk.tickets.slice((page - 1) * PAGE, page * PAGE);
    const footer =
      page < pages
        ? `page ${page} of ${pages} (${desk.tickets.length} tickets). Next: list_tickets with page ${page + 1}.`
        : `page ${page} of ${pages} (${desk.tickets.length} tickets). That's all of them.`;
    return [...slice.map(ticketLine), footer].join("\n");
  },
};

main(async () => {
  const { values } = parseArgs({
    options: {
      format: { type: "string", default: "all" },
      tickets: { type: "string", default: "40" },
      runs: { type: "string", default: "1" },
      quiet: { type: "boolean", default: false },
    },
  });
  const formats = values.format === "all" ? Object.keys(FORMATS) : [values.format];
  for (const f of formats) if (!FORMATS[f]) throw new Error(`--format must be all or one of: ${Object.keys(FORMATS).join(", ")}`);

  const desk = createDesk(Number(values.tickets));
  const question = QUESTIONS.bugs!;
  const rows = [];
  for (const format of formats) {
    for (let run = 1; run <= Number(values.runs); run++) {
      console.log(dim(`\n── ${format}, ${desk.tickets.length} tickets, run ${run}`));
      const stats = await measure({
        label: `results-${format}`,
        env: { kind: "desk", size: desk.tickets.length, format },
        prompt: question.prompt,
        system: `You answer questions about a support desk with ${desk.tickets.length} tickets, using your tools.`,
        tools: [LIST],
        execute: FORMATS[format]!(desk),
        quiet: values.quiet,
      });
      const check = question.check(stats.answer, desk);
      const said = stats.answer.match(/ANSWER:\s*(.+)$/im)?.[1] ?? "(none)";
      rows.push({ format, tickets: desk.tickets.length, run, ...row(stats, check.ok), said, expected: check.expected });
    }
  }
  console.log();
  table(rows);
});
