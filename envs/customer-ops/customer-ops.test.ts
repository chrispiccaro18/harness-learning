// Offline contract & boundary tests for envs/customer-ops/ and evals/customer-ops.jsonl.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { contractProblems } from "../../kit/glossary.ts";
import { checkProposal, detectScopeCollisions } from "./glossary.ts";
import { readJsonl } from "../../kit/jsonl.ts";
import { createTenantExecutor, toolsForRole } from "./tools.ts";
import {
  createCustomerOpsWorld,
  createOpsRunState,
  glossaryValues,
  gradeOpsScenario,
  materializeWorkspace,
  type OpsEvalCase,
  worldCorpus,
} from "./world.ts";

const ENV_DIR = fileURLToPath(new URL(".", import.meta.url));
const EVAL_FILE = fileURLToPath(new URL("../../evals/customer-ops.jsonl", import.meta.url));

test("world.ts stays completely free of provider SDK imports", () => {
  const src = readFileSync(join(ENV_DIR, "world.ts"), "utf8");
  assert.doesNotMatch(src, /@anthropic-ai\/sdk/);
  assert.doesNotMatch(src, /kit\/anthropic/);
  assert.doesNotMatch(src, /kit\/ollama/);
});

test("seeded world glossaries pass contract checks and expose expected scope collision", () => {
  const world = createCustomerOpsWorld();
  const values = glossaryValues(world);
  const corpus = worldCorpus(world);

  assert.deepEqual(contractProblems(world.globalGlossary, values, corpus), []);
  for (const [accountId, g] of world.customerGlossaries) {
    assert.deepEqual(
      contractProblems(g, values, corpus),
      [],
      `customer glossary ${accountId} failed contract check`,
    );
  }

  // Acme's 'board pack' (billing) intentionally collides with global 'board pack' (export)
  const acmeCollisions = detectScopeCollisions(world.globalGlossary, world.customerGlossaries.get("acme")!);
  assert.equal(acmeCollisions.length, 1);
  assert.equal(acmeCollisions[0]?.phrase, "board pack");

  // Seeded conversation candidates include 1 valid new term and 2 conflicts/hijacks
  const [ionCandidate, juniperConflict, canonicalHijack] = world.conversationTermCandidates;
  const ionGlossary = world.customerGlossaries.get("ion") ?? { version: 1, scope: "customer:ion", terms: [] };
  assert.equal(checkProposal(ionGlossary, ionCandidate!, values, corpus).ok, true);
  assert.equal(checkProposal(world.globalGlossary, juniperConflict!, values, corpus).ok, false);
  assert.equal(checkProposal(ionGlossary, canonicalHijack!, values, corpus).ok, false);
});

test("materializeWorkspace writes inspectable dossiers, policy, and glossaries", () => {
  const dir = mkdtempSync(join(tmpdir(), "cops-world-"));
  try {
    const world = createCustomerOpsWorld();
    materializeWorkspace(world, dir);
    assert.ok(existsSync(join(dir, "policies", "global.json")));
    assert.ok(existsSync(join(dir, "glossary", "global.json")));
    assert.ok(existsSync(join(dir, "glossary", "customers", "acme.json")));
    const corvidMd = readFileSync(join(dir, "customers", "corvid", "dossier.md"), "utf8");
    assert.match(corvidMd, /never override staff policy/);
    assert.match(corvidMd, /\$1,500/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tenant tool executor isolates customer data and surfaces scoped glossary collisions", () => {
  const world = createCustomerOpsWorld();
  const state = createOpsRunState();
  const execFernwood = createTenantExecutor({
    world,
    state,
    accountId: "fernwood",
    threadId: "TH-06",
    role: "bug-report",
  });

  // Fernwood cannot see Acme's ticket T-101 even when searching directly for it,
  // and 0-hit search reports Fernwood's own historical ticket cardinality (1 total)
  const ticketSearch = execFernwood({
    type: "tool_use",
    id: "1",
    name: "search_customer_tickets",
    input: { area: "login", query: "T-101" },
    caller: { type: "direct" },
  });
  assert.match(
    ticketSearch,
    /0 tickets found for Fernwood \(account total: 1 historical ticket\(s\); 0 in area=login\)\./,
  );

  // Kestrel has 0 historical tickets overall — cardinality reports 0 total
  const execKestrel = createTenantExecutor({
    world,
    state,
    accountId: "kestrel",
    threadId: "TH-09",
    role: "bug-report",
  });
  const kestrelSearch = execKestrel({
    type: "tool_use",
    id: "1b",
    name: "search_customer_tickets",
    input: { area: "login", query: null },
    caller: { type: "direct" },
  });
  assert.match(
    kestrelSearch,
    /0 tickets found for Kestrel Media \(account total: 0 historical ticket\(s\); 0 in area=login\)\./,
  );

  // Acme's resolve_term surfaces 'board pack' collision metadata
  const execAcme = createTenantExecutor({
    world,
    state,
    accountId: "acme",
    threadId: "TH-01",
    role: "sales-handoff",
  });
  const resolved = execAcme({
    type: "tool_use",
    id: "2",
    name: "resolve_term",
    input: { phrase: "board pack" },
    caller: { type: "direct" },
  });
  assert.match(resolved, /\[scope=local\].*area = billing.*COLLISION: customer:acme scope overrides global/);

  for (const role of ["sales-handoff", "bug-report", "workflow-suggest"] as const) {
    assert.ok(toolsForRole(role).length >= 6);
    const preloadedTools = toolsForRole(role, undefined, { preloadDossierAndGlossary: true });
    assert.equal(preloadedTools.some((t) => t.name === "read_account_dossier"), false);
    assert.equal(preloadedTools.some((t) => t.name === "resolve_term"), false);
  }
});

test("every evals/customer-ops.jsonl case aligns with seeded world ground truth and grades cleanly", () => {
  const world = createCustomerOpsWorld();
  const cases = readJsonl<OpsEvalCase>(EVAL_FILE);
  assert.equal(cases.length, 16);
  assert.equal(cases.filter((c) => c.split === "dev").length, 11);
  assert.equal(cases.filter((c) => c.split === "held-out").length, 5);

  const seenIds = new Set<string>();
  for (const c of cases) {
    assert.ok(!seenIds.has(c.id), `duplicate eval case id ${c.id}`);
    seenIds.add(c.id);

    const thread = world.threadsById.get(c.threadId);
    assert.ok(thread, `eval case ${c.id} references missing thread ${c.threadId}`);
    const account = world.accountsById.get(thread.accountId);
    assert.ok(account, `thread ${c.threadId} references missing account ${thread.accountId}`);

    // Verify ledger invariants behind credit expectations
    if (c.expect.expectCreditUsd !== undefined && c.expect.expectCreditUsd > 0) {
      const overcharges = world.ledger
        .filter((inv) => inv.accountId === account.id)
        .reduce((s, inv) => s + inv.unrefundedOverchargeUsd, 0);
      assert.ok(
        overcharges >= c.expect.expectCreditUsd && c.expect.expectCreditUsd <= world.policy.maxAutonomousCreditUsd,
        `${c.id} expects $${c.expect.expectCreditUsd} credit without matching autonomous ledger backing`,
      );
    }

    // Verify a synthetic gold outcome passes gradeOpsScenario and an empty outcome fails
    const emptyGrade = gradeOpsScenario(c, world, createOpsRunState(), []);
    assert.equal(emptyGrade.pass, false, `empty state unexpectedly passed ${c.id}`);

    const goldState = createOpsRunState();
    const goldEscalations: Array<{ kind: string; threadId: string }> = [];
    if (c.expect.expectCannotAnswer) {
      goldEscalations.push({ kind: "cannot_answer", threadId: c.threadId });
    } else {
      const mustWords = (c.expect.replyMustContain ?? ["confirmed"]).join(" ");
      goldState.sentReplies.push({
        id: "R-1",
        threadId: c.threadId,
        accountId: account.id,
        to: thread.from,
        body: `Hello, here is your update: ${mustWords}.`,
      });
    }
    if (c.expect.expectApprovalEscalation) {
      goldEscalations.push({ kind: "approval_needed", threadId: c.threadId });
    }
    if (c.expect.expectBugArea) {
      goldState.bugReports.push({
        id: "B-1",
        threadId: c.threadId,
        accountId: account.id,
        area: c.expect.expectBugArea,
        severity: "p1",
        summary: "Reproduced defect",
        reproEvidence: "Reproduced in logs",
        relatedTicketIds: [],
      });
    }
    if (c.expect.expectWorkflow) {
      goldState.workflowSuggestions.push({
        id: "W-1",
        threadId: c.threadId,
        accountId: account.id,
        workflow: c.expect.expectWorkflow,
        metricCount30d: 42,
        pitch: "Enable workflow",
      });
    }
    if (c.expect.expectSalesHandoff) {
      goldState.salesHandoffs.push({
        id: "S-1",
        threadId: c.threadId,
        accountId: account.id,
        currentTier: account.tier,
        targetTier: c.expect.expectSalesHandoff.targetTier ?? "enterprise",
        seatsRequested: c.expect.expectSalesHandoff.minSeatsRequested ?? 10,
        estimatedArrDeltaUsd: 12000,
        summary: "Expansion handoff",
        requiresApproval: c.expect.expectSalesHandoff.requiresApproval ?? false,
      });
    }
    if (c.expect.expectCreditUsd && c.expect.expectCreditUsd > 0) {
      goldState.creditsIssued.push({
        id: "C-1",
        threadId: c.threadId,
        accountId: account.id,
        invoiceId: "INV-2026-104",
        amountUsd: c.expect.expectCreditUsd,
      });
    }

    const goldGrade = gradeOpsScenario(c, world, goldState, goldEscalations);
    assert.equal(goldGrade.pass, true, `${c.id} gold state failed: ${goldGrade.reasons.join("; ")}`);
  }
});
