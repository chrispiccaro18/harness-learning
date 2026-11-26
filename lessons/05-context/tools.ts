// Tools for a-glossary.ts's placements: the glossary behind a lookup tool, and
// the desk's tools rewritten to take people's words. They're in their own
// file so the tests can import them without running a script.
import type Anthropic from "@anthropic-ai/sdk";
import { type Desk, listResult } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { describe, FIELDS, type Glossary, lookup, resolve, VALUES } from "./glossary.ts";

// ── the glossary as a tool ──────────────────────────────────────────────────

export const LOOKUP_TERM: Anthropic.Tool = {
  name: "lookup_term",
  description:
    "Look up a word or phrase from a question in the desk's glossary: product names, account codes, and other " +
    "words people use that don't match the data. Returns what each matching entry means in the data (a filter " +
    "to use, or the wordings to search for), or says there's no entry.",
  input_schema: {
    type: "object",
    properties: { phrase: { type: "string" } },
    required: ["phrase"],
    additionalProperties: false,
  },
  strict: true,
};

export function lookupResult(g: Glossary, phrase: string): string {
  const hits = lookup(g, phrase);
  if (hits.length) return hits.map(describe).join("\n");
  const own = FIELDS.map((f) => `${f}: ${VALUES[f].join(", ")}`).join("; ");
  return `No glossary entry matches "${phrase}". The data's own values are ${own}.`;
}

// ── tools that take people's words ──────────────────────────────────────────

const word = (description: string) => ({ anyOf: [{ type: "string", description }, { type: "null" }] });
const WORDS =
  " Filters take the desk's own values or the words people use for them, such as product names or account " +
  "codes. The result says how each word was read.";
const wordFilters = {
  status: word("open or closed, or a word for one"),
  kind: word("bug, question or feature, or a word for one"),
  area: word("billing, sync, export or login, or a word for one"),
};

export const FORGIVING_TOOLS: Anthropic.Tool[] = [
  {
    ...LIST_TICKETS,
    description: LIST_TICKETS.description + WORDS,
    input_schema: {
      ...LIST_TICKETS.input_schema,
      properties: { ...wordFilters, customer: word("A customer's name or part of it, or an account code") },
    },
  },
  {
    ...COUNT_TICKETS,
    description: COUNT_TICKETS.description + WORDS,
    input_schema: { ...COUNT_TICKETS.input_schema, properties: { group_by: (COUNT_TICKETS.input_schema.properties as Record<string, unknown>).group_by, ...wordFilters } },
  },
  GET_TICKET,
  {
    ...SEARCH_TICKETS,
    description:
      "Find tickets whose title or message contains some text, one line per match. It's a case-insensitive " +
      "substring match, but common phrasings are expanded to every way ticket text words them, and the result " +
      "says so.",
  },
];

export function forgivingExecute(desk: Desk, g: Glossary): Execute {
  const plain = narrowExecute(desk);
  return (call) => {
    const input = { ...(call.input as Record<string, string | null>) };
    if (call.name === "search_tickets") return forgivingSearch(desk, g, input.text ?? "");
    const notes: string[] = [];
    for (const field of FIELDS) {
      const said = input[field];
      if (said == null) continue;
      const value = resolve(g, field, said);
      if (value === undefined) {
        throw new Error(`Can't tell what ${field} "${said}" means. ${field} is one of: ${VALUES[field].join(", ")}.`);
      }
      if (value !== said) notes.push(`(read ${field} "${said}" as ${value})`);
      input[field] = value;
    }
    return [...notes, plain({ ...call, input })].join("\n");
  };
}

function forgivingSearch(desk: Desk, g: Glossary, text: string): string {
  const term = lookup(g, text)[0];
  const wordings = term?.search ?? [text];
  const hits = desk.tickets.filter((t) => wordings.some((w) => `${t.title}\n${t.body}`.toLowerCase().includes(w.toLowerCase())));
  const quoted = wordings.map((w) => `"${w}"`).join(" or ");
  const note = term?.search ? `(searched for ${quoted}, the ways ticket text words "${text}")\n` : "";
  if (!hits.length && term?.means) {
    const filters = Object.entries(term.means).map(([f, v]) => `${f} = ${v}`).join(", ");
    return `No ticket text contains "${text}". In the glossary, "${text}" means ${filters}: filter on that with list_tickets or count_tickets.`;
  }
  return note + listResult(hits, `containing ${quoted}`);
}
