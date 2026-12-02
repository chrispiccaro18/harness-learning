// Errors are prompts. The model reads them and decides what to do next.
//
// A customer asks about "tickets 12 and 31", but IDs look like T-0012. The
// model has get_ticket and search_tickets. Each --errors variant answers a
// bad ID differently:
//
//   ./run experiments/02-limit-repeated-actions-by/b-errors.ts --errors leaky       the JavaScript error leaks out
//   ./run experiments/02-limit-repeated-actions-by/b-errors.ts --errors terse       "not found"
//   ./run experiments/02-limit-repeated-actions-by/b-errors.ts --errors helpful     what's wrong, and what to try
//   ./run experiments/02-limit-repeated-actions-by/b-errors.ts --errors forgiving   accept "12", and say how it was read
//   ./run experiments/02-limit-repeated-actions-by/b-errors.ts --errors all --runs 3 --quiet
//   ./run experiments/02-limit-repeated-actions-by/b-errors.ts --documented               the description shows an ID
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { createDesk, type Desk, formatId, getTicket, parseId, ticketFile } from "../../envs/desk/desk.ts";
import { GET_TICKET, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { main } from "../../kit/anthropic/client.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { measure, row } from "../../kit/anthropic/measure.ts";
import { dim, table } from "../../kit/term.ts";

// The desk's get_ticket (envs/desk/tools.ts) says "such as T-0042". This one doesn't, so the model
// has to learn the ID format from somewhere: the errors, or a search result.
const UNDOCUMENTED: Anthropic.Tool = {
  name: "get_ticket",
  description: "Read one ticket in full by its ID.",
  input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
  strict: true,
};

const PROMPT = `A customer emailed: "Any news on tickets 12 and 31?" Who filed each ticket, and is it still open?`;

// Only get_ticket changes. search_tickets is the same in every variant.
const VARIANTS: Record<string, (desk: Desk) => (id: string) => string> = {
  // No check at all: the bug surfaces as whatever JavaScript says.
  leaky: (desk) => (id) => ticketFile(desk.byId.get(id)!),

  terse: (desk) => (id) => {
    const t = desk.byId.get(id);
    if (!t) throw new Error("not found");
    return ticketFile(t);
  },

  // What the desk's get_ticket does: name the problem, show the format, suggest a fix.
  helpful: (desk) => (id) => getTicket(desk, id),

  // Don't make the model fix what the tool can fix itself. Say what you did,
  // so a wrong guess is visible.
  forgiving: (desk) => (id) => {
    const n = parseId(id);
    const normal = n === undefined ? id : formatId(n);
    const note = normal === id ? "" : `(read "${id}" as ${normal})\n`;
    return note + getTicket(desk, normal);
  },
};

function executor(desk: Desk, variant: string): Execute {
  const get = VARIANTS[variant]!(desk);
  const rest = narrowExecute(desk);
  return (call) => (call.name === "get_ticket" ? get((call.input as { id: string }).id) : rest(call));
}

main(async () => {
  const { values } = parseArgs({
    options: {
      errors: { type: "string", default: "helpful" },
      runs: { type: "string", default: "1" },
      quiet: { type: "boolean", default: false },
      documented: { type: "boolean", default: false },
    },
  });
  const variants = values.errors === "all" ? Object.keys(VARIANTS) : [values.errors];
  for (const v of variants) if (!VARIANTS[v]) throw new Error(`--errors must be all or one of: ${Object.keys(VARIANTS).join(", ")}`);

  const desk = createDesk();
  const expected = [12, 31].map((n) => desk.byId.get(formatId(n))!);
  const rows = [];
  for (const variant of variants) {
    for (let run = 1; run <= Number(values.runs); run++) {
      console.log(dim(`\n── errors: ${variant}, run ${run}`));
      const stats = await measure({
        label: `errors-${variant}`,
        env: { kind: "desk", size: desk.tickets.length, errors: variant, documented: values.documented },
        prompt: PROMPT,
        tools: [values.documented ? GET_TICKET : UNDOCUMENTED, SEARCH_TICKETS],
        execute: executor(desk, variant),
        quiet: values.quiet,
      });
      const ok = expected.every((t) => stats.answer.includes(t.customer));
      rows.push({ variant, run, ...row(stats, ok) });
    }
  }
  console.log(dim(`\nexpected: ${expected.map((t) => `${t.id} ${t.customer} (${t.status})`).join(", ")}\n`));
  table(rows);
});
