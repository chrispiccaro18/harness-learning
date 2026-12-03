// 11a and 11b's ops world: accounts, invoices and ledgers joined to the support
// desk's tickets (createDesk(60, 4)), and the two graded multi-step tasks,
// whose answer keys are computed from the world. Split out of catalog.ts in
// walls step 4e; the code is unchanged.
import { answerLine, createDesk, type Desk, findIds } from "../../envs/desk/desk.ts";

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

export function findAccount(world: OpsWorld, query: string): AccountRecord {
  const q = String(query ?? "").trim().toLowerCase();
  const hit = world.accounts.find((a) => a.customer_id.toLowerCase() === q || a.customer.toLowerCase() === q || a.customer.toLowerCase().includes(q));
  if (!hit) {
    throw new Error(`Unknown customer "${query}". Known customers: ${world.accounts.map((a) => `${a.customer} (${a.customer_id})`).join(", ")}.`);
  }
  return hit;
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
