// 11a's 120-tool operations catalog across 12 namespaces: 9 working tools over
// the ops world (ops-world.ts) and 111 decoys (decoy-tools.ts), plus
// searchCatalog behind search_tools. a-scale-delivery.ts lists the five arms
// that deliver it. Walls step 4e split this file; the code is unchanged.
//
// Note on Anthropic strict limits: at most 20 tools per request may set
// `strict: true`, so the 120 catalog tools omit `strict` so upfront-120 and
// dynamic-bind-120 send the exact same tool objects without API rejection.
import type Anthropic from "@anthropic-ai/sdk";
import { DECOY_SEEDS } from "./decoy-tools.ts";
import { findAccount, type OpsWorld } from "./ops-world.ts";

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
