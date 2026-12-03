// The bash-files arm's view of the ops world: tickets as Markdown and the
// tables as TSV, for kit/shell.ts, plus the handbook each arm's system prompt
// starts from. Split out of catalog.ts in walls step 4e; the code is unchanged.
import { deskFiles } from "../../envs/desk/desk.ts";
import { MAX_TICKET_PAGE_SIZE, NAMESPACES } from "./catalog.ts";
import type { OpsWorld } from "./ops-world.ts";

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
