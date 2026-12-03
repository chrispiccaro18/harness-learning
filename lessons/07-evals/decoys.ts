// Tool count (h): the desk's three narrow tools, plus decoys.
//
// A decoy is a tool a real support desk might well have (a CRM, a billing
// system, a help center, a status page), read-only, returning canned data.
// They're plausible on purpose: a list of "foo_1 … foo_37" would be easy to
// ignore, and real tool lists aren't. All but one hold nothing the desk's
// tools don't. The exception, found in h's sweep: get_ticket_history repeats
// a ticket's real opened date, so it can stand in for get_ticket on a date
// question, and with the tools deferred behind a search, the model chose it
// (324 calls in 110 runs, against 1 with all 40 up front).
//
// The sets are nested, so 15 tools is 5 plus ten more, and 40 is 15 plus
// twenty-five more: the count is the only thing that changes. The first
// decoys are the most confusable (a second search, a ticket's history), so
// even the smallest set has a near neighbour in it.
//
// Three ways to load the 40 (designs.ts):
//
//   up front    every definition in the prompt, as usual
//   deferred    every definition sent with defer_loading, and one search tool
//               loaded. find_tools is hand-written here and returns
//               tool_reference blocks, which the API expands into the tools
//               they name. The server's BM25 tool search is the comparison.
//   masked      every definition in the prompt, but the harness rejects a call
//               to any tool that's off for this task, and says which are on
//               (Manus's design, done by the harness instead of the sampler)
import type Anthropic from "@anthropic-ai/sdk";
import { type Desk, formatId } from "../../envs/desk/desk.ts";
import { narrowExecute } from "../../envs/desk/tools.ts";
import type { ExecuteBlocks, ToolOutput } from "../../kit/anthropic/loop.ts";
import { stems } from "./variants.ts";

type Run = (input: Record<string, string>, desk: Desk) => string;
type Decoy = { tool: Anthropic.Tool; run: Run };

/**
 * A read-only tool with string parameters. Not strict: the API takes at most
 * 20 strict tools in a request ("Too many strict tools (40)"), so the desk's
 * three keep `strict` and the decoys go without, as most tools on a long
 * list would have to.
 */
function decoy(name: string, description: string, params: Record<string, string>, run: Run): Decoy {
  return {
    tool: {
      name,
      description,
      input_schema: {
        type: "object",
        properties: Object.fromEntries(Object.entries(params).map(([k, d]) => [k, { type: "string", description: d }])),
        required: Object.keys(params),
        additionalProperties: false,
      },
    },
    run,
  };
}

const ARTICLES = [
  "KB-101 Setting up SSO with Okta",
  "KB-102 Requiring two-factor authentication",
  "KB-103 Exporting a workspace to CSV",
  "KB-104 Scheduling exports",
  "KB-105 Changing your billing contact",
  "KB-106 Understanding your invoice",
  "KB-107 Fixing sync conflicts",
  "KB-108 Working offline",
];
const ACCOUNTS: [string, string, string, number][] = [
  ["Acme Corp", "Enterprise", "Dana Reyes", 120],
  ["Bluefin", "Team", "Sam Okafor", 25],
  ["Corvid Labs", "Enterprise", "Dana Reyes", 80],
  ["Dunmore & Sons", "Starter", "Lee Park", 8],
  ["Etna Foods", "Team", "Sam Okafor", 40],
  ["Fernwood", "Team", "Lee Park", 30],
];
const account = (name: string) => {
  const a = ACCOUNTS.find(([n]) => n.toLowerCase().includes((name ?? "").toLowerCase()));
  if (!a) throw new Error(`No customer account matches "${name}". Accounts: ${ACCOUNTS.map(([n]) => n).join(", ")}.`);
  return a;
};
const ticketOf = (desk: Desk, id: string) => {
  const t = desk.byId.get((id ?? "").trim().toUpperCase());
  if (!t) throw new Error(`No ticket "${id}". IDs look like ${formatId(42)}.`);
  return t;
};

/** The decoys, most confusable first. Take the first N for a smaller set. */
export const DECOYS: Decoy[] = [
  decoy("search_kb", "Search the help center's articles by keyword. Returns each matching article's ID and title.", { query: "Words to search for." }, ({ query }) => {
    const words = (query ?? "").toLowerCase().split(/\W+/).filter((w) => w.length > 2);
    const hits = ARTICLES.filter((a) => words.some((w) => a.toLowerCase().includes(w)));
    return hits.length ? hits.join("\n") : "No articles match.";
  }),
  decoy("list_customers", "List the customer accounts: name, plan and account manager.", {}, () =>
    ACCOUNTS.map(([n, plan, am]) => `${n}  ${plan}  account manager: ${am}`).join("\n"),
  ),
  decoy("get_ticket_history", "Show a ticket's event history: when it was created, and any replies, status changes or assignments.", { id: "Ticket ID." }, ({ id }, desk) => {
    const t = ticketOf(desk, id ?? "");
    return `${t.id}: created ${t.opened} by email. No replies, status changes or assignments are recorded.`;
  }),
  decoy("list_agents", "List the support agents and the team each one is on.", {}, () => "Priya Shah (billing)\nTom Becker (sync & export)\nAna Lima (login)\nJoe Grant (tier 2)"),
  decoy("list_macros", "List the saved reply macros agents can apply to a ticket.", {}, () => "Refund request received\nPassword reset steps\nEscalate to engineering\nAsk for a screenshot"),
  decoy("get_customer", "Read one customer account: plan, seats, account manager and renewal month.", { name: "Customer name." }, ({ name }) => {
    const [n, plan, am, seats] = account(name ?? "");
    return `${n}: ${plan} plan, ${seats} seats, account manager ${am}, renews in March.`;
  }),
  decoy("get_sla_policy", "Read the first-response target for a plan: Starter, Team or Enterprise.", { plan: "Starter, Team or Enterprise." }, ({ plan }) =>
    `${plan}: first response within ${/enterprise/i.test(plan ?? "") ? "4" : /team/i.test(plan ?? "") ? "8" : "24"} business hours.`,
  ),
  decoy("list_known_issues", "List engineering's known issues, with their tracking IDs and status.", {}, () =>
    "ENG-412 Sync stalls on very large projects (investigating)\nENG-430 CSV export off-by-one (fix in review)\nENG-447 SSO redirect loop with some IdPs (investigating)",
  ),
  decoy("get_status_page", "Read the public status page: each component's status and any open incident.", {}, () => "API: operational\nSync: operational\nExports: operational\nLogin: operational\nNo open incidents."),
  decoy("list_invoices", "List a customer's invoices from the billing system: number, month and status.", { customer: "Customer name." }, ({ customer }) => {
    const [n] = account(customer ?? "");
    return `${n}: INV-2041 September (paid), INV-2107 October (paid), INV-2178 November (due).`;
  }),
  decoy("list_views", "List the saved ticket views on the desk.", {}, () => "My open tickets\nUnassigned\nBilling queue\nWaiting on customer"),
  decoy("get_subscription", "Read a customer's subscription: plan, seats and billing cycle.", { customer: "Customer name." }, ({ customer }) => {
    const [n, plan, , seats] = account(customer ?? "");
    return `${n}: ${plan}, ${seats} seats, billed monthly.`;
  }),
  decoy("list_teams", "List the support teams and the queue each one works.", {}, () => "Billing: billing queue\nProduct: sync and export queues\nIdentity: login queue\nTier 2: escalations"),
  decoy("get_on_call", "Show who's on call for each support team this week.", {}, () => "Billing: Priya Shah\nProduct: Tom Becker\nIdentity: Ana Lima"),
  decoy("get_kb_article", "Read one help-center article by its ID, such as KB-104.", { id: "Article ID." }, ({ id }) => {
    const a = ARTICLES.find((x) => x.startsWith((id ?? "").toUpperCase()));
    if (!a) throw new Error(`No article "${id}". IDs look like KB-104.`);
    return `${a}\n\nStep-by-step instructions for this topic.`;
  }),
  decoy("list_kb_categories", "List the help center's article categories.", {}, () => "Getting started\nBilling\nSync\nExports\nSign-in and security"),
  decoy("get_macro", "Read one saved reply macro's text, by its name.", { name: "Macro name." }, ({ name }) => `${name}: "Thanks for reaching out. We're looking into this and will update you soon."`),
  decoy("list_business_hours", "Show the support desk's business hours and holidays.", {}, () => "Monday to Friday, 08:00 to 18:00 UTC. Closed on public holidays."),
  decoy("get_invoice", "Read one invoice by its number, such as INV-2041.", { number: "Invoice number." }, ({ number }) => `${number}: line items for the plan and seats, status paid.`),
  decoy("list_refunds", "List refunds issued to a customer.", { customer: "Customer name." }, ({ customer }) => `${account(customer ?? "")[0]}: no refunds issued.`),
  decoy("list_incidents", "List the status page's incidents over the last N days.", { days: "How many days back." }, ({ days }) => `No incidents in the last ${days} days.`),
  decoy("list_releases", "List recent product releases and their notes.", {}, () => "4.12 (Nov 18): faster search, new export formats\n4.11 (Oct 21): admin audit log\n4.10 (Sep 23): offline mode improvements"),
  decoy("get_feature_flags", "Show which feature flags are on for a customer's workspace.", { customer: "Customer name." }, ({ customer }) => `${account(customer ?? "")[0]}: new-editor on, beta-exports off.`),
  decoy("list_ticket_tags", "List the tags in use on the desk.", {}, () => "No tags are in use."),
  decoy("list_attachments", "List the files attached to a ticket.", { id: "Ticket ID." }, ({ id }, desk) => `${ticketOf(desk, id ?? "").id}: no attachments.`),
  decoy("get_satisfaction", "Read the satisfaction rating a customer left on a ticket, if any.", { id: "Ticket ID." }, ({ id }, desk) => `${ticketOf(desk, id ?? "").id}: no rating yet.`),
  decoy("get_chat_transcript", "Read the live-chat transcript behind a ticket, if it came in by chat.", { id: "Ticket ID." }, ({ id }, desk) => `${ticketOf(desk, id ?? "").id} came in by email, so there's no chat transcript.`),
  decoy("list_email_templates", "List the templates for outgoing email notifications.", {}, () => "Ticket received\nTicket solved\nSatisfaction survey"),
  decoy("get_workspace_settings", "Read the support desk's workspace settings.", {}, () => "Language: English\nTime zone: UTC\nAuto-close solved tickets after: 7 days"),
  decoy("list_integrations", "List the integrations connected to the desk.", {}, () => "Slack\nStripe\nOkta"),
  decoy("get_audit_log", "Read the desk's admin audit log for the last N days.", { days: "How many days back." }, ({ days }) => `No admin changes in the last ${days} days.`),
  decoy("list_webhooks", "List the webhooks the desk sends events to.", {}, () => "ticket.created -> https://hooks.example.com/desk"),
  decoy("list_scheduled_reports", "List the reports scheduled to be emailed.", {}, () => "Weekly ticket volume (Mondays)\nMonthly satisfaction (1st of the month)"),
  decoy("get_usage_stats", "Read a customer's product usage this month: active users and projects.", { customer: "Customer name." }, ({ customer }) => {
    const [n, , , seats] = account(customer ?? "");
    return `${n}: ${Math.round(seats * 0.7)} active users, ${seats * 3} projects.`;
  }),
  decoy("list_languages", "List the languages the help center is published in.", {}, () => "English\nGerman\nSpanish"),
  decoy("list_contacts", "List the people at a customer account and their roles.", { customer: "Customer name." }, ({ customer }) => `${account(customer ?? "")[0]}: an admin, a billing contact and two team leads.`),
  decoy("get_account_health", "Read a customer's account health score and its trend.", { customer: "Customer name." }, ({ customer }) => `${account(customer ?? "")[0]}: health 72/100, steady.`),
];

/** The first `n` decoys' definitions. */
export const decoyTools = (n: number) => DECOYS.slice(0, n).map((d) => d.tool);

/** A copy of a tool that loads only when a search finds it. */
export const deferred = (tool: Anthropic.Tool): Anthropic.Tool => ({ ...tool, defer_loading: true });

// ── a hand-written tool search ───────────────────────────────────────────────

export const FIND_TOOLS: Anthropic.Tool = {
  name: "find_tools",
  description:
    "Find tools for a job. Describe what you want to do in a few words, and the tools that match are loaded so you can call them. " +
    "Search again for a different job.",
  input_schema: {
    type: "object",
    properties: { query: { type: "string", description: "What you want to do, such as 'send an email' or 'look up a user'." } },
    required: ["query"],
    additionalProperties: false,
  },
  strict: true,
};

/**
 * The tools that best match a query, up to `limit`: each query word that
 * appears in a tool's name or description, in any form (variants.ts's
 * stems), scores a point. Ties keep the order the tools were declared in.
 */
export function findTools(tools: Anthropic.Tool[], query: string, limit = 5): string[] {
  const q = new Set(stems(query));
  return tools
    .map((t, i) => {
      const words = new Set(stems(`${t.name.replace(/_/g, " ")} ${t.description ?? ""}`));
      return { name: t.name, i, score: [...q].filter((w) => words.has(w)).length };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.name);
}

// ── running them ─────────────────────────────────────────────────────────────

const DESK_TOOLS = ["list_tickets", "get_ticket", "search_tickets"];

/**
 * The narrow tools, the decoys, and find_tools. With `mask`, a call to a
 * decoy is rejected instead, with the names of the tools that are on.
 */
export function decoyExecute(desk: Desk, opts: { mask?: boolean; searchable?: Anthropic.Tool[] } = {}): ExecuteBlocks {
  const narrow = narrowExecute(desk);
  return (call): ToolOutput => {
    if (call.name === FIND_TOOLS.name) {
      const found = findTools(opts.searchable ?? [], String((call.input as { query?: unknown }).query ?? ""));
      if (!found.length) return "No tools match. Describe the job in other words.";
      return found.map((name) => ({ type: "tool_reference" as const, tool_name: name }));
    }
    if (DESK_TOOLS.includes(call.name)) return narrow(call);
    const d = DECOYS.find((x) => x.tool.name === call.name);
    if (!d) throw new Error(`Unknown tool ${call.name}.`);
    if (opts.mask) throw new Error(`${call.name} is turned off for this task. The tools that are on: ${DESK_TOOLS.join(", ")}.`);
    return d.run(call.input as Record<string, string>, desk);
  };
}

/** True for a call to one of the decoys: a call the task never needed. */
export const isDecoy = (name: string) => DECOYS.some((d) => d.tool.name === name);
