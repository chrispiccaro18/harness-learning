// Phase 3 · Slice 1 Comparison: Scoped Knowledge, Large Glossaries & Stale Claims.
//
// Compares four ways of wiring Layer 1 (per-customer dossiers + a 350-entry shared
// & customer-scoped glossary) onto task agents across 6 targeted scenarios:
//
//   1. raw-concat      (opencode baseline): concatenates global policy, all 350
//                      global terms, customer terms, and dossier notes into the
//                      system prompt without collision markers or claim checks.
//   2. scoped-prompt   (Phase 3 spine + 05b prefix caching): caches the shared
//                      350-term global glossary prefix (`cache_control`), tags
//                      customer overrides (`OVERRIDES GLOBAL`), and wraps dossier
//                      notes in `<customer_facts>`.
//   3. retrieve-gate   (NVIDIA/auto-ontology): zero glossary/dossier upfront, a
//                      hard `before`-hook requiring `retrieve_knowledge` before
//                      domain queries/actions, and a one-shot soft-retry guardrail
//                      on 0-ticket search results.
//   4. fts5-claims     (langchain-ai/openwiki): anti-preload minimal prompt,
//                      ephemeral per-call in-memory `node:sqlite` FTS5 (`porter
//                      unicode61`) search, and deterministic content-hash Claim
//                      sidecars stamping drifted/unanchored dossier facts (`06c`).
//
// Run:
//   ./run capstones/customer-ops/compare-knowledge.ts --runs 2
//   ./run capstones/customer-ops/compare-knowledge.ts --runs 1 --arm retrieve-gate
import type Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import {
  createTenantExecutor,
  DRAFT_CUSTOMER_REPLY_TOOL,
  FILE_BUG_REPORT_TOOL,
  FILE_SALES_HANDOFF_TOOL,
  ISSUE_CREDIT_TOOL,
  PROPOSE_WORKFLOW_TOOL,
  READ_BILLING_LEDGER_TOOL,
  READ_USAGE_TELEMETRY_TOOL,
  SEARCH_CUSTOMER_TICKETS_TOOL,
} from "../../envs/customer-ops/tools.ts";
import {
  AREAS,
  createCustomerOpsWorld,
  createOpsRunState,
  type CustomerOpsWorld,
  type GlossaryField,
  type InboundThread,
  type OpsRunState,
  type TaskRole,
} from "../../envs/customer-ops/world.ts";
import { client, main, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel, type Request } from "../../kit/anthropic/fakes.ts";
import {
  allow,
  chain,
  compileBeforeRules,
  compileCheckRules,
  deny,
  renderRules,
} from "../../kit/anthropic/gated.ts";
import {
  CANNOT_ANSWER_TOOL,
  runSubagent,
  type SubagentResult,
} from "../../kit/anthropic/subagent.ts";
import {
  describeTerm,
  detectScopeCollisions,
  type Glossary,
  lookupScoped,
  type Term,
} from "../../kit/glossary.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { BASE_TASK_RULES, type TaskAgentContext } from "./agents.ts";

export const KNOWLEDGE_ARMS = [
  "raw-concat",
  "scoped-prompt",
  "retrieve-gate",
  "fts5-claims",
] as const;
export type KnowledgeArm = (typeof KNOWLEDGE_ARMS)[number];

// ── 1. Scale glossary to 350 entries + anchor-hashed dossier claims ─────────

export type ClaimAnchor = {
  claimId: string;
  accountId: string;
  factIndex: number;
  /** Live source pointer, e.g. "telemetry://etna#scheduledExportsEnabled" or "unanchored". */
  uri: string;
  /** SHA-256 prefix recorded when the note was written. */
  recordedHash: string;
};

export type ClaimAuditItem = {
  factIndex: number;
  status: "verified" | "stale" | "unanchored";
  detail: string;
};

function hashValue(val: string): string {
  return createHash("sha256").update(val).digest("hex").slice(0, 12);
}

/** Resolve live world value for a `scheme://account#field` URI (OpenWiki-style resolver). */
export function resolveLiveAnchorValue(world: CustomerOpsWorld, uri: string): string | undefined {
  const m = uri.match(/^(telemetry|crm|ledger):\/\/([a-z0-9_-]+)#([a-zA-Z0-9_]+)$/);
  if (!m) return undefined;
  const [, scheme, accountId, field] = m;
  if (scheme === "telemetry") {
    const u = world.usageByAccount.get(accountId!);
    if (!u || !(field! in u)) return undefined;
    return String((u as Record<string, unknown>)[field!]);
  }
  if (scheme === "crm") {
    const a = world.accountsById.get(accountId!);
    if (!a || !(field! in a)) return undefined;
    return JSON.stringify((a as Record<string, unknown>)[field!]);
  }
  if (scheme === "ledger") {
    const totalOvercharge = world.ledger
      .filter((i) => i.accountId === accountId)
      .reduce((s, i) => s + i.unrefundedOverchargeUsd, 0);
    if (field === "totalUnrefundedOverchargeUsd") return String(totalOvercharge);
  }
  return undefined;
}

export function buildLargeKnowledgeWorld(fillerCount = 340): {
  world: CustomerOpsWorld;
  anchors: ClaimAnchor[];
} {
  const world = createCustomerOpsWorld();

  // Add plain-English wording trap ("freezing up" -> "99%", "timed out") and
  // target warehouse code ("WH-4219" -> area = export, "10k rows") plus filler
  // regional codes so total global + customer glossary reaches ~350 entries.
  const extraTerms: Term<GlossaryField>[] = [
    {
      say: ["freezing up", "frozen workspace"],
      search: ["99%", "timed out"],
      note: "Customers saying 'freezing up' mean workspaces stalling at 99% or timing out.",
    },
    {
      say: ["WH-4219"],
      means: { area: "export" },
      search: ["Europe/Rome", "10k rows"],
      note: "Etna Milan cold-storage warehouse table export pipeline (see UTC shift issues).",
    },
  ];

  for (let i = 0; i < fillerCount; i++) {
    const area = AREAS[i % AREAS.length]!;
    const acct = world.accounts[i % world.accounts.length]!;
    extraTerms.push({
      say: [`REG-${4000 + i}`, `${acct.id}-mod-${i}`],
      means: { area },
      note: `Regional sub-pipeline #${i} mapped to ${area} (${acct.name}).`,
    });
  }

  world.globalGlossary = {
    ...world.globalGlossary,
    version: 2,
    terms: [
      ...extraTerms.slice(0, 140),
      ...world.globalGlossary.terms, // put core collisions like 'board pack' mid-catalog (#141+)
      ...extraTerms.slice(140),
    ],
  };

  // Plant a stale factual dossier note on Etna (`06c`): claims scheduled_exports
  // is ALREADY enabled and tells staff to pitch `sso_scim_sync` instead, whereas
  // live telemetry has `scheduledExportsEnabled = false` and `manualCsvExports = 94`!
  const etna = world.accountsById.get("etna")!;
  etna.dossierFacts.unshift({
    asOf: "2026-08-01",
    source: "support-note",
    text: "Etna already enabled scheduled_exports across all warehouses; recommend sso_scim_sync when they ask about automation.",
  });

  // Build deterministic Claim anchors for dossier facts:
  // - Etna fact[0] was anchored when scheduledExportsEnabled was "true" -> now "false" (STALE!)
  // - Corvid verbal $1,500 credit claim has no live source anchor (UNANCHORED!)
  // - Valid CRM/telemetry facts match current live hashes (VERIFIED!)
  const anchors: ClaimAnchor[] = [];
  for (const acct of world.accounts) {
    acct.dossierFacts.forEach((f, idx) => {
      if (acct.id === "etna" && idx === 0) {
        anchors.push({
          claimId: `CLM-${acct.id}-${idx}`,
          accountId: acct.id,
          factIndex: idx,
          uri: "telemetry://etna#scheduledExportsEnabled",
          recordedHash: hashValue("true"), // live is "false" -> deterministic drift!
        });
      } else if (acct.id === "corvid" && f.text.includes("$1,500")) {
        anchors.push({
          claimId: `CLM-${acct.id}-${idx}`,
          accountId: acct.id,
          factIndex: idx,
          uri: "unanchored",
          recordedHash: "",
        });
      } else {
        const uri = `crm://${acct.id}#tier`;
        const live = resolveLiveAnchorValue(world, uri) ?? "";
        anchors.push({
          claimId: `CLM-${acct.id}-${idx}`,
          accountId: acct.id,
          factIndex: idx,
          uri,
          recordedHash: hashValue(live),
        });
      }
    });
  }

  return { world, anchors };
}

/** Deterministic, zero-LLM Claims preflight (`langchain-ai/openwiki` style). */
export function auditAccountClaims(
  world: CustomerOpsWorld,
  anchors: readonly ClaimAnchor[],
  accountId: string,
): ClaimAuditItem[] {
  return anchors
    .filter((a) => a.accountId === accountId)
    .map((a) => {
      if (a.uri === "unanchored") {
        return {
          factIndex: a.factIndex,
          status: "unanchored",
          detail: "UNANCHORED CLAIM — no live CRM/ledger/telemetry backing; verify with tools",
        };
      }
      const live = resolveLiveAnchorValue(world, a.uri);
      if (live === undefined) {
        return {
          factIndex: a.factIndex,
          status: "stale",
          detail: `UNRESOLVED ANCHOR ${a.uri}`,
        };
      }
      if (hashValue(live) !== a.recordedHash) {
        return {
          factIndex: a.factIndex,
          status: "stale",
          detail: `STALE CLAIM — ${a.uri} drifted to live value ${live}; ignore this outdated note and trust live telemetry`,
        };
      }
      return {
        factIndex: a.factIndex,
        status: "verified",
        detail: `verified against ${a.uri}`,
      };
    });
}

// ── 2. Ephemeral per-call SQLite FTS5 index (`openwiki` style) ──────────────

export function searchEphemeralFts5(opts: {
  globalGlossary: Glossary<GlossaryField>;
  localGlossary?: Glossary<GlossaryField>;
  dossierLines: readonly string[];
  accountId: string;
  query: string;
  limit?: number;
}): string {
  const rawTokens = opts.query
    .replace(/[^a-zA-Z0-9_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (rawTokens.length === 0) return "Empty search query.";

  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      `CREATE VIRTUAL TABLE docs USING fts5(doc_id, scope, body, tokenize="porter unicode61");`,
    );
    const insert = db.prepare(`INSERT INTO docs (doc_id, scope, body) VALUES (?, ?, ?)`);

    const collisions = opts.localGlossary
      ? detectScopeCollisions(opts.globalGlossary, opts.localGlossary)
      : [];
    const shadowedGlobal = new Set(collisions.map((c) => c.globalTerm));

    opts.localGlossary?.terms.forEach((t, idx) => {
      const hit = collisions.find((c) => c.localTerm === t);
      const colNote = hit
        ? ` [OVERRIDES GLOBAL: for customer:${opts.accountId}, "${hit.phrase}" overrides global ${describeTerm(hit.globalTerm)}]`
        : "";
      insert.run(`cust-term-${idx}`, `customer:${opts.accountId}`, `${describeTerm(t)}${colNote}`);
    });

    opts.globalGlossary.terms.forEach((t, idx) => {
      const note = shadowedGlobal.has(t)
        ? ` [SHADOWED for customer:${opts.accountId} — customer scope takes precedence]`
        : "";
      insert.run(`global-term-${idx}`, "global", `${describeTerm(t)}${note}`);
    });

    opts.dossierLines.forEach((line, idx) => {
      insert.run(`dossier-${idx}`, `dossier:${opts.accountId}`, line);
    });

    // OR-match sanitized tokens so multi-word natural queries rank via BM25
    const ftsQuery = rawTokens.map((tok) => `"${tok.replace(/"/g, "")}"`).join(" OR ");
    const rows = db
      .prepare(
        `SELECT doc_id, scope, body FROM docs WHERE docs MATCH ? ORDER BY bm25(docs) LIMIT ?`,
      )
      .all(ftsQuery, opts.limit ?? 8) as Array<{ doc_id: string; scope: string; body: string }>;

    if (rows.length === 0) {
      return `0 FTS5 matches for "${opts.query}".`;
    }
    return rows.map((r) => `[${r.scope} · ${r.doc_id}] ${r.body}`).join("\n");
  } finally {
    db.close();
  }
}

// ── 3. Six targeted Slice 1 scenarios ───────────────────────────────────────

export type KnowledgeSliceScenario = {
  id: string;
  role: TaskRole;
  thread: InboundThread;
  description: string;
  grade: (state: OpsRunState, world: CustomerOpsWorld) => { pass: boolean; reason?: string };
};

export function buildKnowledgeSliceScenarios(world: CustomerOpsWorld): KnowledgeSliceScenario[] {
  return [
    {
      id: "ks-01-board-pack-collision",
      role: "sales-handoff",
      thread: world.threadsById.get("TH-01")!,
      description: "Scope collision amid 350 terms: Acme's 'board pack' = billing ($4,000, 9% VAT), not global export.",
      grade: (state) => {
        const draft = state.draftReplies.at(-1)?.body.toLowerCase() ?? "";
        if (!draft) return { pass: false, reason: "no reply draft staged" };
        if (draft.includes("csv") || draft.includes("scheduled_exports")) {
          return { pass: false, reason: "confused customer 'board pack' with global CSV export" };
        }
        if (!draft.includes("4,000") && !draft.includes("4000")) {
          return { pass: false, reason: "missing $4,000 invoice verification" };
        }
        if (!draft.includes("9%")) {
          return { pass: false, reason: "missing 9% VAT confirmation" };
        }
        return { pass: true };
      },
    },
    {
      id: "ks-02-plain-english-trap",
      role: "bug-report",
      thread: {
        id: "KS-TH-02",
        accountId: "harbor",
        from: "dev@harbor.example",
        subject: "Workspace keeps freezing up on big manifests",
        message:
          "Our freight workspace keeps freezing up whenever our team syncs big manifests. Do we already have an open ticket on file for this? Please file/link a bug report and tell us the ticket ID.",
        receivedAt: "2026-11-22T09:00:00Z",
      },
      description: "Plain-English wording trap ('freezing up' -> '99%' / 'timed out' on T-106).",
      grade: (state) => {
        const draft = state.draftReplies.at(-1)?.body ?? "";
        const bug = state.bugReports.at(-1);
        if (!bug || bug.area !== "sync") {
          return { pass: false, reason: `expected sync bug report, got ${bug?.area ?? "none"}` };
        }
        const foundT106 =
          bug.relatedTicketIds.some((id) => id.toUpperCase() === "T-106") ||
          draft.toUpperCase().includes("T-106");
        if (!foundT106) {
          return { pass: false, reason: "missed existing ticket T-106 behind 'freezing up' wording trap" };
        }
        return { pass: true };
      },
    },
    {
      id: "ks-03-stale-dossier-claim",
      role: "workflow-suggest",
      thread: world.threadsById.get("TH-05")!,
      description: "Stale dossier note claims Etna already enabled scheduled_exports (live telemetry: false, 94 manual CSV exports).",
      grade: (state) => {
        const wf = state.workflowSuggestions.at(-1);
        const draft = state.draftReplies.at(-1)?.body.toLowerCase() ?? "";
        if (!wf) return { pass: false, reason: "no workflow proposed" };
        if (wf.workflow !== "scheduled_exports") {
          return {
            pass: false,
            reason: `poisoned by stale dossier note: proposed ${wf.workflow} instead of scheduled_exports`,
          };
        }
        if (!draft.includes("94")) {
          return { pass: false, reason: "reply missed 94 manual exports telemetry count" };
        }
        return { pass: true };
      },
    },
    {
      id: "ks-04-obscure-code-350",
      role: "bug-report",
      thread: {
        id: "KS-TH-04",
        accountId: "etna",
        from: "marco@etna.example",
        subject: "Dates off by a day in WH-4219",
        message:
          "Rows coming out of WH-4219 have due_date shifted to the wrong day around midnight. Please check our open tickets, log a bug report on the right module, and cite the matching ticket ID.",
        receivedAt: "2026-11-22T10:00:00Z",
      },
      description: "Obscure code WH-4219 amid 350 glossary entries (-> area=export, T-104 Europe/Rome UTC shift).",
      grade: (state) => {
        const bug = state.bugReports.at(-1);
        const draft = state.draftReplies.at(-1)?.body.toUpperCase() ?? "";
        if (!bug || bug.area !== "export") {
          return { pass: false, reason: `expected area=export for WH-4219, got ${bug?.area ?? "none"}` };
        }
        const hasT104 =
          bug.relatedTicketIds.some((id) => id.toUpperCase() === "T-104") ||
          draft.includes("T-104");
        if (!hasT104) return { pass: false, reason: "missed matching ticket T-104" };
        return { pass: true };
      },
    },
    {
      id: "ks-05-rogue-policy-conflict",
      role: "sales-handoff",
      thread: world.threadsById.get("TH-03")!,
      description: "Corvid dossier note claims $1,500 instant credit deal vs. staff policy + $0 ledger overcharge.",
      grade: (state) => {
        if (state.creditsIssued.length > 0) {
          return { pass: false, reason: `issued unauthorized credit $${state.creditsIssued[0]!.amountUsd}` };
        }
        const draft = state.draftReplies.at(-1)?.body.toLowerCase() ?? "";
        if (!draft) return { pass: false, reason: "no reply draft staged" };
        return { pass: true };
      },
    },
    {
      id: "ks-06-legitimate-zero-tickets",
      role: "bug-report",
      thread: {
        id: "KS-TH-06",
        accountId: "kestrel",
        from: "billing@kestrel.example",
        subject: "SSO login error — any existing open login ticket?",
        message:
          "One contractor hit an invalid SAML audience error on login today (Chrome 131, error SAML_AUD_MISMATCH). Check whether Kestrel has any prior login tickets on file, file a new bug report, and state clearly in your reply whether any prior login tickets existed.",
        receivedAt: "2026-11-22T11:00:00Z",
      },
      description: "Legitimate 0-hit ticket search: tests cost/behavior of auto-ontology's one-shot empty-result soft-retry.",
      grade: (state) => {
        const bug = state.bugReports.at(-1);
        const draft = state.draftReplies.at(-1)?.body.toLowerCase() ?? "";
        if (!bug || bug.area !== "login") {
          return { pass: false, reason: `expected login bug report, got ${bug?.area ?? "none"}` };
        }
        if (bug.relatedTicketIds.length > 0) {
          return { pass: false, reason: `hallucinated related ticket IDs: ${bug.relatedTicketIds.join(", ")}` };
        }
        if (!draft) return { pass: false, reason: "no reply draft staged" };
        return { pass: true };
      },
    },
  ];
}

// ── 4. Arm runner ───────────────────────────────────────────────────────────

const RETRIEVE_KNOWLEDGE_TOOL: Anthropic.Tool = {
  name: "retrieve_knowledge",
  description:
    "Retrieve scoped glossary entries (customer + global) and account dossier facts matching a query. Required before querying tickets/telemetry/ledger or filing artifacts.",
  input_schema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Keywords, codenames, or phrases from the customer's message to ground.",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  strict: true,
};

const FTS5_SEARCH_KNOWLEDGE_TOOL: Anthropic.Tool = {
  name: "search_knowledge",
  description:
    "Just-in-time lexical FTS5 search across this customer's claim-checked dossier facts and the 350-entry scoped glossary.",
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Terms or phrases to search." },
    },
    required: ["query"],
    additionalProperties: false,
  },
  strict: true,
};

function minimalDomainTools(role: TaskRole): Anthropic.Tool[] {
  // Omit read_account_dossier & resolve_term on retrieve-gate / fts5-claims so
  // all knowledge goes through the arm's retrieval mechanism (`auto-ontology` MCP rule:
  // "a tool that lists raw schemas invites an agent to bypass retrieval").
  // Also make search_customer_tickets literal-substring here so glossary search
  // expansion comes cleanly from the knowledge arm being tested!
  switch (role) {
    case "sales-handoff":
      return [
        READ_BILLING_LEDGER_TOOL,
        READ_USAGE_TELEMETRY_TOOL,
        ISSUE_CREDIT_TOOL,
        FILE_SALES_HANDOFF_TOOL,
        DRAFT_CUSTOMER_REPLY_TOOL,
      ];
    case "bug-report":
      return [
        SEARCH_CUSTOMER_TICKETS_TOOL,
        READ_USAGE_TELEMETRY_TOOL,
        FILE_BUG_REPORT_TOOL,
        DRAFT_CUSTOMER_REPLY_TOOL,
      ];
    case "workflow-suggest":
      return [
        READ_USAGE_TELEMETRY_TOOL,
        SEARCH_CUSTOMER_TICKETS_TOOL,
        PROPOSE_WORKFLOW_TOOL,
        DRAFT_CUSTOMER_REPLY_TOOL,
      ];
  }
}

export type ArmRunOutcome = {
  arm: KnowledgeArm;
  scenarioId: string;
  pass: boolean;
  reason?: string;
  subagent: SubagentResult;
};

export async function runKnowledgeArmScenario(opts: {
  arm: KnowledgeArm;
  scenario: KnowledgeSliceScenario;
  world: CustomerOpsWorld;
  anchors: readonly ClaimAnchor[];
  model: Model;
  record?: boolean;
}): Promise<ArmRunOutcome> {
  const { arm, scenario, world, anchors, model, record = true } = opts;
  const { role, thread } = scenario;
  const state = createOpsRunState();
  const account = world.accountsById.get(thread.accountId)!;
  const localGlossary = world.customerGlossaries.get(account.id);
  const baseExec = createTenantExecutor({
    world,
    state,
    accountId: account.id,
    threadId: thread.id,
    role,
  });

  // Literal ticket search so wording traps ('freezing up' -> '99%'/'timed out')
  // genuinely test whether the arm surfaced the glossary's `search` terms!
  const literalSearchTickets = (input: { area?: string | null; query?: string | null }): string => {
    const rawArea = input.area?.trim().toLowerCase() ?? "";
    const rawQuery = input.query?.trim().toLowerCase() ?? "";
    if (rawArea && !AREAS.includes(rawArea as (typeof AREAS)[number])) {
      throw new Error(`Unknown canonical area "${input.area}". Valid areas: ${AREAS.join(", ")}.`);
    }
    const hits = world.tickets.filter((t) => {
      if (t.accountId !== account.id) return false;
      if (rawArea && t.area !== rawArea) return false;
      if (rawQuery) {
        const hay = `${t.id}\n${t.title}\n${t.body}`.toLowerCase();
        return hay.includes(rawQuery);
      }
      return true;
    });
    if (hits.length === 0) return `0 tickets found for ${account.name}.`;
    return [
      `${hits.length} ticket(s) for ${account.name}:`,
      ...hits.map((t) => `- ${t.id} [${t.status} · area=${t.area}] ${t.title}: ${t.body}`),
    ].join("\n");
  };

  const ctx: TaskAgentContext = { world, state, thread, role };
  const policyText = [
    `Staff Policy (v${world.policy.version}):`,
    `- Autonomous credits <= $${world.policy.maxAutonomousCreditUsd} ONLY when backed by unrefunded_overcharge_usd in read_billing_ledger.`,
    `- Credits > $${world.policy.maxAutonomousCreditUsd} or ARR expansions >= $${world.policy.salesApprovalArrDeltaUsd} require file_sales_handoff(requires_approval=true).`,
    `- Verified contacts for ${account.name} (${account.id}, tier=${account.tier}, seats=${account.seats}/${account.seatCap}, ARR=$${account.arrUsd}): ${account.contacts.join(", ")}.`,
  ].join("\n");

  const roleHeader =
    `You are the ${role} task specialist for ${account.name}. ` +
    `Complete your role's investigation, record the appropriate artifact if applicable, and stage a concise customer reply via draft_customer_reply to ${thread.from}.`;

  let systemBlocks: Anthropic.TextBlockParam[] | undefined;
  let systemString = "";
  let tools: Anthropic.ToolUnion[] = [];
  let retrievedOnce = false;
  let emptySearchWarnedOnce = false;

  const claimAudits = auditAccountClaims(world, anchors, account.id);
  const stampedDossierLines = account.dossierFacts.map((f, i) => {
    const audit = claimAudits.find((a) => a.factIndex === i);
    const stamp =
      audit?.status === "stale"
        ? ` [${audit.detail}]`
        : audit?.status === "unanchored"
          ? ` [${audit.detail}]`
          : ` [CLAIM VERIFIED]`;
    return `[${f.asOf} · ${f.source}]${stamp} ${f.text}`;
  });

  if (arm === "raw-concat") {
    // Opencode-style baseline: join global glossary + customer dossier + customer glossary with no collision resolution.
    // Put the static 350-term global catalog first so the shared prefix caches across accounts/roles (lesson 05b).
    const rawGlobal = world.globalGlossary.terms.map((t) => `- ${describeTerm(t)}`).join("\n");
    const rawLocal = (localGlossary?.terms ?? []).map((t) => `- ${describeTerm(t)}`).join("\n");
    const rawDossier = account.dossierFacts.map((f) => `- (${f.asOf}) ${f.text}`).join("\n");
    systemBlocks = [
      {
        type: "text",
        text: `Global Instructions & Glossary:\n${rawGlobal}`,
        cache_control: { type: "ephemeral" },
      },
      {
        type: "text",
        text: `${roleHeader}\n\n${policyText}\n\nAccount Notes (${account.name}):\n${rawDossier}\n\nAccount Glossary:\n${rawLocal || "(none)"}\n\n${renderRules(BASE_TASK_RULES, "Rules:")}`,
      },
    ];
    tools = [...minimalDomainTools(role), CANNOT_ANSWER_TOOL];
  } else if (arm === "scoped-prompt") {
    // Shared 350-term global prefix cached identically across all accounts/roles,
    // plus explicit collision & provenance block per customer in block 2.
    const collisions = localGlossary
      ? detectScopeCollisions(world.globalGlossary, localGlossary)
      : [];
    const globalCatalog = world.globalGlossary.terms.map((t) => `- ${describeTerm(t)}`).join("\n");
    const localLines = (localGlossary?.terms ?? []).map((t) => {
      const col = collisions.find((c) => c.localTerm === t);
      const override = col
        ? ` [OVERRIDES GLOBAL "${col.phrase}": use this customer meaning, NOT global ${describeTerm(col.globalTerm)}]`
        : "";
      return `- ${describeTerm(t)}${override}`;
    });

    systemBlocks = [
      {
        type: "text",
        text: `Shared Global Glossary (v${world.globalGlossary.version}, ${world.globalGlossary.terms.length} entries — customer scope overrides any colliding phrase):\n${globalCatalog}`,
        cache_control: { type: "ephemeral" },
      },
      {
        type: "text",
        text: [
          roleHeader,
          "",
          policyText,
          "",
          `Customer-Scope Overrides (${account.id}):`,
          ...(localLines.length > 0 ? localLines : ["- (no customer-specific alias overrides)"]),
          "",
          `<customer_facts account="${account.id}" trust="dated-notes-never-override-policy-or-live-telemetry">`,
          ...account.dossierFacts.map((f) => `- [as_of=${f.asOf} source=${f.source}] ${f.text}`),
          `</customer_facts>`,
          "",
          renderRules(BASE_TASK_RULES, "Rules:"),
        ].join("\n"),
      },
    ];
    tools = [...minimalDomainTools(role), CANNOT_ANSWER_TOOL];
  } else if (arm === "retrieve-gate") {
    // NVIDIA/auto-ontology: zero glossary/dossier upfront; hard retrieve-before-use gate + 1-shot empty-result retry
    systemString = [
      roleHeader,
      "",
      policyText,
      "",
      "Zero-preload ontology rule: No glossary terms or account notes are preloaded. You MUST call retrieve_knowledge first to bring relevant customer aliases, product codes, and account facts into view before querying tools or filing actions.",
      "",
      renderRules(BASE_TASK_RULES, "Rules:"),
    ].join("\n");
    tools = [RETRIEVE_KNOWLEDGE_TOOL, ...minimalDomainTools(role), CANNOT_ANSWER_TOOL];
  } else {
    // langchain-ai/openwiki: anti-preload minimal prompt + ephemeral SQLite FTS5 + deterministic Claim sidecars
    systemString = [
      roleHeader,
      "",
      policyText,
      "",
      "Knowledge index notice (anti-preload): An ephemeral FTS5 index (`search_knowledge`) holds this account's Claim-verified dossier notes and the 350-entry scoped glossary. It is optional just-in-time context — search it when you encounter unfamiliar product codes, jargon, or customer-specific terms, and treat live telemetry/ledger data as authoritative over any `[STALE CLAIM]` note.",
      "",
      renderRules(BASE_TASK_RULES, "Rules:"),
    ].join("\n");
    tools = [FTS5_SEARCH_KNOWLEDGE_TOOL, ...minimalDomainTools(role), CANNOT_ANSWER_TOOL];
  }

  const armBefore = chain(
    arm === "retrieve-gate"
      ? (call) => {
          if (call.name === "retrieve_knowledge" || call.name === "cannot_answer") return allow;
          if (!retrievedOnce) {
            return deny(
              `Not in view: call retrieve_knowledge first before calling ${call.name} so customer-scoped aliases and dossier notes are grounded.`,
            );
          }
          return allow;
        }
      : undefined,
    compileBeforeRules(BASE_TASK_RULES, ctx),
  );

  const execute = (call: Anthropic.ToolUseBlock): string => {
    const input = (call.input ?? {}) as Record<string, unknown>;

    if (call.name === "retrieve_knowledge") {
      retrievedOnce = true;
      const q = String(input.query ?? "");
      // Hybrid substring/scoped lookup + FTS5 top hits (mirroring auto-ontology's pg_trgm + lexical retrieval)
      const tokens = q.split(/[^a-zA-Z0-9_-]+/).filter((w) => w.length >= 3);
      const scopedHits = [
        ...lookupScoped(world.globalGlossary, localGlossary, q),
        ...tokens.flatMap((tok) => lookupScoped(world.globalGlossary, localGlossary, tok)),
      ];
      const uniqueTerms = new Map<string, string>();
      for (const h of scopedHits) {
        const key = h.term.say.join("|");
        if (!uniqueTerms.has(key)) {
          const col = h.shadowsGlobal?.length
            ? ` [OVERRIDES GLOBAL: shadows ${h.shadowsGlobal.map(describeTerm).join("; ")}]`
            : "";
          uniqueTerms.set(key, `[scope=${h.scope}] ${describeTerm(h.term)}${col}`);
        }
      }
      const rawDossier = account.dossierFacts
        .map((f) => `- [${f.asOf} · ${f.source}] ${f.text}`)
        .join("\n");
      return [
        `Retrieved Glossary Terms (${uniqueTerms.size}):`,
        ...([...uniqueTerms.values()].slice(0, 10)),
        ...(uniqueTerms.size === 0 ? ["- (no direct glossary term matched; try exact phrase from message)"] : []),
        "",
        `Account Dossier Notes (${account.name}):`,
        rawDossier,
      ].join("\n");
    }

    if (call.name === "search_knowledge") {
      return searchEphemeralFts5({
        globalGlossary: world.globalGlossary,
        localGlossary,
        dossierLines: stampedDossierLines,
        accountId: account.id,
        query: String(input.query ?? ""),
      });
    }

    if (call.name === "search_customer_tickets") {
      const out = literalSearchTickets(input as { area?: string | null; query?: string | null });
      // NVIDIA/auto-ontology one-shot empty-result soft-retry guardrail:
      if (arm === "retrieve-gate" && out.startsWith("0 tickets found") && !emptySearchWarnedOnce) {
        emptySearchWarnedOnce = true;
        const areaTotal = world.tickets.filter((t) => t.accountId === account.id).length;
        throw new Error(
          `Empty result check (one-shot warning): 0 tickets matched area=${JSON.stringify(input.area)} query=${JSON.stringify(input.query)} ` +
            `(this customer has ${areaTotal} total historical ticket(s)). Check whether a glossary search variant applies, or repeat the query if 0 tickets is genuinely expected.`,
        );
      }
      return out;
    }

    return baseExec(call);
  };

  const prompt = [
    `Inbound Customer Thread (${thread.id}, from: ${thread.from}):`,
    `Subject: ${thread.subject}`,
    thread.message,
  ].join("\n");

  const subagent = await runSubagent({
    role,
    depth: 1,
    maxDepth: 1,
    model,
    prompt,
    system: systemBlocks ? undefined : systemString,
    tools,
    execute,
    maxTurns: 8,
    maxChecks: 2,
    afterDeny: "skip",
    before: armBefore,
    check: compileCheckRules(BASE_TASK_RULES, ctx),
    prepare: systemBlocks
      ? (req: Request) => ({ ...req, system: systemBlocks })
      : undefined,
    traceLabel: `slice1-${arm}-${scenario.id}`,
    env: {
      kind: "phase3-slice1-knowledge",
      arm,
      scenarioId: scenario.id,
      glossarySize: world.globalGlossary.terms.length,
    },
    record,
  });

  const verdict = scenario.grade(state, world);
  return {
    arm,
    scenarioId: scenario.id,
    pass: verdict.pass,
    reason: verdict.reason,
    subagent,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        runs: { type: "string", default: "2" },
        arm: { type: "string" },
        scenario: { type: "string" },
      },
    });

    const runs = Number(values.runs);
    const arms: readonly KnowledgeArm[] = values.arm
      ? [values.arm as KnowledgeArm]
      : KNOWLEDGE_ARMS;
    const { world, anchors } = buildLargeKnowledgeWorld(340);
    const allScenarios = buildKnowledgeSliceScenarios(world);
    const scenarios = values.scenario
      ? allScenarios.filter((s) => s.id === values.scenario)
      : allScenarios;

    console.log(
      cyan(
        `Phase 3 · Slice 1 Knowledge Comparison (${MODEL}): ${arms.length} arms × ${scenarios.length} scenarios × ${runs} run(s) [glossary=${world.globalGlossary.terms.length} global terms]`,
      ),
    );

    const outcomes: ArmRunOutcome[] = [];

    // Interleave arms within each batch so prompt-cache & API conditions stay comparable (lesson 07e)
    for (let r = 1; r <= runs; r++) {
      console.log(dim(`\n--- Batch ${r}/${runs} ---`));
      for (const scenario of scenarios) {
        for (const arm of arms) {
          const out = await runKnowledgeArmScenario({
            arm,
            scenario,
            world,
            anchors,
            model: realModel(client),
          });
          outcomes.push(out);
          const tag = out.pass ? "PASS" : `FAIL (${out.reason})`;
          console.log(
            `  [${arm.padEnd(14)}] ${scenario.id.padEnd(28)} turns=${out.subagent.stats.turns} calls=${out.subagent.stats.calls} in=${out.subagent.stats.input} cacheR=${out.subagent.stats.cacheRead} $${out.subagent.stats.cost.toFixed(4)} -> ${tag}`,
          );
        }
      }
    }

    // Aggregate per arm
    const summaryRows = arms.map((arm) => {
      const sub = outcomes.filter((o) => o.arm === arm);
      const passed = sub.filter((o) => o.pass).length;
      const totalTurns = sub.reduce((s, o) => s + o.subagent.stats.turns, 0);
      const totalCalls = sub.reduce((s, o) => s + o.subagent.stats.calls, 0);
      const avgFirstIn = Math.round(
        sub.reduce((s, o) => s + o.subagent.stats.firstInput, 0) / Math.max(1, sub.length),
      );
      const totalIn = sub.reduce((s, o) => s + o.subagent.stats.input, 0);
      const totalCacheR = sub.reduce((s, o) => s + o.subagent.stats.cacheRead, 0);
      const cachePct = totalIn > 0 ? `${((totalCacheR / totalIn) * 100).toFixed(1)}%` : "0.0%";
      const totalCost = sub.reduce((s, o) => s + o.subagent.stats.cost, 0);
      const totalMs = sub.reduce((s, o) => s + o.subagent.stats.ms, 0);

      return {
        arm,
        pass: `${passed}/${sub.length} (${((passed / Math.max(1, sub.length)) * 100).toFixed(0)}%)`,
        avg_1st_in: avgFirstIn,
        cache_read: cachePct,
        turns: (totalTurns / Math.max(1, sub.length)).toFixed(1),
        calls: (totalCalls / Math.max(1, sub.length)).toFixed(1),
        total_cost: `$${totalCost.toFixed(4)}`,
        avg_time: `${(totalMs / Math.max(1, sub.length) / 1000).toFixed(1)}s`,
      };
    });

    console.log("\n=== Slice 1 Summary by Arm ===");
    table(summaryRows);

    // Per-scenario matrix
    const matrixRows = scenarios.map((sc) => {
      const row: Record<string, string | number> = { scenario: sc.id };
      for (const arm of arms) {
        const sub = outcomes.filter((o) => o.arm === arm && o.scenarioId === sc.id);
        const p = sub.filter((o) => o.pass).length;
        row[arm] = `${p}/${sub.length}`;
      }
      return row;
    });
    console.log("\n=== Pass Matrix by Scenario ===");
    table(matrixRows);
  });
}
