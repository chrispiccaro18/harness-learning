// Strict mode and optional properties: a trap found while writing this lesson.
//
// count_tickets has three filters. Asked "which customer has the most open
// bugs?", the model needs `status: "open"` and `kind: "bug"`. Each --schema
// variant declares the same filters differently:
//
//   optional    strict, filters optional, in the order status, kind, area
//   loose       the same, strict off
//   reordered   strict, filters optional, in the order kind, status, area
//   nullable    strict, every filter required but allowed to be null (envs/desk/tools.ts)
//
//   ./run experiments/02-limit-repeated-actions-by/e-strict-order.ts --schema all --runs 5
//
// Watch the first call of each run. With strict on, properties come out in
// schema order. When the model starts with the filter that comes later in the
// schema, the earlier one can't follow it, and what comes out instead is a
// later filter nobody asked for, usually set to its first enum value.
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { AREAS, createDesk, KINDS, QUESTIONS } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, narrowExecute } from "../../envs/desk/tools.ts";
import { main } from "../../kit/anthropic/client.ts";
import { measure } from "../../kit/anthropic/measure.ts";
import { dim, table } from "../../kit/term.ts";

const status = { type: "string", enum: ["open", "closed"] };
const kind = { type: "string", enum: [...KINDS] };
const area = { type: "string", enum: [...AREAS] };
const groupBy = { type: "string", enum: ["customer", "area", "kind", "status"] };

const optionalFilters = (properties: Record<string, object>, strict: boolean): Anthropic.Tool => ({
  name: "count_tickets",
  description:
    "Count tickets on the support desk, grouped by one field, largest group first. " +
    "Filters are optional. Use this for any 'how many' or 'which has the most' question.",
  input_schema: { type: "object", properties, required: ["group_by"], additionalProperties: false },
  ...(strict ? { strict: true } : {}),
});

const SCHEMAS: Record<string, Anthropic.Tool> = {
  optional: optionalFilters({ group_by: groupBy, status, kind, area }, true),
  loose: optionalFilters({ group_by: groupBy, status, kind, area }, false),
  reordered: optionalFilters({ group_by: groupBy, kind, status, area }, true),
  nullable: COUNT_TICKETS,
};

main(async () => {
  const { values } = parseArgs({
    options: {
      schema: { type: "string", default: "all" },
      runs: { type: "string", default: "5" },
    },
  });
  const names = values.schema === "all" ? Object.keys(SCHEMAS) : [values.schema];
  for (const n of names) if (!SCHEMAS[n]) throw new Error(`--schema must be all or one of: ${Object.keys(SCHEMAS).join(", ")}`);

  const desk = createDesk();
  const question = QUESTIONS.bugs!;
  const rows = [];
  for (const name of names) {
    for (let run = 1; run <= Number(values.runs); run++) {
      console.log(dim(`── ${name}, run ${run}`));
      const calls: string[] = [];
      const execute = narrowExecute(desk);
      const stats = await measure({
        label: `strict-order-${name}`,
        env: { kind: "desk", size: desk.tickets.length, schema: name },
        prompt: question.prompt,
        system: `You answer questions about a support desk with ${desk.tickets.length} tickets, using your tools.`,
        tools: [SCHEMAS[name]!, GET_TICKET],
        execute: (call) => {
          calls.push(JSON.stringify(call.input));
          return execute(call);
        },
        maxTurns: 8,
        quiet: true,
      });
      rows.push({
        schema: name,
        run,
        ok: question.check(stats.answer, desk).ok ? "yes" : "NO",
        turns: stats.turns,
        calls: stats.calls,
        "first call": calls[0] ?? "(none)",
      });
    }
  }
  console.log();
  table(rows);
});
