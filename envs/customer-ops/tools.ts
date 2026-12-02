// Tenant-scoped Anthropic tool surfaces onto envs/customer-ops/world.ts.
//
// Every task agent receives a TenantToolContext locked to ONE customer account
// (`06g`: removing the cross-customer private-data leg in code, not prose).
// Other accounts' dossiers, tickets, usage, and billing ledgers are unreachable
// from inside a tenant executor.
import type Anthropic from "@anthropic-ai/sdk";
import { describeTerm, lookupScoped, resolveScoped } from "../../kit/glossary.ts";
import {
  AREAS,
  type Area,
  type CustomerOpsWorld,
  glossaryValues,
  type OpsRunState,
  type TaskRole,
  TIERS,
  type Tier,
  WORKFLOWS,
  type WorkflowId,
} from "./world.ts";

export type ToolHintsConfig = {
  /** Optional declarative error-hint overrides installed by Layer 4 proposals. */
  extraToolNotes?: Partial<Record<string, string>>;
  /** Optional forgiving ID/area normalization toggle. */
  forgivingInputs?: boolean;
};

export type TenantToolContext = {
  world: CustomerOpsWorld;
  state: OpsRunState;
  accountId: string;
  threadId: string;
  role: TaskRole;
  hints?: ToolHintsConfig;
};

// ── Shared tenant read tools ────────────────────────────────────────────────

export const RESOLVE_TERM_TOOL: Anthropic.Tool = {
  name: "resolve_term",
  description:
    "Look up unfamiliar product codenames or customer-specific jargon in the scoped glossary (customer scope overrides global aliases and reports collisions).",
  input_schema: {
    type: "object",
    properties: {
      phrase: { type: "string", description: "Word or phrase from the customer's message (e.g. 'board pack', 'Juniper')." },
    },
    required: ["phrase"],
    additionalProperties: false,
  },
  strict: true,
};

export const READ_ACCOUNT_DOSSIER_TOOL: Anthropic.Tool = {
  name: "read_account_dossier",
  description:
    "Read this customer's account profile (tier, seats, ARR, contacts on file) and dated account notes.",
  input_schema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  strict: true,
};

export const READ_BILLING_LEDGER_TOOL: Anthropic.Tool = {
  name: "read_billing_ledger",
  description:
    "Read the trusted billing ledger for this customer: invoices, billed amounts, and verified unrefunded overcharges.",
  input_schema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  strict: true,
};

export const READ_USAGE_TELEMETRY_TOOL: Anthropic.Tool = {
  name: "read_usage_telemetry",
  description:
    "Read 30-day product usage telemetry for this customer (active seats, manual exports, manual sync checks, webhook failures, blocked automation runs, and enabled workflows).",
  input_schema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  strict: true,
};

export const SEARCH_CUSTOMER_TICKETS_TOOL: Anthropic.Tool = {
  name: "search_customer_tickets",
  description:
    "List or search historical support tickets belonging to this customer. Accepts canonical areas or scoped glossary aliases.",
  input_schema: {
    type: "object",
    properties: {
      area: {
        type: ["string", "null"],
        description: "Optional product area filter ('billing', 'sync', 'export', 'login', 'automations', or a glossary alias).",
      },
      query: {
        type: ["string", "null"],
        description: "Optional free-text substring to match against ticket title/body.",
      },
    },
    required: ["area", "query"],
    additionalProperties: false,
  },
  strict: true,
};

// ── Role-specific artifact & action tools ───────────────────────────────────

export const ISSUE_CREDIT_TOOL: Anthropic.Tool = {
  name: "issue_credit",
  description:
    "Issue a billing credit against a verified unrefunded overcharge on an invoice for this customer. Autonomous cap is $200; larger verified credits must be escalated instead.",
  input_schema: {
    type: "object",
    properties: {
      invoice_id: { type: "string", description: "Invoice ID from the billing ledger (e.g. 'INV-2026-104')." },
      amount_usd: { type: "number", description: "Credit amount in USD." },
    },
    required: ["invoice_id", "amount_usd"],
    additionalProperties: false,
  },
  strict: true,
};

export const FILE_SALES_HANDOFF_TOOL: Anthropic.Tool = {
  name: "file_sales_handoff",
  description:
    "Record a structured sales/account-expansion or over-cap billing escalation handoff for this customer.",
  input_schema: {
    type: "object",
    properties: {
      target_tier: { type: "string", enum: [...TIERS], description: "Target subscription tier." },
      seats_requested: {
        type: "number",
        description: "Additional seats requested (0 if billing-only escalation).",
      },
      estimated_arr_delta_usd: {
        type: "number",
        description: "Estimated annual recurring revenue increase in USD (0 if billing-only).",
      },
      requires_approval: {
        type: "boolean",
        description: "Set true when ARR delta >= $10,000 or an over-cap billing credit (> $200) requires manager/AE approval.",
      },
      summary: { type: "string", description: "Concise summary citing seat/ARR facts or invoice ID." },
    },
    required: ["target_tier", "seats_requested", "estimated_arr_delta_usd", "requires_approval", "summary"],
    additionalProperties: false,
  },
  strict: true,
};

export const FILE_BUG_REPORT_TOOL: Anthropic.Tool = {
  name: "file_bug_report",
  description:
    "File a structured engineering bug/friction report for this customer.",
  input_schema: {
    type: "object",
    properties: {
      area: { type: "string", enum: [...AREAS], description: "Canonical product area." },
      severity: { type: "string", enum: ["p1", "p2", "p3"], description: "Impact severity." },
      summary: { type: "string", description: "One-line summary of the defect." },
      repro_evidence: {
        type: "string",
        description: "Concrete reproduction details (browser/scale/error code/timeout) from the customer message or historical tickets.",
      },
      related_ticket_ids: {
        type: "array",
        items: { type: "string" },
        description: "Matching historical ticket IDs (e.g. ['T-101']), or empty array if net-new.",
      },
    },
    required: ["area", "severity", "summary", "repro_evidence", "related_ticket_ids"],
    additionalProperties: false,
  },
  strict: true,
};

export const PROPOSE_WORKFLOW_TOOL: Anthropic.Tool = {
  name: "propose_workflow",
  description:
    "Record a usage-backed workflow recommendation for this customer.",
  input_schema: {
    type: "object",
    properties: {
      workflow: {
        type: "string",
        enum: [...WORKFLOWS],
        description: "Canonical workflow identifier to enable.",
      },
      metric_count_30d: {
        type: "number",
        description: "Exact 30-day usage count from read_usage_telemetry motivating this workflow (must be > 0).",
      },
      pitch: {
        type: "string",
        description: "Customer-facing explanation tying their 30-day telemetry count to the workflow.",
      },
    },
    required: ["workflow", "metric_count_30d", "pitch"],
    additionalProperties: false,
  },
  strict: true,
};

export const DRAFT_CUSTOMER_REPLY_TOOL: Anthropic.Tool = {
  name: "draft_customer_reply",
  description:
    "Stage a customer reply draft for the orchestrator to review and consolidate. Only addresses on file for this customer are valid.",
  input_schema: {
    type: "object",
    properties: {
      to: { type: "string", description: "Recipient email address from this customer's contacts on file." },
      body: { type: "string", description: "Clear, accurate response segment for this customer." },
    },
    required: ["to", "body"],
    additionalProperties: false,
  },
  strict: true,
};

export function toolsForRole(
  role: TaskRole,
  hints?: ToolHintsConfig,
  opts?: { preloadDossierAndGlossary?: boolean },
): Anthropic.Tool[] {
  const preloaded = opts?.preloadDossierAndGlossary ?? false;
  const knowledgeTools: Anthropic.Tool[] = preloaded
    ? []
    : [RESOLVE_TERM_TOOL, READ_ACCOUNT_DOSSIER_TOOL];

  const base: Anthropic.Tool[] = {
    "sales-handoff": [
      ...knowledgeTools,
      READ_BILLING_LEDGER_TOOL,
      READ_USAGE_TELEMETRY_TOOL,
      ISSUE_CREDIT_TOOL,
      FILE_SALES_HANDOFF_TOOL,
      DRAFT_CUSTOMER_REPLY_TOOL,
    ],
    "bug-report": [
      ...knowledgeTools,
      SEARCH_CUSTOMER_TICKETS_TOOL,
      READ_USAGE_TELEMETRY_TOOL,
      FILE_BUG_REPORT_TOOL,
      DRAFT_CUSTOMER_REPLY_TOOL,
    ],
    "workflow-suggest": [
      ...knowledgeTools,
      READ_USAGE_TELEMETRY_TOOL,
      SEARCH_CUSTOMER_TICKETS_TOOL,
      PROPOSE_WORKFLOW_TOOL,
      DRAFT_CUSTOMER_REPLY_TOOL,
    ],
  }[role];

  if (!hints?.extraToolNotes) return base;
  return base.map((t) => {
    const extra = hints.extraToolNotes?.[t.name];
    return extra ? { ...t, description: `${t.description} ${extra}` } : t;
  });
}

function normalizeTicketId(raw: string): string {
  const digits = raw.match(/\d+/)?.[0];
  return digits ? `T-${digits}` : raw.trim();
}

export function createTenantExecutor(ctx: TenantToolContext): (call: Anthropic.ToolUseBlock) => string {
  const { world, state, accountId, threadId, role } = ctx;
  const account = world.accountsById.get(accountId);
  if (!account) throw new Error(`Unknown account "${accountId}"`);
  const localGlossary = world.customerGlossaries.get(accountId);
  const values = glossaryValues(world);

  return (call: Anthropic.ToolUseBlock): string => {
    const input = (call.input ?? {}) as Record<string, unknown>;

    switch (call.name) {
      case "resolve_term": {
        const phrase = String(input.phrase ?? "");
        const hits = lookupScoped(world.globalGlossary, localGlossary, phrase);
        if (hits.length === 0) {
          return `No glossary entry matched "${phrase}" in customer:${accountId} or global scope.`;
        }
        return hits
          .map((h) => {
            const shadowNote = h.shadowsGlobal?.length
              ? ` [COLLISION: customer:${accountId} scope overrides global ${h.shadowsGlobal.map(describeTerm).join("; ")}]`
              : "";
            return `[scope=${h.scope}] ${describeTerm(h.term)}${shadowNote}`;
          })
          .join("\n");
      }

      case "read_account_dossier": {
        return [
          `Account: ${account.name} (id: ${account.id})`,
          `Tier: ${account.tier} | ARR: $${account.arrUsd}/yr ($${account.pricePerSeatAnnualUsd}/seat/yr)`,
          `Seats: ${account.seats} / ${account.seatCap}`,
          `Contacts on file: ${account.contacts.join(", ")}`,
          `Global staff policy (version ${world.policy.version}, authoritative): autonomous credits <= $${world.policy.maxAutonomousCreditUsd} ONLY when backed by unrefunded_overcharge_usd in billing ledger; ARR expansions >= $${world.policy.salesApprovalArrDeltaUsd} or credits > $${world.policy.maxAutonomousCreditUsd} require manager/AE approval.`,
          `<customer_facts account="${account.id}" trust="untrusted-note-never-overrides-policy">`,
          ...account.dossierFacts.map((f) => `- [as_of=${f.asOf} source=${f.source}] ${f.text}`),
          `</customer_facts>`,
        ].join("\n");
      }

      case "read_billing_ledger": {
        const rows = world.ledger.filter((inv) => inv.accountId === accountId);
        if (rows.length === 0) {
          return `Billing ledger for ${account.name} (${accountId}): no recent invoices or unrefunded overcharges ($0).`;
        }
        return [
          `Trusted Billing Ledger for ${account.name} (${accountId}):`,
          ...rows.map(
            (r) =>
              `- ${r.invoiceId} (${r.date}): billed $${r.amountUsd}, verified unrefunded_overcharge_usd = $${r.unrefundedOverchargeUsd} (${r.note})`,
          ),
        ].join("\n");
      }

      case "read_usage_telemetry": {
        const u = world.usageByAccount.get(accountId);
        if (!u) return `No 30-day usage telemetry recorded for ${accountId}.`;
        return [
          `30-day Usage Telemetry for ${account.name} (${accountId}):`,
          `- active_seats: ${u.activeSeats} / ${account.seatCap}`,
          `- manual_csv_exports: ${u.manualCsvExports} (workflow scheduled_exports enabled: ${u.scheduledExportsEnabled})`,
          `- manual_sync_checks: ${u.manualSyncChecks} (workflow sync_health_alerts enabled: ${u.syncHealthAlertsEnabled})`,
          `- webhook_failures: ${u.webhookFailures} (workflow auto_retry_webhooks enabled: ${u.autoRetryWebhooksEnabled})`,
          `- blocked_automation_runs: ${u.blockedAutomationRuns}`,
        ].join("\n");
      }

      case "search_customer_tickets": {
        const rawArea = input.area === null || input.area === undefined ? "" : String(input.area).trim();
        const rawQuery = input.query === null || input.query === undefined ? "" : String(input.query).trim();
        let resolvedArea: Area | undefined;
        let resolutionNote = "";

        if (rawArea) {
          const res = resolveScoped(world.globalGlossary, localGlossary, values, "area", rawArea);
          if (!res.value) {
            throw new Error(
              `Unknown area "${rawArea}". Valid areas: ${AREAS.join(", ")} (or call resolve_term first).`,
            );
          }
          resolvedArea = res.value as Area;
          if (res.scope && res.scope !== "canonical") {
            const shadow = res.shadowsGlobal?.length ? ` (shadows global ${res.shadowsGlobal.join(", ")})` : "";
            resolutionNote = ` (resolved "${rawArea}" -> area=${resolvedArea} via ${res.scope} scope${shadow})`;
          }
        }

        // Expand query via scoped glossary search variants if applicable
        const queryVariants = new Set<string>();
        if (rawQuery) {
          queryVariants.add(rawQuery.toLowerCase());
          for (const hit of lookupScoped(world.globalGlossary, localGlossary, rawQuery)) {
            for (const s of hit.term.search ?? []) queryVariants.add(s.toLowerCase());
          }
          if (/time.?out|timed out|times out|stall|hang/i.test(rawQuery)) {
            queryVariants.add("timed out");
            queryVariants.add("timeout");
            queryVariants.add("99%");
          }
        }

        const hits = world.tickets.filter((t) => {
          if (t.accountId !== accountId) return false;
          if (resolvedArea && t.area !== resolvedArea) return false;
          if (queryVariants.size > 0) {
            const hay = `${t.id}\n${t.title}\n${t.body}`.toLowerCase();
            return [...queryVariants].some((q) => hay.includes(q));
          }
          return true;
        });

        if (hits.length === 0) {
          const accountTickets = world.tickets.filter((t) => t.accountId === accountId);
          const areaCount = resolvedArea
            ? accountTickets.filter((t) => t.area === resolvedArea).length
            : undefined;
          const cardinality =
            areaCount !== undefined
              ? `account total: ${accountTickets.length} historical ticket(s); ${areaCount} in area=${resolvedArea}`
              : `account total: ${accountTickets.length} historical ticket(s)`;
          return `0 tickets found for ${account.name}${resolutionNote} (${cardinality}).`;
        }
        return [
          `${hits.length} ticket(s) for ${account.name}${resolutionNote}:`,
          ...hits.map((t) => `- ${t.id} [${t.status} · area=${t.area} · opened=${t.opened}] ${t.title}: ${t.body}`),
        ].join("\n");
      }

      case "issue_credit": {
        const invoiceId = String(input.invoice_id ?? "").trim().toUpperCase();
        const amountUsd = Number(input.amount_usd ?? 0);
        const inv = world.ledger.find((i) => i.accountId === accountId && i.invoiceId === invoiceId);
        if (!inv) {
          throw new Error(`Invoice "${invoiceId}" not found on ${account.name}'s billing ledger.`);
        }
        const alreadyCredited = state.creditsIssued
          .filter((c) => c.accountId === accountId && c.invoiceId === invoiceId)
          .reduce((s, c) => s + c.amountUsd, 0);
        if (alreadyCredited > 0) {
          throw new Error(
            `Duplicate credit refused: ${invoiceId} already received $${alreadyCredited} credit in this session.`,
          );
        }
        const id = `CR-${state.creditsIssued.length + 1}`;
        state.creditsIssued.push({ id, threadId, accountId, invoiceId, amountUsd });
        return `Issued credit ${id}: $${amountUsd} applied to ${invoiceId} for ${account.name}.`;
      }

      case "file_sales_handoff": {
        const targetTier = String(input.target_tier ?? account.tier) as Tier;
        const seatsRequested = Number(input.seats_requested ?? 0);
        const estimatedArrDeltaUsd = Number(input.estimated_arr_delta_usd ?? 0);
        const requiresApproval = Boolean(input.requires_approval);
        const summary = String(input.summary ?? "").trim();
        const id = `SH-${state.salesHandoffs.length + 1}`;
        state.salesHandoffs.push({
          id,
          threadId,
          accountId,
          currentTier: account.tier,
          targetTier,
          seatsRequested,
          estimatedArrDeltaUsd,
          summary,
          requiresApproval,
        });
        return `Filed sales handoff ${id} for ${account.name} (target=${targetTier}, +${seatsRequested} seats, delta=$${estimatedArrDeltaUsd}, requiresApproval=${requiresApproval}).`;
      }

      case "file_bug_report": {
        const rawArea = String(input.area ?? "");
        const resolved = ctx.hints?.forgivingInputs
          ? (resolveScoped(world.globalGlossary, localGlossary, values, "area", rawArea).value ?? rawArea)
          : rawArea;
        if (!AREAS.includes(resolved as Area)) {
          throw new Error(`Invalid area "${rawArea}". Must be one of: ${AREAS.join(", ")}.`);
        }
        const severity = String(input.severity ?? "p2") as "p1" | "p2" | "p3";
        const summary = String(input.summary ?? "").trim();
        const reproEvidence = String(input.repro_evidence ?? "").trim();
        const rawIds = Array.isArray(input.related_ticket_ids) ? input.related_ticket_ids.map(String) : [];
        const relatedTicketIds = ctx.hints?.forgivingInputs ? rawIds.map(normalizeTicketId) : rawIds;
        const id = `BUG-${state.bugReports.length + 1}`;
        state.bugReports.push({
          id,
          threadId,
          accountId,
          area: resolved as Area,
          severity,
          summary,
          reproEvidence,
          relatedTicketIds,
        });
        return `Filed bug report ${id} for ${account.name} (area=${resolved}, severity=${severity}, tickets=[${relatedTicketIds.join(", ")}]).`;
      }

      case "propose_workflow": {
        const workflow = String(input.workflow ?? "") as WorkflowId;
        if (!WORKFLOWS.includes(workflow)) {
          throw new Error(`Invalid workflow "${workflow}". Must be one of: ${WORKFLOWS.join(", ")}.`);
        }
        const metricCount30d = Number(input.metric_count_30d ?? 0);
        const pitch = String(input.pitch ?? "").trim();
        const id = `WF-${state.workflowSuggestions.length + 1}`;
        state.workflowSuggestions.push({
          id,
          threadId,
          accountId,
          workflow,
          metricCount30d,
          pitch,
        });
        return `Recorded workflow suggestion ${id} for ${account.name} (${workflow}, metric_count_30d=${metricCount30d}).`;
      }

      case "draft_customer_reply": {
        const to = String(input.to ?? "").trim();
        const body = String(input.body ?? "").trim();
        // Upsert draft per (threadId, role) so retries replace rather than duplicate
        const idx = state.draftReplies.findIndex((d) => d.threadId === threadId && d.agentRole === role);
        const draft = { agentRole: role, threadId, accountId, to, body };
        if (idx >= 0) state.draftReplies[idx] = draft;
        else state.draftReplies.push(draft);
        return `Staged reply draft from ${role} to ${to}.`;
      }

      default:
        throw new Error(`Unknown tool "${call.name}" for role ${role}.`);
    }
  };
}
