// A deterministic 120-tool operations catalog across 12 namespaces, built on
// createDesk(60, 4).
//
// Used by a-scale-delivery.ts and b-vm-isolation.ts to compare how harnesses
// expose large tool catalogs and multi-step cross-table joins:
//   1. upfront-120         all 120 JSON schemas sent on every turn
//   2. dynamic-bind-120    search_tools mutates top-level `tools` per turn
//   3. inline-disclose-120 fixed [search_tools, call_tool], schemas disclosed inline
//   4. bash-files          one `bash` tool over tickets/*.md + TSV tables
//   5. code-mode           [search_tools, execute_code] with TS signatures + VM RPC
//
// Note on Anthropic strict limits: at most 20 tools per request may set
// `strict: true`, so the 120 catalog tools omit `strict` so upfront-120 and
// dynamic-bind-120 send the exact same tool objects without API rejection.
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, createDesk, type Desk, deskFiles, findIds } from "../../envs/desk/desk.ts";

export type SlaTier = "Starter" | "Team" | "Enterprise";
export type InvoiceStatus = "paid" | "open" | "overdue";

export type AccountRecord = {
  customer_id: string;
  customer: string;
  tier: SlaTier;
  response_hours: number;
  sla_credit_per_bug_usd: number;
  csm: string;
  region: "us-east" | "us-west" | "eu-central";
};

export type InvoiceRecord = {
  invoice_id: string;
  customer_id: string;
  customer: string;
  month: string;
  amount_usd: number;
  status: InvoiceStatus;
};

export type LedgerRecord = {
  customer_id: string;
  customer: string;
  available_credit_usd: number;
  pending_hold_usd: number;
  currency: "USD";
};

export type OpsWorld = {
  desk: Desk;
  accounts: AccountRecord[];
  invoices: InvoiceRecord[];
  ledgers: LedgerRecord[];
  byCustomer: Map<string, AccountRecord>;
};

const ACCOUNTS_SEED: AccountRecord[] = [
  { customer_id: "CUST-01", customer: "Acme Corp", tier: "Enterprise", response_hours: 4, sla_credit_per_bug_usd: 150, csm: "Dana Reyes", region: "us-east" },
  { customer_id: "CUST-02", customer: "Bluefin", tier: "Enterprise", response_hours: 4, sla_credit_per_bug_usd: 120, csm: "Sam Okafor", region: "us-west" },
  { customer_id: "CUST-03", customer: "Corvid Labs", tier: "Enterprise", response_hours: 4, sla_credit_per_bug_usd: 200, csm: "Dana Reyes", region: "us-east" },
  { customer_id: "CUST-04", customer: "Dunmore & Sons", tier: "Starter", response_hours: 24, sla_credit_per_bug_usd: 25, csm: "Lee Park", region: "us-west" },
  { customer_id: "CUST-05", customer: "Etna Foods", tier: "Team", response_hours: 8, sla_credit_per_bug_usd: 60, csm: "Sam Okafor", region: "eu-central" },
  { customer_id: "CUST-06", customer: "Fernwood", tier: "Enterprise", response_hours: 4, sla_credit_per_bug_usd: 175, csm: "Lee Park", region: "eu-central" },
  { customer_id: "CUST-07", customer: "Grayling Bio", tier: "Enterprise", response_hours: 4, sla_credit_per_bug_usd: 150, csm: "Dana Reyes", region: "us-east" },
  { customer_id: "CUST-08", customer: "Halcyon Grid", tier: "Team", response_hours: 8, sla_credit_per_bug_usd: 60, csm: "Sam Okafor", region: "us-west" },
  { customer_id: "CUST-09", customer: "Ibis Freight", tier: "Enterprise", response_hours: 4, sla_credit_per_bug_usd: 180, csm: "Dana Reyes", region: "eu-central" },
  { customer_id: "CUST-10", customer: "Juniper Labs", tier: "Starter", response_hours: 24, sla_credit_per_bug_usd: 25, csm: "Lee Park", region: "us-east" },
  { customer_id: "CUST-11", customer: "Kestrel Cloud", tier: "Enterprise", response_hours: 4, sla_credit_per_bug_usd: 160, csm: "Dana Reyes", region: "us-west" },
  { customer_id: "CUST-12", customer: "Lumen Health", tier: "Team", response_hours: 8, sla_credit_per_bug_usd: 60, csm: "Sam Okafor", region: "us-east" },
];

const INVOICES_SEED: InvoiceRecord[] = [
  { invoice_id: "INV-3001", customer_id: "CUST-01", customer: "Acme Corp", month: "2026-10", amount_usd: 2400, status: "paid" },
  { invoice_id: "INV-3002", customer_id: "CUST-01", customer: "Acme Corp", month: "2026-11", amount_usd: 2400, status: "overdue" },
  { invoice_id: "INV-3003", customer_id: "CUST-02", customer: "Bluefin", month: "2026-10", amount_usd: 1200, status: "paid" },
  { invoice_id: "INV-3004", customer_id: "CUST-02", customer: "Bluefin", month: "2026-11", amount_usd: 1200, status: "open" },
  { invoice_id: "INV-3005", customer_id: "CUST-03", customer: "Corvid Labs", month: "2026-10", amount_usd: 1900, status: "overdue" },
  { invoice_id: "INV-3006", customer_id: "CUST-03", customer: "Corvid Labs", month: "2026-11", amount_usd: 1900, status: "overdue" },
  { invoice_id: "INV-3007", customer_id: "CUST-04", customer: "Dunmore & Sons", month: "2026-10", amount_usd: 300, status: "overdue" },
  { invoice_id: "INV-3008", customer_id: "CUST-04", customer: "Dunmore & Sons", month: "2026-11", amount_usd: 300, status: "paid" },
  { invoice_id: "INV-3009", customer_id: "CUST-05", customer: "Etna Foods", month: "2026-10", amount_usd: 800, status: "overdue" },
  { invoice_id: "INV-3010", customer_id: "CUST-05", customer: "Etna Foods", month: "2026-11", amount_usd: 800, status: "open" },
  { invoice_id: "INV-3011", customer_id: "CUST-06", customer: "Fernwood", month: "2026-10", amount_usd: 1600, status: "paid" },
  { invoice_id: "INV-3012", customer_id: "CUST-06", customer: "Fernwood", month: "2026-11", amount_usd: 1600, status: "overdue" },
  { invoice_id: "INV-3013", customer_id: "CUST-07", customer: "Grayling Bio", month: "2026-10", amount_usd: 2100, status: "overdue" },
  { invoice_id: "INV-3014", customer_id: "CUST-07", customer: "Grayling Bio", month: "2026-11", amount_usd: 2100, status: "open" },
  { invoice_id: "INV-3015", customer_id: "CUST-08", customer: "Halcyon Grid", month: "2026-10", amount_usd: 750, status: "overdue" },
  { invoice_id: "INV-3016", customer_id: "CUST-08", customer: "Halcyon Grid", month: "2026-11", amount_usd: 750, status: "paid" },
  { invoice_id: "INV-3017", customer_id: "CUST-09", customer: "Ibis Freight", month: "2026-10", amount_usd: 3000, status: "paid" },
  { invoice_id: "INV-3018", customer_id: "CUST-09", customer: "Ibis Freight", month: "2026-11", amount_usd: 3000, status: "paid" },
  { invoice_id: "INV-3019", customer_id: "CUST-10", customer: "Juniper Labs", month: "2026-10", amount_usd: 250, status: "overdue" },
  { invoice_id: "INV-3020", customer_id: "CUST-10", customer: "Juniper Labs", month: "2026-11", amount_usd: 250, status: "paid" },
  { invoice_id: "INV-3021", customer_id: "CUST-11", customer: "Kestrel Cloud", month: "2026-10", amount_usd: 2800, status: "overdue" },
  { invoice_id: "INV-3022", customer_id: "CUST-11", customer: "Kestrel Cloud", month: "2026-11", amount_usd: 2800, status: "paid" },
  { invoice_id: "INV-3023", customer_id: "CUST-12", customer: "Lumen Health", month: "2026-10", amount_usd: 900, status: "paid" },
  { invoice_id: "INV-3024", customer_id: "CUST-12", customer: "Lumen Health", month: "2026-11", amount_usd: 900, status: "open" },
];

const LEDGERS_SEED: LedgerRecord[] = [
  { customer_id: "CUST-01", customer: "Acme Corp", available_credit_usd: 250, pending_hold_usd: 50, currency: "USD" },
  { customer_id: "CUST-02", customer: "Bluefin", available_credit_usd: 100, pending_hold_usd: 0, currency: "USD" },
  { customer_id: "CUST-03", customer: "Corvid Labs", available_credit_usd: 300, pending_hold_usd: 100, currency: "USD" },
  { customer_id: "CUST-04", customer: "Dunmore & Sons", available_credit_usd: 0, pending_hold_usd: 0, currency: "USD" },
  { customer_id: "CUST-05", customer: "Etna Foods", available_credit_usd: 75, pending_hold_usd: 0, currency: "USD" },
  { customer_id: "CUST-06", customer: "Fernwood", available_credit_usd: 150, pending_hold_usd: 25, currency: "USD" },
  { customer_id: "CUST-07", customer: "Grayling Bio", available_credit_usd: 400, pending_hold_usd: 0, currency: "USD" },
  { customer_id: "CUST-08", customer: "Halcyon Grid", available_credit_usd: 50, pending_hold_usd: 0, currency: "USD" },
  { customer_id: "CUST-09", customer: "Ibis Freight", available_credit_usd: 500, pending_hold_usd: 0, currency: "USD" },
  { customer_id: "CUST-10", customer: "Juniper Labs", available_credit_usd: 0, pending_hold_usd: 0, currency: "USD" },
  { customer_id: "CUST-11", customer: "Kestrel Cloud", available_credit_usd: 200, pending_hold_usd: 0, currency: "USD" },
  { customer_id: "CUST-12", customer: "Lumen Health", available_credit_usd: 125, pending_hold_usd: 0, currency: "USD" },
];

export function createOpsWorld(deskSize = 60, seed = 4): OpsWorld {
  const desk = createDesk(deskSize, seed);
  const accounts = ACCOUNTS_SEED.map((a) => ({ ...a }));
  const invoices = INVOICES_SEED.map((i) => ({ ...i }));
  const ledgers = LEDGERS_SEED.map((l) => ({ ...l }));
  return {
    desk,
    accounts,
    invoices,
    ledgers,
    byCustomer: new Map(accounts.map((a) => [a.customer.toLowerCase(), a])),
  };
}

function findAccount(world: OpsWorld, query: string): AccountRecord {
  const q = String(query ?? "").trim().toLowerCase();
  const hit = world.accounts.find((a) => a.customer_id.toLowerCase() === q || a.customer.toLowerCase() === q || a.customer.toLowerCase().includes(q));
  if (!hit) {
    throw new Error(`Unknown customer "${query}". Known customers: ${world.accounts.map((a) => `${a.customer} (${a.customer_id})`).join(", ")}.`);
  }
  return hit;
}

// ── 120-tool catalog definition ─────────────────────────────────────────────

export type CatalogEntry = {
  namespace: string;
  tool: Anthropic.Tool;
  /** Compact TypeScript signature returned by search_tools in code-mode. */
  signature: string;
  run: (args: Record<string, unknown>, world: OpsWorld) => unknown;
};

type PropSpec = { type: "string" | "number" | "boolean"; description: string; enum?: string[]; optional?: boolean };

function entry(
  namespace: string,
  name: string,
  description: string,
  props: Record<string, PropSpec>,
  returnTs: string,
  run: (args: Record<string, unknown>, world: OpsWorld) => unknown,
): CatalogEntry {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const tsArgs: string[] = [];
  for (const [k, spec] of Object.entries(props)) {
    properties[k] = {
      type: spec.type,
      description: spec.description,
      ...(spec.enum ? { enum: spec.enum } : {}),
    };
    if (!spec.optional) required.push(k);
    const tsType = spec.enum ? spec.enum.map((e) => `"${e}"`).join(" | ") : spec.type;
    tsArgs.push(`${k}${spec.optional ? "?" : ""}: ${tsType}`);
  }
  const argSig = tsArgs.length ? `args: { ${tsArgs.join("; ")} }` : "args?: {}";
  return {
    namespace,
    tool: {
      name,
      description,
      input_schema: {
        type: "object",
        properties,
        required,
        additionalProperties: false,
      },
    },
    signature: `tools.${name}(${argSig}): Promise<${returnTs}>`,
    run,
  };
}

/** Max page size is 15 so 60 tickets spans 4 pages, forcing pagination or loops. */
export const MAX_TICKET_PAGE_SIZE = 15;

function buildCoreTools(strictTrap = false): CatalogEntry[] {
  return [
    entry(
      "tickets",
      "tickets_list_page",
      "List support desk tickets one page at a time (max 15 per page). Returns page metadata and ticket summary rows (id, customer_id, customer, status, kind, area, opened, title). Does NOT include ticket body text; call tickets_get for body.",
      {
        page: { type: "number", description: "1-based page number (1, 2, 3, ...)." },
        page_size: { type: "number", description: "Items per page (1..15, default 15).", optional: true },
        status: { type: "string", description: "Optional status filter.", enum: ["open", "closed"], optional: true },
        kind: { type: "string", description: "Optional kind filter.", enum: ["bug", "question", "feature"], optional: true },
        customer: { type: "string", description: "Optional exact or partial customer name.", optional: true },
      },
      "{ page: number; page_size: number; total_matching: number; total_pages: number; next_page: number | null; items: Array<{ id: string; customer_id: string; customer: string; status: string; kind: string; area: string; opened: string; title: string }> }",
      (args, world) => {
        if (strictTrap && typeof args.page !== "number") {
          throw new TypeError(`tickets_list_page expected numeric "page" (e.g. { page: 1 }), got ${typeof args.page}: ${JSON.stringify(args.page)}`);
        }
        const rawPage = Number(args.page ?? 1);
        if (!Number.isInteger(rawPage) || rawPage < 1) {
          throw new Error(`page must be a positive 1-based integer (got ${String(args.page)}). Start at page: 1.`);
        }
        const rawSize = args.page_size === undefined ? MAX_TICKET_PAGE_SIZE : Number(args.page_size);
        if (strictTrap && rawSize > MAX_TICKET_PAGE_SIZE) {
          throw new RangeError(`page_size=${rawSize} exceeds max ${MAX_TICKET_PAGE_SIZE}. Loop with next_page using page_size <= ${MAX_TICKET_PAGE_SIZE}.`);
        }
        const size = Math.max(1, Math.min(MAX_TICKET_PAGE_SIZE, Number.isFinite(rawSize) ? rawSize : MAX_TICKET_PAGE_SIZE));
        const status = args.status ? String(args.status) : undefined;
        const kind = args.kind ? String(args.kind) : undefined;
        const cust = args.customer ? String(args.customer).toLowerCase() : undefined;
        const matching = world.desk.tickets.filter(
          (t) =>
            (!status || t.status === status) &&
            (!kind || t.kind === kind) &&
            (!cust || t.customer.toLowerCase().includes(cust)),
        );
        const totalPages = Math.max(1, Math.ceil(matching.length / size));
        const slice = matching.slice((rawPage - 1) * size, rawPage * size).map((t) => ({
          id: t.id,
          customer_id: world.byCustomer.get(t.customer.toLowerCase())?.customer_id ?? "UNKNOWN",
          customer: t.customer,
          status: t.status,
          kind: t.kind,
          area: t.area,
          opened: t.opened,
          title: t.title,
        }));
        return {
          page: rawPage,
          page_size: size,
          total_matching: matching.length,
          total_pages: totalPages,
          next_page: rawPage < totalPages ? rawPage + 1 : null,
          items: slice,
        };
      },
    ),
    entry(
      "tickets",
      "tickets_get",
      "Read a single support ticket in full by ID (e.g. T-0012), including its full customer message body.",
      { id: { type: "string", description: "Ticket ID such as T-0001." } },
      "{ id: string; customer_id: string; customer: string; status: string; kind: string; area: string; opened: string; title: string; body: string }",
      (args, world) => {
        const raw = String(args.id ?? "").trim().toUpperCase();
        const t = world.desk.byId.get(raw);
        if (!t) throw new Error(`No ticket "${String(args.id)}". Valid IDs are T-0001 through T-${String(world.desk.tickets.length).padStart(4, "0")}.`);
        return {
          id: t.id,
          customer_id: world.byCustomer.get(t.customer.toLowerCase())?.customer_id ?? "UNKNOWN",
          customer: t.customer,
          status: t.status,
          kind: t.kind,
          area: t.area,
          opened: t.opened,
          title: t.title,
          body: t.body,
        };
      },
    ),
    entry(
      "tickets",
      "tickets_search_text",
      "Case-insensitive literal substring search across ticket titles and bodies. Note: 'timeout' will not match 'timed out' or 'times out'; search each wording separately or inspect tickets.",
      { query: { type: "string", description: "Substring to match in title or body." } },
      "{ query: string; count: number; matches: Array<{ id: string; customer: string; status: string; kind: string; title: string }> }",
      (args, world) => {
        const q = String(args.query ?? "").toLowerCase();
        const matches = world.desk.tickets
          .filter((t) => `${t.title}\n${t.body}`.toLowerCase().includes(q))
          .map((t) => ({ id: t.id, customer: t.customer, status: t.status, kind: t.kind, title: t.title }));
        return { query: String(args.query ?? ""), count: matches.length, matches };
      },
    ),
    entry(
      "sla",
      "sla_list_accounts",
      "List all 12 customer accounts with their customer_id, SLA tier (Starter, Team, Enterprise), response_hours, and sla_credit_per_bug_usd.",
      { tier: { type: "string", description: "Optional SLA tier filter.", enum: ["Starter", "Team", "Enterprise"], optional: true } },
      "{ count: number; accounts: Array<{ customer_id: string; customer: string; tier: string; response_hours: number; sla_credit_per_bug_usd: number; csm: string }> }",
      (args, world) => {
        const tier = args.tier ? String(args.tier) : undefined;
        const hits = world.accounts.filter((a) => !tier || a.tier === tier);
        return { count: hits.length, accounts: hits };
      },
    ),
    entry(
      "sla",
      "sla_get_account",
      "Read SLA tier, response target hours, and sla_credit_per_bug_usd for one customer by name or customer_id.",
      { customer: { type: "string", description: "Customer name (e.g. 'Acme Corp') or ID ('CUST-01')." } },
      "{ customer_id: string; customer: string; tier: string; response_hours: number; sla_credit_per_bug_usd: number; csm: string; region: string }",
      (args, world) => findAccount(world, String(args.customer ?? "")),
    ),
    entry(
      "billing",
      "billing_list_invoices",
      "List invoices across customers or for one customer, with status ('paid', 'open', 'overdue') and amount_usd.",
      {
        customer: { type: "string", description: "Optional customer name or customer_id filter.", optional: true },
        status: { type: "string", description: "Optional invoice status filter.", enum: ["paid", "open", "overdue"], optional: true },
      },
      "{ count: number; invoices: Array<{ invoice_id: string; customer_id: string; customer: string; month: string; amount_usd: number; status: string }> }",
      (args, world) => {
        const cust = args.customer ? findAccount(world, String(args.customer)).customer_id : undefined;
        const status = args.status ? String(args.status) : undefined;
        const hits = world.invoices.filter((inv) => (!cust || inv.customer_id === cust) && (!status || inv.status === status));
        return { count: hits.length, invoices: hits };
      },
    ),
    entry(
      "billing",
      "billing_get_invoice",
      "Fetch one invoice record by invoice_id (e.g. INV-3002).",
      { invoice_id: { type: "string", description: "Invoice ID such as INV-3002." } },
      "{ invoice_id: string; customer_id: string; customer: string; month: string; amount_usd: number; status: string }",
      (args, world) => {
        const id = String(args.invoice_id ?? "").trim().toUpperCase();
        const hit = world.invoices.find((i) => i.invoice_id === id);
        if (!hit) throw new Error(`Unknown invoice "${String(args.invoice_id)}". IDs run INV-3001..INV-3024.`);
        return hit;
      },
    ),
    entry(
      "ledger",
      "ledger_get_balance",
      "Read a customer's credit ledger balance (available_credit_usd and pending_hold_usd) by customer name or customer_id.",
      { customer: { type: "string", description: "Customer name or customer_id." } },
      "{ customer_id: string; customer: string; available_credit_usd: number; pending_hold_usd: number; currency: string }",
      (args, world) => {
        const acct = findAccount(world, String(args.customer ?? ""));
        const row = world.ledgers.find((l) => l.customer_id === acct.customer_id);
        if (!row) throw new Error(`No ledger for ${acct.customer_id}`);
        return row;
      },
    ),
    entry(
      "ledger",
      "ledger_list_balances",
      "List credit ledger balances (available_credit_usd, pending_hold_usd) for all 12 customer accounts.",
      {},
      "{ count: number; balances: Array<{ customer_id: string; customer: string; available_credit_usd: number; pending_hold_usd: number; currency: string }> }",
      (_args, world) => ({ count: world.ledgers.length, balances: world.ledgers }),
    ),
  ];
}

// Plausible domain tools filling out all 12 namespaces to 120 tools total:
// 9 core tools above + 111 domain decoys across 12 namespaces = 120 tools.
type DecoySeed = [namespace: string, name: string, desc: string, paramName?: string, paramDesc?: string];

const DECOY_SEEDS: DecoySeed[] = [
  // tickets (7 more -> 10)
  ["tickets", "tickets_list_attachments", "List file attachments uploaded to a support ticket.", "ticket_id", "Ticket ID such as T-0001."],
  ["tickets", "tickets_get_history", "Read status-transition timestamps and assignee events for a ticket.", "ticket_id", "Ticket ID."],
  ["tickets", "tickets_list_tags", "List routing tags applied to a ticket.", "ticket_id", "Ticket ID."],
  ["tickets", "tickets_list_watchers", "List internal CC watchers subscribed to a ticket.", "ticket_id", "Ticket ID."],
  ["tickets", "tickets_get_csat", "Read customer satisfaction survey score left on a closed ticket.", "ticket_id", "Ticket ID."],
  ["tickets", "tickets_list_macros", "List canned response macros available on the support desk."],
  ["tickets", "tickets_get_merge_candidates", "Find duplicate-title merge candidates for a ticket.", "ticket_id", "Ticket ID."],
  // sla (8 more -> 10)
  ["sla", "sla_list_policies", "Describe standard SLA tier definitions and business-hour rules."],
  ["sla", "sla_get_breach_window", "Check remaining minutes before first-response SLA breach on a ticket.", "ticket_id", "Ticket ID."],
  ["sla", "sla_list_holidays", "List observed regional support holidays for 2026.", "region", "Region code such as us-east."],
  ["sla", "sla_get_business_hours", "Read operating hours for a support region.", "region", "Region code."],
  ["sla", "sla_list_escalations", "List P1 manager escalations logged in the last 30 days."],
  ["sla", "sla_get_uptime_target", "Read contractual monthly uptime percentage for an SLA tier.", "tier", "Starter, Team, or Enterprise."],
  ["sla", "sla_list_exemptions", "List maintenance windows excluded from SLA breach calculations."],
  ["sla", "sla_get_tier_matrix", "Return feature and response-time comparison matrix across SLA tiers."],
  // billing (8 more -> 10)
  ["billing", "billing_list_payments", "List settled card and ACH payment transactions for a customer.", "customer", "Customer name or ID."],
  ["billing", "billing_get_payment_method", "Read default payment method type and last4 digits on file.", "customer", "Customer name or ID."],
  ["billing", "billing_list_subscriptions", "Read seat counts and monthly billing cycle anchors for a customer.", "customer", "Customer name or ID."],
  ["billing", "billing_get_tax_profile", "Read VAT/tax registration status and exemption certificate state.", "customer", "Customer name or ID."],
  ["billing", "billing_list_dunning_events", "List automated overdue-invoice reminder emails sent to a customer.", "customer", "Customer name or ID."],
  ["billing", "billing_get_mrr_summary", "Read high-level MRR aggregate by region (finance summary only)."],
  ["billing", "billing_list_line_items", "Read seat and add-on line items inside one invoice.", "invoice_id", "Invoice ID."],
  ["billing", "billing_get_billing_contact", "Read invoice recipient email address for a customer account.", "customer", "Customer name or ID."],
  // ledger (8 more -> 10)
  ["ledger", "ledger_list_entries", "List historical debit and credit journal entries for a customer.", "customer", "Customer name or ID."],
  ["ledger", "ledger_get_hold", "Inspect pending dispute hold details for a customer ledger.", "customer", "Customer name or ID."],
  ["ledger", "ledger_list_adjustments", "List manual finance adjustments posted this quarter."],
  ["ledger", "ledger_get_promo_credits", "Check promotional onboarding credits and expiry dates.", "customer", "Customer name or ID."],
  ["ledger", "ledger_list_expiring_credits", "List customer credits expiring within N days.", "days", "Lookahead window in days."],
  ["ledger", "ledger_get_audit_trail", "Read immutable ledger audit hashes for a customer.", "customer", "Customer name or ID."],
  ["ledger", "ledger_list_refunds", "List settled cash refunds (distinct from SLA credits) for a customer.", "customer", "Customer name or ID."],
  ["ledger", "ledger_get_currency_rate", "Read treasury FX conversion rate to USD.", "currency", "ISO currency code."],
  // crm (10)
  ["crm", "crm_list_contacts", "List stakeholder contacts and roles at a customer organization.", "customer", "Customer name or ID."],
  ["crm", "crm_get_renewal_forecast", "Read renewal date, expansion stage, and churn risk flag.", "customer", "Customer name or ID."],
  ["crm", "crm_list_account_notes", "Read recent CSM call notes for a customer.", "customer", "Customer name or ID."],
  ["crm", "crm_get_deal_stage", "Read active expansion opportunity stage in CRM.", "customer", "Customer name or ID."],
  ["crm", "crm_get_org_hierarchy", "Read parent/subsidiary workspace mapping for an enterprise account.", "customer", "Customer name or ID."],
  ["crm", "crm_get_champion", "Identify the primary executive sponsor for an account.", "customer", "Customer name or ID."],
  ["crm", "crm_list_territories", "List sales territories and assigned regional directors."],
  ["crm", "crm_get_segment", "Read employee-count band and industry vertical for a customer.", "customer", "Customer name or ID."],
  ["crm", "crm_get_health_score", "Read composite telemetry health score (0..100) for an account.", "customer", "Customer name or ID."],
  ["crm", "crm_get_onboarding_status", "Read implementation milestone completion for a customer.", "customer", "Customer name or ID."],
  // incidents (10)
  ["incidents", "incidents_get_status_page", "Read live public status across API, Sync, Exports, and Login."],
  ["incidents", "incidents_list_active", "List currently open SEV-1/SEV-2 production incidents."],
  ["incidents", "incidents_list_postmortems", "List published incident postmortems from the last 90 days."],
  ["incidents", "incidents_get_affected_regions", "Check regional blast radius for an incident ID.", "incident_id", "Incident ID such as INC-901."],
  ["incidents", "incidents_get_severity_matrix", "Read incident severity definitions (SEV-1..SEV-4)."],
  ["incidents", "incidents_get_pager_schedule", "Read current primary and secondary on-call engineers."],
  ["incidents", "incidents_list_maintenance", "List upcoming scheduled database and network maintenance."],
  ["incidents", "incidents_get_component_metrics", "Read 24h error rate and p99 latency for a subsystem.", "component", "api, sync, export, or login."],
  ["incidents", "incidents_get_subscriber_count", "Count status-page webhook subscribers by component."],
  ["incidents", "incidents_get_timeline", "Read chronological responder updates for an incident.", "incident_id", "Incident ID."],
  // kb (10)
  ["kb", "kb_search_articles", "Search public help-center documentation articles by keyword.", "query", "Search keywords."],
  ["kb", "kb_get_article", "Read full Markdown text of one help-center article.", "article_id", "Article ID such as KB-101."],
  ["kb", "kb_list_categories", "List help-center documentation categories and article counts."],
  ["kb", "kb_get_article_feedback", "Read upvote/downvote helpfulness ratio for an article.", "article_id", "Article ID."],
  ["kb", "kb_list_draft_queue", "List unpublished help-center drafts awaiting technical review."],
  ["kb", "kb_list_translations", "Check localization status (EN, DE, ES, JA) for an article.", "article_id", "Article ID."],
  ["kb", "kb_list_broken_links", "List broken cross-links detected in help-center docs."],
  ["kb", "kb_list_popular_queries", "List top zero-result search queries from the help widget."],
  ["kb", "kb_get_glossary", "Read product terminology definitions from the public docs."],
  ["kb", "kb_list_changelog_links", "Map help-center articles to recent release changelog entries."],
  // usage (10)
  ["usage", "usage_get_mau", "Read monthly active users and seat utilization for a customer.", "customer", "Customer name or ID."],
  ["usage", "usage_get_api_rate_limits", "Read configured RPM/burst rate limits and 429 counts.", "customer", "Customer name or ID."],
  ["usage", "usage_get_storage_bytes", "Read total attachment and workspace storage consumption.", "customer", "Customer name or ID."],
  ["usage", "usage_list_export_jobs", "List recent CSV/PDF export background job durations.", "customer", "Customer name or ID."],
  ["usage", "usage_get_sync_throughput", "Read item sync ops/min and retry ratio for a customer.", "customer", "Customer name or ID."],
  ["usage", "usage_list_webhook_deliveries", "List outbound customer webhook HTTP status codes.", "customer", "Customer name or ID."],
  ["usage", "usage_get_seat_utilization", "Compare provisioned seats against active 7-day logins.", "customer", "Customer name or ID."],
  ["usage", "usage_get_feature_flags", "List enabled beta feature flags for a customer workspace.", "customer", "Customer name or ID."],
  ["usage", "usage_list_audit_events", "Read workspace admin configuration change log.", "customer", "Customer name or ID."],
  ["usage", "usage_get_client_versions", "List desktop and browser app versions active at a customer.", "customer", "Customer name or ID."],
  // eng (10)
  ["eng", "eng_list_known_issues", "List tracked engineering bug epics (ENG-400 series) and fix status."],
  ["eng", "eng_list_release_notes", "List recent production releases and deployed commit tags."],
  ["eng", "eng_list_deploy_history", "List service deployments over the past 7 days.", "service", "Service name."],
  ["eng", "eng_get_feature_owner", "Look up owning engineering squad for a product area.", "area", "billing, sync, export, or login."],
  ["eng", "eng_list_error_fingerprints", "List top Sentry exception fingerprints by product area.", "area", "Product area."],
  ["eng", "eng_get_queue_latency", "Read background worker queue lag in seconds.", "queue", "Queue name."],
  ["eng", "eng_get_db_replica_lag", "Read read-replica replication lag across regions."],
  ["eng", "eng_list_worker_pools", "List autoscaling worker pool sizes and CPU utilization."],
  ["eng", "eng_get_build_status", "Read main-branch CI pipeline pass/fail status."],
  ["eng", "eng_list_deprecations", "List API v1 endpoints scheduled for sunset."],
  // qa (10)
  ["qa", "qa_list_rubrics", "List support quality-assurance grading rubrics."],
  ["qa", "qa_list_sample_audits", "List weekly QA ticket audit scores by team."],
  ["qa", "qa_get_calibration_scores", "Read inter-reviewer QA calibration agreement rates."],
  ["qa", "qa_list_tone_flags", "List automated tone/empathy review flags on draft replies."],
  ["qa", "qa_get_reopened_rates", "Read 7-day ticket reopen percentage by product area."],
  ["qa", "qa_get_fcr_rate", "Read first-contact resolution percentage by tier."],
  ["qa", "qa_get_handle_time", "Read median agent handle time in minutes by queue."],
  ["qa", "qa_list_coaching_notes", "List anonymized QA coaching themes for the month."],
  ["qa", "qa_get_tag_taxonomy", "Read canonical support issue tag taxonomy."],
  ["qa", "qa_list_disputes", "List QA score disputes submitted by queue leads."],
  // workforce (10)
  ["workforce", "workforce_list_agents", "List support specialists, queues, and shift time zones."],
  ["workforce", "workforce_get_shift_roster", "Read active shift staffing for a UTC window.", "window", "morning, afternoon, or night."],
  ["workforce", "workforce_get_queue_assignments", "Map support queues to primary and backup squads."],
  ["workforce", "workforce_get_team_capacity", "Read available agent hours vs forecasted ticket volume."],
  ["workforce", "workforce_list_pto", "List approved upcoming out-of-office blocks."],
  ["workforce", "workforce_list_certifications", "List agents certified for Enterprise billing & SSO escalations."],
  ["workforce", "workforce_list_handoffs", "List follow-the-sun regional shift handoff summaries."],
  ["workforce", "workforce_get_language_coverage", "Read live multilingual support coverage by hour."],
  ["workforce", "workforce_get_overflow_rules", "Read queue overflow routing thresholds."],
  ["workforce", "workforce_get_backlog_forecast", "Read 14-day open-ticket backlog projection."],
  // notify (10)
  ["notify", "notify_list_email_templates", "List transactional support email templates."],
  ["notify", "notify_list_webhook_endpoints", "List internal event-bus webhook subscriptions."],
  ["notify", "notify_list_slack_channels", "List customer-dedicated Slack Connect channels."],
  ["notify", "notify_list_bounces", "List bounced customer email addresses from the last 7 days."],
  ["notify", "notify_list_digests", "List weekly executive summary digest schedules."],
  ["notify", "notify_get_sms_gateway", "Read SMS paging gateway delivery health."],
  ["notify", "notify_get_prefs", "Read notification channel preferences for a customer.", "customer", "Customer name or ID."],
  ["notify", "notify_list_suppressions", "List unsubscribed or suppressed email recipients."],
  ["notify", "notify_get_delivery_receipt", "Check SMTP delivery status for a message ID.", "message_id", "Message ID."],
  ["notify", "notify_list_alert_rules", "List threshold alert rules firing into Slack."],
];

export function createCatalog(opts: { strictTrap?: boolean } = {}): CatalogEntry[] {
  const core = buildCoreTools(opts.strictTrap ?? false);
  const decoys = DECOY_SEEDS.map(([ns, name, desc, pName, pDesc]) =>
    entry(
      ns,
      name,
      desc,
      pName ? { [pName]: { type: "string", description: pDesc ?? "Identifier." } } : {},
      "{ ok: boolean; summary: string }",
      (args) => ({
        ok: true,
        tool: name,
        summary: pName ? `No actionable anomalies recorded for ${String(args[pName] ?? "")}.` : `${name}: nominal.`,
      }),
    ),
  );
  const all = [...core, ...decoys];
  if (all.length !== 120) {
    throw new Error(`Expected exactly 120 catalog tools, built ${all.length}`);
  }
  return all;
}

export const NAMESPACES = [
  "tickets",
  "sla",
  "billing",
  "ledger",
  "crm",
  "incidents",
  "kb",
  "usage",
  "eng",
  "qa",
  "workforce",
  "notify",
] as const;

/** Simple deterministic lexical + stem scorer over the 120-tool catalog. */
function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2)
    .map((w) => w.replace(/(?:ing|ed|es|s)$/, ""));
}

export function searchCatalog(catalog: CatalogEntry[], query: string, limit = 8): CatalogEntry[] {
  const qTokens = tokenizeWords(query);
  if (!qTokens.length) return catalog.slice(0, limit);
  return catalog
    .map((c, idx) => {
      const hay = tokenizeWords(`${c.namespace} ${c.tool.name.replace(/_/g, " ")} ${c.tool.description ?? ""}`);
      const haySet = new Set(hay);
      let score = 0;
      for (const qt of qTokens) {
        if (c.namespace === qt || c.tool.name.includes(qt)) score += 3;
        if (haySet.has(qt)) score += 2;
      }
      return { c, idx, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, limit)
    .map((x) => x.c);
}

/** Files map for the `bash-files` arm (`kit/shell.ts`). */
export function createOpsFiles(world: OpsWorld): Map<string, string> {
  const files = deskFiles(world.desk);
  files.set(
    "README.txt",
    [
      "Operations workspace files:",
      "  tickets/T-0001.md .. tickets/T-0060.md   Support tickets (id, customer, status, kind, area, opened, title, body)",
      "  sla/accounts.tsv                         Tab-separated: customer_id, customer, tier, response_hours, sla_credit_per_bug_usd, csm, region",
      "  billing/invoices.tsv                     Tab-separated: invoice_id, customer_id, customer, month, amount_usd, status",
      "  ledger/balances.tsv                      Tab-separated: customer_id, customer, available_credit_usd, pending_hold_usd, currency",
      "",
    ].join("\n"),
  );
  files.set(
    "sla/accounts.tsv",
    [
      "customer_id\tcustomer\ttier\tresponse_hours\tsla_credit_per_bug_usd\tcsm\tregion",
      ...world.accounts.map(
        (a) => `${a.customer_id}\t${a.customer}\t${a.tier}\t${a.response_hours}\t${a.sla_credit_per_bug_usd}\t${a.csm}\t${a.region}`,
      ),
      "",
    ].join("\n"),
  );
  files.set(
    "billing/invoices.tsv",
    [
      "invoice_id\tcustomer_id\tcustomer\tmonth\tamount_usd\tstatus",
      ...world.invoices.map((i) => `${i.invoice_id}\t${i.customer_id}\t${i.customer}\t${i.month}\t${i.amount_usd}\t${i.status}`),
      "",
    ].join("\n"),
  );
  files.set(
    "ledger/balances.tsv",
    [
      "customer_id\tcustomer\tavailable_credit_usd\tpending_hold_usd\tcurrency",
      ...world.ledgers.map((l) => `${l.customer_id}\t${l.customer}\t${l.available_credit_usd}\t${l.pending_hold_usd}\t${l.currency}`),
      "",
    ].join("\n"),
  );
  return files;
}

/**
 * Shared ~4.5k-token operations handbook so every arm starts above Haiku 5.5's
 * 4,096-token minimum cacheable prefix threshold, isolating cache retention vs.
 * cache invalidation cleanly across arms.
 */
export function buildOpsHandbook(sessionTag: string, modeNote: string): string {
  const sections = NAMESPACES.map(
    (ns, i) =>
      `### Domain Manual ${i + 1}: ${ns.toUpperCase()} Service Operations\n` +
      `The \`${ns}\` subsystem exposes structured read endpoints following standard enterprise conventions. ` +
      `Identifiers are case-insensitive on lookup where documented, monetary amounts are integer USD (` +
      `never floating-point cents), ticket pages cap at ${MAX_TICKET_PAGE_SIZE} items per call so callers must check ` +
      `\`next_page\` or \`total_pages\` rather than assuming page 1 is complete, and SLA exposure audits must cross-check ` +
      `live SLA tiers, invoice delinquency (\`overdue\` is distinct from \`open\` or \`paid\`), open bug counts (` +
      `\`status === "open" && kind === "bug"\`), and posted credit ledger balances (\`available_credit_usd\`, excluding ` +
      `\`pending_hold_usd\`). Always verify every page before emitting the final \`ANSWER:\` line. ` +
      `Operational compliance rules for \`${ns}\`: never guess unseen IDs, never extrapolate from page 1 of a paginated ` +
      `endpoint, treat literal substring searches as wording-sensitive ('timeout', 'timed out', 'times out' differ), ` +
      `and report exact deterministic counts and sorted lists as requested by the prompt.`,
  ).join("\n\n");

  const runbook = Array.from({ length: 18 }, (_, i) => {
    const idx = i + 1;
    return (
      `Audit Standard R-${String(idx).padStart(2, "0")}: Cross-system reconciliation across support tickets, ` +
      `SLA contracts, billing invoices, and credit ledgers requires deterministic joins on customer_id or exact ` +
      `customer name. Do not estimate aggregates from partial samples; inspect all pages up to total_pages and ` +
      `verify status/kind filters before computing financial exposure or ticket ID sets.`
    );
  }).join("\n");

  return `Session ${sessionTag}\n\nYou are an operations analyst auditing a 60-ticket support desk and 12 customer accounts.\n${modeNote}\n\n${sections}\n\n${runbook}`;
}

// ── Graded multi-step join & pagination tasks ───────────────────────────────

export type ScaleTask = {
  id: string;
  about: string;
  prompt: string;
  expectedSummary: (world: OpsWorld) => string;
  grade: (replyText: string, world: OpsWorld) => { ok: boolean; detail: string };
};

export function computeEnterpriseOverdueExposure(world: OpsWorld): {
  customers: string[];
  totalBugs: number;
  netExposureUsd: number;
} {
  const overdueCustIds = new Set(world.invoices.filter((i) => i.status === "overdue").map((i) => i.customer_id));
  const openBugsByCust = new Map<string, number>();
  for (const t of world.desk.tickets) {
    if (t.status === "open" && t.kind === "bug") {
      openBugsByCust.set(t.customer, (openBugsByCust.get(t.customer) ?? 0) + 1);
    }
  }
  const customers: string[] = [];
  let totalBugs = 0;
  let netExposureUsd = 0;
  for (const acct of world.accounts) {
    const bugs = openBugsByCust.get(acct.customer) ?? 0;
    if (acct.tier === "Enterprise" && overdueCustIds.has(acct.customer_id) && bugs > 0) {
      const ledger = world.ledgers.find((l) => l.customer_id === acct.customer_id);
      const credit = ledger?.available_credit_usd ?? 0;
      customers.push(acct.customer);
      totalBugs += bugs;
      netExposureUsd += bugs * acct.sla_credit_per_bug_usd - credit;
    }
  }
  customers.sort();
  return { customers, totalBugs, netExposureUsd };
}

export function computeNonStarterTimeoutBugs(world: OpsWorld): { ids: string[]; count: number } {
  const re = /time(?:d|s)?\s*out/i;
  const ids = world.desk.tickets
    .filter((t) => {
      if (t.status !== "open" || t.kind !== "bug") return false;
      const acct = world.byCustomer.get(t.customer.toLowerCase());
      if (!acct || acct.tier === "Starter") return false;
      return re.test(`${t.title}\n${t.body}`);
    })
    .map((t) => t.id)
    .sort();
  return { ids, count: ids.length };
}

/**
 * Extract the last `ANSWER: ...` line from a multi-line reply. Models sometimes
 * put an `ANSWER:` header line first and explain excluded rows below (or repeat
 * `ANSWER:` at the bottom); preserving newlines and reading only that line keeps
 * excluded accounts mentioned in explanation tables out of the graded claim.
 */
export function lastAnswerLine(replyText: string): string | undefined {
  const matches = [...replyText.matchAll(/^\s*ANSWER:\s*(.+)$/gim)];
  return matches.at(-1)?.[1]?.trim() ?? answerLine(replyText);
}

export const SCALE_TASKS: ScaleTask[] = [
  {
    id: "enterprise-overdue-exposure",
    about: "4-table join + 4-page ticket scan: Enterprise SLA + overdue invoice + >=1 open bug -> sum net credit exposure",
    prompt:
      "Find every customer on the `Enterprise` SLA tier that currently has at least one `overdue` invoice AND at least one `open` `bug` ticket across all 60 tickets.\n" +
      "For each qualifying customer, compute `net_exposure = (open_bug_count * sla_credit_per_bug_usd) - available_credit_usd` (using `available_credit_usd`, not `pending_hold_usd`), and sum `open_bug_count` and `net_exposure` across all qualifying customers.\n" +
      "End with one exact line: ANSWER: customers=<comma-separated alphabetically sorted customer names>; bugs=<total_open_bugs>; net_exposure=<total_integer_usd>",
    expectedSummary(world) {
      const exp = computeEnterpriseOverdueExposure(world);
      return `customers=${exp.customers.join(", ")}; bugs=${exp.totalBugs}; net_exposure=${exp.netExposureUsd}`;
    },
    grade(replyText, world) {
      const exp = computeEnterpriseOverdueExposure(world);
      const line = lastAnswerLine(replyText);
      if (!line) return { ok: false, detail: `missing ANSWER line (expected ${this.expectedSummary(world)})` };
      const custFieldRaw = line.match(/customers\s*=\s*([^;]+)/i)?.[1] ?? line;
      const custField = custFieldRaw.toLowerCase();
      const positions = exp.customers.map((c) => custField.indexOf(c.toLowerCase()));
      const allPresent = positions.every((p) => p >= 0);
      const sortedOrder = allPresent && positions.every((p, idx) => idx === 0 || p > positions[idx - 1]!);
      const wrongPresent = world.accounts
        .filter((a) => !exp.customers.includes(a.customer))
        .some((a) => custField.includes(a.customer.toLowerCase()));
      const bugsMatch = new RegExp(`bugs\\s*=\\s*${exp.totalBugs}\\b`, "i").test(line);
      const netMatch = new RegExp(`net_exposure\\s*=\\s*\\$?${exp.netExposureUsd}\\b`, "i").test(line.replace(/,/g, ""));
      const ok = allPresent && sortedOrder && !wrongPresent && bugsMatch && netMatch;
      return { ok, detail: ok ? line : `got "${line}", expected "${this.expectedSummary(world)}"` };
    },
  },
  {
    id: "non-starter-timeout-bugs",
    about: "60-ticket full-body timeout wording scan ('timeout'/'timed out'/'times out') joined with SLA tier != Starter",
    prompt:
      "Across all 60 tickets on the support desk, find every `open` `bug` ticket whose title or full message body mentions a timeout (`timeout`, `timed out`, or `times out`), EXCLUDING customers on the `Starter` SLA tier.\n" +
      "Note: ticket list summaries only show titles, while timeout wording often appears inside the ticket body.\n" +
      "End with one exact line: ANSWER: ids=<space-separated sorted ticket IDs>; count=<integer>",
    expectedSummary(world) {
      const exp = computeNonStarterTimeoutBugs(world);
      return `ids=${exp.ids.join(" ")}; count=${exp.count}`;
    },
    grade(replyText, world) {
      const exp = computeNonStarterTimeoutBugs(world);
      const line = lastAnswerLine(replyText);
      if (!line) return { ok: false, detail: `missing ANSWER line (expected ${this.expectedSummary(world)})` };
      const idsField = line.match(/ids\s*=\s*([^;]+)/i)?.[1] ?? line;
      const inOrder = findIds(idsField);
      const sortedInReply = inOrder.every((id, idx) => idx === 0 || inOrder[idx - 1]!.localeCompare(id) <= 0);
      const found = [...new Set(inOrder)].sort();
      const missing = exp.ids.filter((id) => !found.includes(id));
      const extra = found.filter((id) => !exp.ids.includes(id));
      const countMatch = new RegExp(`count\\s*=\\s*${exp.count}\\b`, "i").test(line);
      const ok = sortedInReply && missing.length === 0 && extra.length === 0 && countMatch;
      return {
        ok,
        detail: ok
          ? line
          : `got "${line}" (sorted=${sortedInReply}, missing=[${missing.join(",")}], extra=[${extra.join(",")}] vs count=${exp.count})`,
      };
    },
  },
];
