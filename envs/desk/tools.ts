// The desk's narrow tools (desk.ts), as lesson 04 designed them: one tool
// per job, each with a typed input and a description that says when to use
// it. Lesson 04's scripts vary one thing at a time against these.
//
// Filters are required but nullable instead of optional. With strict on, the
// model writes properties in schema order, so an optional filter it thinks of
// "too late" gets dropped, and can be replaced by a filter nobody asked for.
// lessons/04-tool-design/e-strict-order.ts shows it happening.
import type Anthropic from "@anthropic-ai/sdk";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { AREAS, countTickets, CUSTOMERS, type Desk, EXAMPLE_ID, getTicket, KINDS, listResult } from "./desk.ts";

/** A filter on a strict tool: always present, null when unused. */
const filter = (schema: { type: string; enum?: string[]; description?: string }) => ({ anyOf: [schema, { type: "null" }] });

export const LIST_TICKETS: Anthropic.Tool = {
  name: "list_tickets",
  description:
    "List tickets on the support desk, one line each: ID, status, kind, area, customer, title. " +
    "Set the filters you need and pass null for the rest. Use this to browse or count tickets, " +
    "and get_ticket to read one ticket in full.",
  input_schema: {
    type: "object",
    properties: {
      status: filter({ type: "string", enum: ["open", "closed"] }),
      kind: filter({ type: "string", enum: [...KINDS] }),
      area: filter({ type: "string", enum: [...AREAS] }),
      customer: filter({ type: "string", description: "Customer name, or part of it. Case doesn't matter." }),
    },
    required: ["status", "kind", "area", "customer"],
    additionalProperties: false,
  },
  strict: true,
};

export const COUNT_TICKETS: Anthropic.Tool = {
  name: "count_tickets",
  description:
    "Count tickets on the support desk, grouped by one field, largest group first. " +
    "Set the filters you need and pass null for the rest. Use this for any 'how many' or 'which has the most' question.",
  input_schema: {
    type: "object",
    properties: {
      group_by: { type: "string", enum: ["customer", "area", "kind", "status"] },
      status: filter({ type: "string", enum: ["open", "closed"] }),
      kind: filter({ type: "string", enum: [...KINDS] }),
      area: filter({ type: "string", enum: [...AREAS] }),
    },
    required: ["group_by", "status", "kind", "area"],
    additionalProperties: false,
  },
  strict: true,
};

export const GET_TICKET: Anthropic.Tool = {
  name: "get_ticket",
  description: `Read one ticket in full (metadata and the customer's message) by its ID, such as ${EXAMPLE_ID}.`,
  input_schema: {
    type: "object",
    properties: { id: { type: "string", description: `Ticket ID, such as ${EXAMPLE_ID}` } },
    required: ["id"],
    additionalProperties: false,
  },
  strict: true,
};

export const SEARCH_TICKETS: Anthropic.Tool = {
  name: "search_tickets",
  description:
    "Find tickets whose title or message contains some text, one line per match. " +
    "It's a case-insensitive substring match, not a semantic search: 'timeout' won't match 'timed out', " +
    "so search for each wording you care about.",
  input_schema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
  strict: true,
};

export const NARROW_TOOLS = [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS];

/** Runs the narrow tools. Errors say what went wrong and what to try instead. */
export function narrowExecute(desk: Desk): Execute {
  return (call) => {
    const input = call.input as Record<string, string | null | undefined>;
    switch (call.name) {
      case "count_tickets":
        return countTickets(desk, input);
      case "list_tickets": {
        const { status, kind, area, customer } = input;
        if (customer && !CUSTOMERS.some((c) => c.toLowerCase().includes(customer.toLowerCase()))) {
          throw new Error(`No customer matches "${customer}". Customers: ${CUSTOMERS.join(", ")}.`);
        }
        const hits = desk.tickets.filter(
          (t) =>
            (!status || t.status === status) &&
            (!kind || t.kind === kind) &&
            (!area || t.area === area) &&
            (!customer || t.customer.toLowerCase().includes(customer.toLowerCase())),
        );
        const filters = Object.entries(input)
          .filter(([, v]) => v != null)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ");
        return listResult(hits, filters ? `matching ${filters}` : "in total");
      }
      case "get_ticket":
        return getTicket(desk, input.id ?? "");
      case "search_tickets": {
        const text = (input.text ?? "").toLowerCase();
        const hits = desk.tickets.filter((t) => `${t.title}\n${t.body}`.toLowerCase().includes(text));
        return listResult(hits, `containing "${input.text}"`);
      }
      default:
        throw new Error(`Unknown tool ${call.name}.`);
    }
  };
}
