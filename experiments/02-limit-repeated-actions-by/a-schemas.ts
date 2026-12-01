// The schema is a contract, and a storage format.
//
// The model triages six new messages by calling `triage` once per message.
// Each --schema variant gives the same tool a different input schema, and the
// script checks every call against the typed schema:
//
//   ./run experiments/02-limit-repeated-actions-by/a-schemas.ts --schema loose    free text
//   ./run experiments/02-limit-repeated-actions-by/a-schemas.ts --schema enum     typed fields, strict off
//   ./run experiments/02-limit-repeated-actions-by/a-schemas.ts --schema strict   the same, strict on
//   ./run experiments/02-limit-repeated-actions-by/a-schemas.ts --schema other    strict, plus a way to say "none of these"
//
// Three of the messages don't fit any of the four areas. Watch what each
// schema does with them.
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { AREAS, KINDS } from "../../envs/desk/desk.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { realModel, recording } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { newTraceFile } from "../../kit/anthropic/trace.ts";
import { usageLine } from "../../kit/anthropic/usage.ts";
import { cyan, dim, table } from "../../kit/term.ts";

const INBOX = [
  "Since Tuesday every CSV export is missing its last row. We send these to our auditors, so this is a big problem.",
  "How do I add a second admin to our account?",
  "The iPhone app crashes as soon as I open a project.",
  "We're being billed for 12 seats but there are only 9 of us.",
  "Any chance of a dark mode?",
  "Sync feels slow today. Is something going on?",
];

const DESCRIPTION = "Record the triage for one incoming message. Call it once per message.";

// The typed fields, shared by enum, strict and other.
const typed = (areas: string[]) => ({
  message: { type: "integer", description: "The message's number in the inbox" },
  kind: { type: "string", enum: [...KINDS] },
  area: { type: "string", enum: areas },
  severity: { type: "string", enum: ["low", "medium", "high"] },
  summary: { type: "string", description: "One short sentence" },
});
const REQUIRED = ["message", "kind", "area", "severity", "summary"];

const SCHEMAS: Record<string, Anthropic.Tool> = {
  loose: {
    name: "triage",
    description: DESCRIPTION,
    input_schema: {
      type: "object",
      properties: { message: { type: "integer" }, note: { type: "string", description: "Your triage" } },
      required: ["message", "note"],
    },
  },
  enum: {
    name: "triage",
    description: DESCRIPTION,
    input_schema: { type: "object", properties: typed([...AREAS]), required: REQUIRED },
  },
  strict: {
    name: "triage",
    description: DESCRIPTION,
    input_schema: { type: "object", properties: typed([...AREAS]), required: REQUIRED, additionalProperties: false },
    strict: true,
  },
  other: {
    name: "triage",
    description: `${DESCRIPTION} If no area fits, use "other" and say what it's really about in area_note.`,
    input_schema: {
      type: "object",
      properties: {
        ...typed([...AREAS, "other"]),
        area_note: { type: "string", description: "Only when area is other: what the message is actually about" },
      },
      required: REQUIRED,
      additionalProperties: false,
    },
    strict: true,
  },
};

/** What a typed triage must look like. loose is checked against the four-area schema. */
function problems(input: Record<string, unknown>, areas: readonly string[]): string[] {
  const out: string[] = [];
  const allowed: Record<string, readonly string[]> = { kind: KINDS, area: areas, severity: ["low", "medium", "high"] };
  for (const key of REQUIRED) if (!(key in input)) out.push(`no ${key}`);
  for (const [key, values] of Object.entries(allowed)) {
    const v = input[key];
    if (v !== undefined && !values.includes(String(v))) out.push(`${key}="${v}"`);
  }
  return out;
}

main(async () => {
  const { values } = parseArgs({ options: { schema: { type: "string", default: "strict" } } });
  const tool = SCHEMAS[values.schema];
  if (!tool) throw new Error(`--schema must be one of: ${Object.keys(SCHEMAS).join(", ")}`);

  const prompt = `Triage each message in today's support inbox.\n\n${INBOX.map((m, i) => `${i + 1}. ${m}`).join("\n")}`;
  console.log(dim(`schema: ${values.schema}${tool.strict ? " (strict)" : ""}\n`));

  const calls: Record<string, unknown>[] = [];
  const model = recording(realModel(client), newTraceFile(`triage-${values.schema}`), {
    env: { kind: "triage", schema: values.schema },
  });
  await runAgent({
    model,
    prompt,
    tools: [tool],
    execute: (call) => {
      calls.push(call.input as Record<string, unknown>);
      return "Recorded.";
    },
    onTurn: ({ turn, response }) => console.log(dim(`turn ${turn}: `) + usageLine(response)),
  });

  console.log();
  table(
    calls.map((c) => {
      const { message, note, summary, ...fields } = c;
      const bad = problems(c, values.schema === "other" ? [...AREAS, "other"] : AREAS);
      return {
        msg: String(message),
        ...(note === undefined ? {} : { note: String(note).slice(0, 70) }),
        ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)])),
        typed: bad.length ? `NO: ${bad.join(", ")}` : "yes",
      };
    }),
  );

  // What the rows are worth once stored: can you count them without reading them?
  const byArea = new Map<string, number>();
  for (const c of calls) if (typeof c.area === "string") byArea.set(c.area, (byArea.get(c.area) ?? 0) + 1);
  console.log(
    cyan(
      byArea.size
        ? `\nby area: ${[...byArea].map(([a, n]) => `${a} ${n}`).join(", ")}`
        : "\nby area: can't tell without reading every note (or asking a model to)",
    ),
  );
});
