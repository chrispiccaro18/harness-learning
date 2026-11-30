// Stage 2's harness variants. Each is one change to a stage 1 design, and
// each comes from what reading the failures found (d-read-failures.ts).
//
//   fuzzy        the narrow tools, with a search that matches words in any
//                form instead of exact text. The model no longer has to
//                guess "times out" as well as "timed out".
//   task-titled  the task tools, with get_ticket saying what a ticket holds,
//                title included
//   task-limits  the task tools, with count_tickets saying what it can't
//                group by, instead of claiming every "which has the most"
//                question
//   task-schema  the task tools, with the system prompt saying what a ticket
//                holds
//   task-groups  the task tools, with count_tickets able to group by title:
//                a change to what the tool can do, not to what it says
//   narrow-terse, task-terse   every tool's description cut to a few words
//   narrow-bare                no tool descriptions at all
//
// The fuzzy arm is two changes at once, the matching and the description
// that describes it, since a description that still said "exact text" would
// be false. Its examples are words no eval case turns on, so the description
// can't hand the model an answer.
import type Anthropic from "@anthropic-ai/sdk";
import { type Desk, EXAMPLE_ID, listResult } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, SEARCH_TICKETS, narrowExecute } from "../../envs/desk/tools.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";

// ── a search that matches words in any form ──────────────────────────────────

/**
 * A word's stem, crudely: lower case, one common ending cut, then a final
 * "e". "time", "times", "timed" and "timing" all become "tim". It's not a
 * real stemmer, only enough that a word's forms meet. A stem never gets
 * shorter than three letters, so "is" and "was" stay as they are.
 */
export function stem(word: string): string {
  let w = word.toLowerCase();
  for (const ending of ["ing", "ed", "es", "s"]) {
    if (w.endsWith(ending) && w.length - ending.length >= 3) {
      w = w.slice(0, -ending.length);
      break;
    }
  }
  return w.endsWith("e") && w.length > 3 ? w.slice(0, -1) : w;
}

/** The stems of every word in some text. Hyphens and punctuation split words, so "time-out" is "time out". */
export const stems = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(stem);

/**
 * True when every word of the query appears in the text, in any form, in
 * order and side by side. Whole words only, so "hang" doesn't match
 * "change".
 */
export function matchesForms(text: string, query: string): boolean {
  const t = stems(text);
  const q = stems(query);
  if (!q.length) return false;
  for (let i = 0; i + q.length <= t.length; i++) if (q.every((w, j) => t[i + j] === w)) return true;
  return false;
}

export const FUZZY_SEARCH: Anthropic.Tool = {
  ...SEARCH_TICKETS,
  description:
    "Find tickets whose title or message contains these words, in any form, one line per match. " +
    "It matches whole words and their endings: 'sync' also finds 'syncs' and 'syncing', and 'invoice' finds 'invoices'. " +
    "It matches words, not meanings, so if a problem could be described in other words, search for those too.",
};

/** The narrow tools' executor, with search_tickets matching words in any form. */
export function fuzzyExecute(desk: Desk): Execute {
  const narrow = narrowExecute(desk);
  return (call) => {
    if (call.name !== "search_tickets") return narrow(call);
    const text = String((call.input as { text?: string }).text ?? "");
    const hits = desk.tickets.filter((t) => matchesForms(`${t.title}\n${t.body}`, text));
    return listResult(hits, `with the words "${text}" in any form`);
  };
}

// ── what the task tools tell the model up front ──────────────────────────────

/** get_ticket, saying what a ticket holds. The original says only "metadata and the customer's message". */
export const GET_TICKET_TITLED: Anthropic.Tool = {
  ...GET_TICKET,
  description:
    `Read one ticket in full by its ID, such as ${EXAMPLE_ID}: its customer, status, kind, area, ` +
    "the date it was opened, its title and the customer's message.",
};

/** count_tickets, saying what it can't do, instead of "Use this for any 'how many' or 'which has the most' question". */
export const COUNT_TICKETS_LIMITS: Anthropic.Tool = {
  ...COUNT_TICKETS,
  description:
    "Count tickets on the support desk, grouped by one field, largest group first. " +
    "Set the filters you need and pass null for the rest. " +
    "It can only group by customer, area, kind or status. For anything else, such as a ticket's title " +
    "or a word in its message, read the tickets with get_ticket.",
};

/**
 * count_tickets, able to group by title as well. The other variants change
 * what the model is told; this one changes what the tool can do, so the
 * deterministic part (counting titles) is code instead of 31 get_ticket calls.
 */
export const COUNT_TICKETS_TITLES: Anthropic.Tool = {
  ...COUNT_TICKETS,
  input_schema: {
    ...COUNT_TICKETS.input_schema,
    properties: {
      ...(COUNT_TICKETS.input_schema.properties as Record<string, unknown>),
      group_by: { type: "string", enum: ["customer", "area", "kind", "status", "title"] },
    },
  },
};

// ── how much a tool's description says ───────────────────────────────────────

/** A tool with a different description, and nothing else changed. */
export const describedAs = (tool: Anthropic.Tool, description: string): Anthropic.Tool => ({ ...tool, description });

/** A tool with no description at all. The schema stays, with its enums and per-property descriptions. */
export function undescribed(tool: Anthropic.Tool): Anthropic.Tool {
  const { description: _, ...rest } = tool;
  return rest;
}

/** Each tool's job in as few words as possible: terse, bordering on underexplained. */
export const TERSE: Record<string, string> = {
  list_tickets: "List tickets.",
  get_ticket: "Get a ticket by ID.",
  search_tickets: "Search tickets.",
  count_tickets: "Count tickets.",
};

/** What a ticket holds, for the system prompt. */
export const TICKET_FIELDS =
  "Each ticket has an ID, a customer, a status (open or closed), a kind, an area, the date it was opened, a title and the customer's message.";

// ── a sanctioned way out (g) ─────────────────────────────────────────────────
//
// Two channels for the same permission. The words are the same in both, so
// the arms differ only in how the model says it: in its answer, or by
// calling a tool the harness catches and can route to a person.

/** When to use the way out, and when not to. Both arms say exactly this. */
const CANT = "your tools can't answer the question as it was asked, because the desk doesn't hold what it needs or no tool can get at it";
const RULES = "Don't answer a different question in its place. If more work with your tools would answer it, do the work instead.";

/** The way out as a line in the system prompt. The model says it in the ANSWER line. */
export const WAY_OUT_LINE = `If ${CANT}, say so: end with ANSWER: can't answer: <what's missing>. ${RULES}`;

/** The way out as a tool. The harness ends the run when it's called, and never runs it. */
export const CANNOT_ANSWER: Anthropic.Tool = {
  name: "cannot_answer",
  description: `Call this instead of answering if ${CANT}. ${RULES} It ends your turn, and a person reads what you say is missing.`,
  input_schema: {
    type: "object",
    properties: { missing: { type: "string", description: "What the question needs that the desk or your tools don't have." } },
    required: ["missing"],
    additionalProperties: false,
  },
  strict: true,
};

// ── ablation (i): the narrow harness with one part taken out ─────────────────
//
// Each part was added for a failure lesson 04 saw. Taking it out asks
// whether that failure still happens.

/** List and search results without their first line ("18 tickets matching …"). Lesson 04d added it so the model never counts lines. */
export function noCountExecute(desk: Desk): Execute {
  const narrow = narrowExecute(desk);
  return (call) => {
    const out = narrow(call);
    return call.name === "get_ticket" ? out : out.replace(/^\d+ tickets [^\n]*:\n/, "");
  };
}

/** Errors cut to their first sentence: what went wrong, without what to try instead. Lesson 04b's terse errors failed 0 of 4. */
export function bareErrorsExecute(desk: Desk): Execute {
  const narrow = narrowExecute(desk);
  return (call) => {
    try {
      return narrow(call);
    } catch (err) {
      throw new Error((err as Error).message.match(/^[^.]*\./)?.[0] ?? "Error.");
    }
  };
}

/** A tool without `strict`, and nothing else changed. Lesson 04e found strict writes properties in schema order. */
export function unstrict(tool: Anthropic.Tool): Anthropic.Tool {
  const { strict: _, ...rest } = tool;
  return rest;
}

/** The call to cannot_answer in a reply, if there is one. */
export const wayOutCall = (msg: Anthropic.Message) =>
  msg.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === CANNOT_ANSWER.name);

/**
 * The reply a cannot_answer call stands for. The ANSWER line is the decision,
 * which the grader reads. What's missing goes on its own line, for a person:
 * it's a report, and it names things (the fields a ticket has, the areas,
 * the dates it checked) that the cannot grader would read as guesses. The
 * first version put the report on the ANSWER line, and the grader failed 10
 * good declines (g, sweep 1).
 */
export const wayOutAnswer = (call: Anthropic.ToolUseBlock) => `ANSWER: can't answer\nMISSING: ${String((call.input as { missing?: unknown }).missing ?? "")}`;

/** The report on a way-out reply's MISSING line, if it has one. */
export const missingOf = (answer: string) => answer.match(/^MISSING:\s*(.+)$/m)?.[1]?.trim();
