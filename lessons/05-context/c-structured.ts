// Structured outputs: the final answer as data instead of a line of text.
//
// a's grader read an ANSWER line with a regex, and it counted a hedge ("No
// Ledger tickets exist; if you meant billing, it's Acme Corp") as right.
// Here the final answer has a shape, with room to say "I don't know" (null)
// and to name what was assumed. Each --output variant asks for it differently:
//
//   line     an ANSWER line, read by a regex (what a and b did)
//   format   output_config.format: the final reply must match ANSWER_SCHEMA
//   naive    output_config.format with the schema most people write first:
//            no nulls and no assumptions, so every field needs a value
//   tool     a strict final_answer tool with ANSWER_SCHEMA. The loop stops
//            when it's called, so it's never executed.
//
//   ./run lessons/05-context/c-structured.ts --output format --question juniper
//   ./run lessons/05-context/c-structured.ts --output all --question all --runs 3
//
// There's no glossary by default (a's `none` placement), so three of the five
// questions use words the model can't know. That's where the answer's shape
// matters most: what does it write when it doesn't know? --glossary puts the
// glossary in the system prompt instead.
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { createDesk } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { main } from "../../kit/anthropic/client.ts";
import type { Request } from "../../kit/anthropic/fakes.ts";
import { measure, type Stats } from "../../kit/anthropic/measure.ts";
import { readTrace } from "../../kit/anthropic/trace.ts";
import { dim, table } from "../../kit/term.ts";
import { loadGlossary, renderGlossary } from "./glossary.ts";
import { baseSystem, fromLine, questions, type Structured, type Verdict } from "./questions.ts";

const nullable = (schema: object, description: string) => ({ anyOf: [schema, { type: "null" }], description });

/** Every field required, the ones that can be unknown nullable (lesson 04e), and a place for doubts. */
export const ANSWER_SCHEMA = {
  type: "object",
  properties: {
    answer: { type: "string", description: "The answer in a sentence or two, for the person who asked." },
    customer: nullable({ type: "string" }, "The customer the answer is about, or null if there isn't one or you couldn't tell."),
    count: nullable({ type: "integer" }, "The number the question asks for, or null if it doesn't ask for one or you couldn't find it."),
    ticket_ids: { type: "array", items: { type: "string" }, description: "Every ticket ID the answer lists. Empty if none." },
    assumptions: {
      type: "array",
      items: { type: "string" },
      description: "Anything you assumed or guessed instead of finding it in the data. Empty if nothing.",
    },
  },
  required: ["answer", "customer", "count", "ticket_ids", "assumptions"],
  additionalProperties: false,
};

/** The first schema most people write: every field is a plain value, so there's no way to say "I don't know". */
const NAIVE_SCHEMA = {
  type: "object",
  properties: {
    answer: { type: "string" },
    customer: { type: "string" },
    count: { type: "integer" },
    ticket_ids: { type: "array", items: { type: "string" } },
  },
  required: ["answer", "customer", "count", "ticket_ids"],
  additionalProperties: false,
};

const FINAL_ANSWER: Anthropic.Tool = {
  name: "final_answer",
  description: "Give your final answer to the question. Call this exactly once, when you're done: it ends the conversation.",
  input_schema: ANSWER_SCHEMA as Anthropic.Tool.InputSchema,
  strict: true,
};

const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : 0);

const withFormat =(schema: Record<string, unknown>) => (r: Request): Request => ({
  ...r,
  output_config: { format: { type: "json_schema", schema } },
});

/** Whatever the variant produced, in one shape, or a reason it couldn't be read. */
const toStructured = (v: Record<string, unknown>): Structured => ({
  customer: (v.customer as string | null | undefined) ?? null,
  count: (v.count as number | null | undefined) ?? null,
  ticket_ids: (v.ticket_ids as string[] | undefined) ?? [],
  assumptions: (v.assumptions as string[] | undefined) ?? [],
});
const parseJson = (text: string): Structured | string => {
  try {
    return toStructured(JSON.parse(text) as Record<string, unknown>);
  } catch {
    return `not JSON: ${text.slice(0, 60)}`;
  }
};

main(async () => {
  const { values } = parseArgs({
    options: {
      output: { type: "string", default: "all" },
      question: { type: "string", default: "all" },
      runs: { type: "string", default: "1" },
      glossary: { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
    },
  });
  const desk = createDesk();
  const g = loadGlossary();
  const qs = questions(desk, g);
  const variants = ["line", "format", "naive", "tool"];
  const pick = (arg: string, all: string[], flag: string) => {
    const names = arg === "all" ? all : arg.split(",");
    for (const n of names) if (!all.includes(n)) throw new Error(`--${flag} must be all, or some of: ${all.join(", ")}`);
    return names;
  };
  const outputNames = pick(values.output, variants, "output");
  const questionNames = pick(values.question, Object.keys(qs), "question");
  const system = values.glossary ? `${baseSystem(desk)}\n\n${renderGlossary(g)}` : baseSystem(desk);
  const narrow = [LIST_TICKETS, COUNT_TICKETS, GET_TICKET, SEARCH_TICKETS];

  type Run = { output: string; question: string; verdict: Verdict | "unreadable"; said: Structured | string; stats: Stats; ms: number };
  const runs: Run[] = [];
  for (const output of outputNames) {
    for (const question of questionNames) {
      for (let run = 1; run <= Number(values.runs); run++) {
        console.log(dim(`── ${output}, ${question}, run ${run}`));
        const q = qs[question]!;
        let submitted: Record<string, unknown> | undefined;
        const stats = await measure({
          label: `structured-${output}-${question}`,
          env: { kind: "desk", size: desk.tickets.length, output, question, glossary: values.glossary ? g.version : null },
          prompt: output === "line" ? q.prompt : q.ask,
          system,
          tools: output === "tool" ? [...narrow, FINAL_ANSWER] : narrow,
          execute: narrowExecute(desk),
          maxTurns: 10,
          quiet: !values.verbose,
          prepare: output === "format" ? withFormat(ANSWER_SCHEMA) : output === "naive" ? withFormat(NAIVE_SCHEMA) : undefined,
          stopWhen:
            output === "tool"
              ? (r) => {
                  const call = r.content.find((b) => b.type === "tool_use" && b.name === "final_answer");
                  if (call?.type !== "tool_use") return undefined;
                  submitted = call.input as Record<string, unknown>;
                  return "final_answer";
                }
              : undefined,
        });
        const said: Structured | string =
          output === "line"
            ? (fromLine(stats.answer) ?? "no ANSWER line")
            : output === "tool"
              ? submitted
                ? toStructured(submitted)
                : `never called final_answer (${stats.reason})`
              : parseJson(stats.answer);
        const verdict = typeof said === "string" ? "unreadable" : q.grade(said);
        const ms = readTrace(stats.trace)[0]?.ms ?? 0;
        runs.push({ output, question, verdict, said, stats, ms });
      }
    }
  }

  const tally = (rs: Run[]) => ({
    right: rs.filter((r) => r.verdict === "right").length,
    "didn't know": rs.filter((r) => r.verdict === "unknown").length,
    wrong: rs.filter((r) => r.verdict === "wrong").length,
    unreadable: rs.filter((r) => r.verdict === "unreadable").length,
    "named assumptions": rs.filter((r) => typeof r.said !== "string" && r.said.assumptions.length > 0).length,
  });
  console.log();
  table(
    outputNames.flatMap((o) =>
      questionNames.map((q) => ({ output: o, question: q, ...tally(runs.filter((r) => r.output === o && r.question === q)) })),
    ),
  );
  console.log();
  table(
    outputNames.map((o) => {
      const rs = runs.filter((r) => r.output === o);
      const avg = (f: (r: Run) => number) => Math.round(rs.reduce((n, r) => n + f(r), 0) / rs.length);
      return {
        output: o,
        ...tally(rs),
        turns: (rs.reduce((n, r) => n + r.stats.turns, 0) / rs.length).toFixed(1),
        "avg out": avg((r) => r.stats.output),
        // A new schema is compiled on first use, then cached for 24 hours, so
        // the very first call can be slower than every later one.
        "1st call, 1st run ms": rs[0]?.ms ?? 0,
        "1st call, later runs ms": median(rs.slice(1).map((r) => r.ms)),
        cost: `$${rs.reduce((n, r) => n + r.stats.cost, 0).toFixed(4)}`,
      };
    }),
  );

  console.log(dim("\nEverything that wasn't right, as the harness received it:"));
  for (const r of runs.filter((r) => r.verdict !== "right")) {
    const what =
      typeof r.said === "string"
        ? r.said
        : JSON.stringify({ customer: r.said.customer, count: r.said.count, ticket_ids: r.said.ticket_ids, assumptions: r.said.assumptions });
    console.log(`${r.output}/${r.question} ${r.verdict} (expected ${qs[r.question]!.expected}): ${what}`);
    console.log(dim(`  ${r.stats.trace}`));
  }
});
