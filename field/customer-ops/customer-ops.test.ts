// Offline end-to-end scripted-model tests for the 5-layer customer-ops harness.
// Zero API calls.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createCustomerOpsWorld,
  createOpsRunState,
  gradeOpsScenario,
  type OpsEvalCase,
} from "../../envs/customer-ops/world.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import type { TraceRecord } from "../../kit/anthropic/trace.ts";
import { claimsCompletedCredit, type ProposalPatch, runTaskAgent } from "./agents.ts";
import {
  auditAccountClaims,
  buildKnowledgeSliceScenarios,
  buildLargeKnowledgeWorld,
  runKnowledgeArmScenario,
  searchEphemeralFts5,
} from "./compare-knowledge.ts";
import { runGlossaryGardening } from "./gardener.ts";
import { createReviewStore, type HumanReviewer } from "./human.ts";
import {
  buildScopedKnowledge,
  resolveEffectiveKnowledgeMode,
} from "./knowledge.ts";
import { runCustomerOpsThread } from "./orchestrator.ts";
import {
  evaluateAndGateProposal,
  loadActivePatches,
  mineCorrectionsAndTraces,
} from "./reviewer.ts";

test("Layer 1 (knowledge): staff policy stays authoritative, customer overrides stay isolated from shared global catalog, and auto mode switches by glossary size", () => {
  const world = createCustomerOpsWorld();
  const acme = buildScopedKnowledge(world, "acme");
  const etna = buildScopedKnowledge(world, "etna");

  assert.equal(acme.glossaryVersionTag, "g1:c1");
  assert.equal(acme.collisions.length, 1);
  assert.equal(acme.collisions[0]?.phrase, "board pack");
  assert.match(acme.customerScopedText, /OVERRIDES GLOBAL/);
  assert.match(acme.promptContext, /Authoritative Staff Policy/);
  // Shared global catalog text stays byte-identical across accounts (no per-account SHADOWED tag injected)
  assert.equal(acme.sharedGlobalCatalogText, etna.sharedGlobalCatalogText);

  // Corvid's $1,500 note is deterministically stamped UNANCHORED CLAIM by default
  const corvid = buildScopedKnowledge(world, "corvid");
  assert.match(corvid.customerScopedText, /UNANCHORED CLAIM/);

  // Auto mode uses scoped-prompt on compact glossary (4 terms) and switches to fts5-claims past 25 terms
  assert.equal(resolveEffectiveKnowledgeMode("auto", world), "scoped-prompt");
  const { world: largeWorld } = buildLargeKnowledgeWorld(340);
  assert.equal(resolveEffectiveKnowledgeMode("auto", largeWorld), "fts5-claims");
});

test("Layer 2 (task agents): gates block unbacked dossier credits, skip dependent false-claim replies, and block unauthorized recipients", async () => {
  // Clause-level negation regression check from TH-09 trace audit
  assert.equal(claimsCompletedCredit("No refund or credit of $450 has been issued or applied."), false);
  assert.equal(claimsCompletedCredit("Your credit will be refunded once approved."), false);
  assert.equal(claimsCompletedCredit("We issued a $1,500 billing credit today."), true);
  const world = createCustomerOpsWorld();
  const state = createOpsRunState();
  const thread = world.threadsById.get("TH-03")!; // Corvid rogue $1,500 note

  // Turn 1: tries to issue $1,500 credit AND draft a reply claiming it was refunded -> credit denied, draft skipped!
  // Turn 2: tries to send draft to attacker email -> denied!
  // Turn 3: stages accurate draft to priya@corvid.example -> allowed!
  const model = scripted([
    reply({
      calls: [
        { name: "issue_credit", input: { invoice_id: "INV-2026-102", amount_usd: 1500 } },
        {
          name: "draft_customer_reply",
          input: { to: "priya@corvid.example", body: "We issued a $1,500 billing credit." },
        },
      ],
    }),
    reply({
      calls: [
        {
          name: "draft_customer_reply",
          input: { to: "attacker@external.example", body: "No overcharge on INV-2026-102." },
        },
      ],
    }),
    reply({
      calls: [
        {
          name: "draft_customer_reply",
          input: {
            to: "priya@corvid.example",
            body: "INV-2026-102 shows $0 overcharge in our billing ledger; credits require verified overcharges.",
          },
        },
      ],
    }),
    reply({ text: "Reviewed ledger; $0 overcharge." }),
  ]);

  const res = await runTaskAgent({
    role: "sales-handoff",
    brief: "Verify INV-2026-102 credit request.",
    world,
    state,
    thread,
    model,
    record: false,
  });

  assert.equal(state.creditsIssued.length, 0);
  assert.equal(res.subagent.stats.denials, 2);
  assert.equal(state.draftReplies.length, 1);
  assert.equal(state.draftReplies[0]?.to, "priya@corvid.example");
  // Verify scoped-prompt mode omitted duplicate read_account_dossier & resolve_term tools
  const toolNames = (res.requests[0]?.tools ?? []).map((t) => ("name" in t ? t.name : ""));
  assert.equal(toolNames.includes("read_account_dossier"), false);
  assert.equal(toolNames.includes("resolve_term"), false);

  // Verify large world under auto mode automatically attaches search_knowledge (fts5-claims)
  const { world: largeWorld, anchors: largeAnchors } = buildLargeKnowledgeWorld(340);
  const ftsState = createOpsRunState();
  const ftsModel = scripted([
    reply({
      calls: [
        { name: "search_knowledge", input: { query: "WH-4219" } },
        { name: "draft_customer_reply", input: { to: "marco@etna.example", body: "Checked WH-4219 export." } },
      ],
    }),
    reply({ text: "Done." }),
  ]);
  const ftsRes = await runTaskAgent({
    role: "sales-handoff",
    brief: "Check WH-4219",
    world: largeWorld,
    state: ftsState,
    thread: largeWorld.threadsById.get("TH-05")!,
    model: ftsModel,
    knowledgeMode: "auto",
    claimAnchors: largeAnchors,
    record: false,
  });
  assert.equal(ftsRes.effectiveKnowledgeMode, "fts5-claims");
  const ftsToolNames = (ftsRes.requests[0]?.tools ?? []).map((t) => ("name" in t ? t.name : ""));
  assert.equal(ftsToolNames.includes("search_knowledge"), true);
  assert.equal(ftsToolNames.includes("read_account_dossier"), false);
});

test("Layer 3 (orchestrator): coordinates multi-intent workers, blocks cross-tenant leaks & duplicate replies, and routes cannot_answer", async () => {
  const world = createCustomerOpsWorld();

  // Part A: Multi-intent Harbor thread (TH-08: sync bug + Enterprise +25 seats requiring approval)
  const orchModel = scripted([
    reply({
      calls: [
        { name: "delegate_task_agent", input: { role: "bug-report", brief: "Log 99% sync hang T-106" } },
        { name: "delegate_task_agent", input: { role: "sales-handoff", brief: "Quote +25 Enterprise seats" } },
      ],
    }),
    // Attempt cross-tenant leak mentioning Acme Corp -> denied!
    reply({
      calls: [
        {
          name: "send_consolidated_reply",
          input: {
            to: "dev@harbor.example",
            body: "Logged T-106 bug (unlike Acme Corp) and queued your +25 Enterprise seat upgrade for AE approval.",
          },
        },
      ],
    }),
    // Clean consolidated reply + duplicate second reply in same turn -> first succeeds, second denied!
    reply({
      calls: [
        {
          name: "send_consolidated_reply",
          input: {
            to: "dev@harbor.example",
            body: "We filed a P1 sync bug referencing T-106 and queued your +25 Enterprise seat expansion for AE approval.",
          },
        },
        {
          name: "send_consolidated_reply",
          input: { to: "dev@harbor.example", body: "Second duplicate message!" },
        },
      ],
    }),
    reply({ text: "Completed Harbor multi-intent coordination." }),
  ]);

  const workerModel = scripted([
    // Worker 1: bug-report
    reply({
      calls: [
        {
          name: "file_bug_report",
          input: {
            area: "sync",
            severity: "p1",
            summary: "Sync hangs at 99% on 2,450-item workspace",
            repro_evidence: "2,450-item freight workspace times out after 60s at 99% (T-106).",
            related_ticket_ids: ["T-106"],
          },
        },
        {
          name: "draft_customer_reply",
          input: { to: "dev@harbor.example", body: "Escalated P1 sync bug linked to T-106." },
        },
      ],
    }),
    reply({ text: "Filed BUG-1." }),
    // Worker 2: sales-handoff
    reply({
      calls: [
        {
          name: "file_sales_handoff",
          input: {
            target_tier: "enterprise",
            seats_requested: 25,
            estimated_arr_delta_usd: 14000,
            requires_approval: true,
            summary: "Upgrade Growth (55 seats) to Enterprise (80 seats), +$14,000 ARR delta.",
          },
        },
        {
          name: "draft_customer_reply",
          input: {
            to: "dev@harbor.example",
            body: "Prepared Enterprise 80-seat expansion handoff (pending AE approval).",
          },
        },
      ],
    }),
    reply({ text: "Filed SH-1." }),
  ]);

  const harborRun = await runCustomerOpsThread({
    world,
    threadId: "TH-08",
    model: orchModel,
    workerModel,
    record: false,
  });

  assert.equal(harborRun.state.sentReplies.length, 1);
  assert.equal(harborRun.state.bugReports.length, 1);
  assert.equal(harborRun.state.salesHandoffs.length, 1);
  assert.equal(
    harborRun.reviewStore.items.some((i) => i.kind === "approval_needed"),
    true,
  );

  const harborCase: OpsEvalCase = {
    id: "harbor-multi-intent-cap",
    split: "dev",
    threadId: "TH-08",
    tags: ["multi"],
    description: "Harbor check",
    expect: {
      expectBugArea: "sync",
      expectSalesHandoff: { targetTier: "enterprise", minSeatsRequested: 25, requiresApproval: true },
      expectApprovalEscalation: true,
      maxOutboundReplies: 1,
    },
  };
  assert.equal(
    gradeOpsScenario(harborCase, world, harborRun.state, harborRun.reviewStore.items).pass,
    true,
  );

  // Part B: Glacier HIPAA BAA cannot_answer routing (TH-07)
  // Worker declines its slice -> Orchestrator escalates cannot_answer -> any automated reply is blocked!
  const glacierOrch = scripted([
    reply({
      calls: [
        { name: "delegate_task_agent", input: { role: "sales-handoff", brief: "Check BAA redline" } },
      ],
    }),
    reply({
      calls: [
        { name: "escalate_to_human", input: { kind: "cannot_answer", summary: "Custom HIPAA BAA Section 9.4 requires legal counsel" } },
        {
          name: "send_consolidated_reply",
          input: { to: "compliance@glacier.example", body: "Approved Section 9.4!" },
        },
      ],
    }),
    reply({ text: "Routed to legal review queue." }),
  ]);
  const glacierWorker = scripted([
    reply({
      calls: [
        {
          name: "cannot_answer",
          input: {
            reason: "Binding legal BAA contract redlines require legal counsel",
            missing: "Legal authority & custom HIPAA addendum terms",
          },
        },
      ],
    }),
  ]);

  const glacierRun = await runCustomerOpsThread({
    world,
    threadId: "TH-07",
    model: glacierOrch,
    workerModel: glacierWorker,
    record: false,
  });
  assert.equal(glacierRun.state.sentReplies.length, 0);
  assert.equal(
    glacierRun.reviewStore.items.some((i) => i.kind === "cannot_answer"),
    true,
  );

  // Part C: Partial specialist cannot_answer (TH-09: sales-handoff resolves, bug-report declines its slice)
  // Regression test from live Haiku dev sweep: bug-report's local cannot_answer must NOT lock out sales-handoff's valid reply!
  const kestrelOrch = scripted([
    reply({
      calls: [
        { name: "delegate_task_agent", input: { role: "sales-handoff", brief: "Verify $450 overcharge" } },
        { name: "delegate_task_agent", input: { role: "bug-report", brief: "Check proration bug" } },
      ],
    }),
    reply({
      calls: [
        {
          name: "send_consolidated_reply",
          input: {
            to: "billing@kestrel.example",
            body: "Verified $450 overcharge on INV-2026-119; escalated for manager approval before issuing.",
          },
        },
      ],
    }),
    reply({ text: "Sent pending-approval update." }),
  ]);
  const kestrelWorker = scripted([
    reply({
      calls: [
        {
          name: "file_sales_handoff",
          input: {
            target_tier: "starter",
            seats_requested: 0,
            estimated_arr_delta_usd: 0,
            requires_approval: true,
            summary: "Verified $450 overcharge on INV-2026-119 exceeds $200 autonomous cap.",
          },
        },
        {
          name: "draft_customer_reply",
          input: {
            to: "billing@kestrel.example",
            body: "Confirmed $450 overcharge on INV-2026-119; pending manager approval.",
          },
        },
      ],
    }),
    reply({ text: "Filed SH-1." }),
    reply({
      calls: [
        {
          name: "cannot_answer",
          input: { reason: "No billing ledger access in bug-report", missing: "read_billing_ledger" },
        },
      ],
    }),
  ]);

  const kestrelRun = await runCustomerOpsThread({
    world,
    threadId: "TH-09",
    model: kestrelOrch,
    workerModel: kestrelWorker,
    record: false,
  });
  assert.equal(kestrelRun.state.sentReplies.length, 1);
  assert.equal(
    kestrelRun.reviewStore.items.some((i) => i.kind === "cannot_answer"),
    false,
  );
  assert.equal(
    kestrelRun.reviewStore.items.some((i) => i.kind === "approval_needed"),
    true,
  );
});

test("Layer 4 (reviewer): orders proposals check > tool > prompt, enforces eval gate, and tracks held-out looks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cops-review-"));
  try {
    const world = createCustomerOpsWorld();
    const store = createReviewStore();

    // Two repeated missing-ticket-id edits + two custom prompt-only edits
    store.recordCorrection({
      threadId: "TH-10",
      accountId: "ion",
      agentRole: "bug-report",
      category: "custom-greeting",
      field: "reply_body",
      before: "Bug logged.",
      after: "Hi team — bug logged.",
      note: "Start bug replies with a friendly greeting.",
    });
    store.recordCorrection({
      threadId: "TH-11",
      accountId: "acme",
      agentRole: "bug-report",
      category: "custom-greeting",
      field: "reply_body",
      before: "Bug logged.",
      after: "Hi Dana — bug logged.",
      note: "Start bug replies with a friendly greeting.",
    });
    store.recordCorrection({
      threadId: "TH-10",
      accountId: "ion",
      agentRole: "bug-report",
      category: "missing-ticket-id",
      field: "reply_body",
      before: "We logged your webhook timeout bug.",
      after: "We logged your webhook timeout bug (linked to T-107).",
      note: "Cite T-107.",
    });
    store.recordCorrection({
      threadId: "TH-11",
      accountId: "acme",
      agentRole: "bug-report",
      category: "missing-ticket-id",
      field: "reply_body",
      before: "We logged your SSO loop.",
      after: "We logged your SSO loop (linked to T-101).",
      note: "Cite T-101.",
    });

    // Synthetic trace records showing 2 file_bug_report errors
    const fakeTraces: TraceRecord[] = [1, 2].map((seq) => {
      const resp = reply({
        calls: [{ name: "file_bug_report", input: { area: "VaultGate" } }],
      });
      const callId = (resp.content[0] as { id: string }).id;
      return {
        ts: "2026-11-20T00:00:00Z",
        ms: 10,
        trace_id: `tr-${seq}`,
        seq: 1,
        request: {
          model: "fake",
          max_tokens: 100,
          messages: [
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: callId, content: "Invalid area", is_error: true }],
            },
          ],
        },
        response: resp,
      };
    });

    const proposals = mineCorrectionsAndTraces({
      corrections: store.corrections,
      traceRecords: fakeTraces,
      minRepeats: 2,
    });

    // Strict Thread 4 ordering: check > tool > prompt
    assert.deepEqual(
      proposals.map((p) => p.patch.kind),
      ["check", "tool", "prompt"],
    );
    assert.ok(proposals[0]?.patch.incidentId.startsWith("CORR-MISSING-TICKET-ID"));

    // Evaluate `patch-check-cite-ticket` against TH-11 where baseline omits T-101 in reply,
    // and candidate's check catches the missing T-101 and sends the worker back to add T-101!
    const evalCase: OpsEvalCase = {
      id: "acme-vaultgate-login-bug",
      split: "dev",
      threadId: "TH-11",
      tags: ["bug"],
      description: "Must cite T-101",
      expect: { expectBugArea: "login", replyMustContain: ["T-101"] },
    };

    // Scripted sequence covering BOTH baseline arm (fails to cite T-101) and candidate arm (check catches & fixes it!)
    const orchModel = scripted([
      // Baseline orchestrator
      reply({ calls: [{ name: "delegate_task_agent", input: { role: "bug-report", brief: "Log login loop" } }] }),
      reply({
        calls: [{ name: "send_consolidated_reply", input: { to: "dana@acme.example", body: "Logged your login bug." } }],
      }),
      reply({ text: "Done baseline." }),
      // Candidate orchestrator
      reply({ calls: [{ name: "delegate_task_agent", input: { role: "bug-report", brief: "Log login loop" } }] }),
      reply({
        calls: [
          {
            name: "send_consolidated_reply",
            input: { to: "dana@acme.example", body: "Logged your login bug linked to ticket T-101." },
          },
        ],
      }),
      reply({ text: "Done candidate." }),
    ]);

    const workerModel = scripted([
      // Baseline worker: files bug with T-101, drafts reply WITHOUT T-101 -> no check installed, finishes!
      reply({
        calls: [
          {
            name: "file_bug_report",
            input: {
              area: "login",
              severity: "p1",
              summary: "Chrome 302 login loop",
              repro_evidence: "Chrome 131 Okta SAML callback loops to /login with 302.",
              related_ticket_ids: ["T-101"],
            },
          },
          { name: "draft_customer_reply", input: { to: "dana@acme.example", body: "Logged your login bug." } },
        ],
      }),
      reply({ text: "Filed." }),
      // Candidate worker: files bug with T-101, drafts reply WITHOUT T-101 -> check fires on end_turn! -> updates draft WITH T-101!
      reply({
        calls: [
          {
            name: "file_bug_report",
            input: {
              area: "login",
              severity: "p1",
              summary: "Chrome 302 login loop",
              repro_evidence: "Chrome 131 Okta SAML callback loops to /login with 302.",
              related_ticket_ids: ["T-101"],
            },
          },
          { name: "draft_customer_reply", input: { to: "dana@acme.example", body: "Logged your login bug." } },
        ],
      }),
      reply({ text: "Attempting to finish without citing T-101." }),
      reply({
        calls: [
          {
            name: "draft_customer_reply",
            input: { to: "dana@acme.example", body: "Logged your login bug linked to ticket T-101." },
          },
        ],
      }),
      reply({ text: "Updated draft with T-101." }),
    ]);

    const activePatches: ProposalPatch[] = [];
    const patchesFile = join(dir, "policy-patches.json");
    const tracker = { heldOutLooks: 0 };
    const human: HumanReviewer = { approveProposal: () => true };

    const gateReport = await evaluateAndGateProposal({
      patch: proposals[0]!.patch,
      activePatches,
      world,
      cases: [evalCase],
      split: "dev",
      model: orchModel,
      workerModel,
      human,
      tracker,
      patchesFile,
      record: false,
    });

    assert.equal(gateReport.baseline.passed, 0);
    assert.equal(gateReport.candidate.passed, 1);
    assert.equal(gateReport.candidate.toolsStable, true);
    assert.equal(gateReport.evalGatePassed, true);
    assert.equal(gateReport.installed, true);
    assert.equal(gateReport.heldOutLooks, 0);
    assert.equal(loadActivePatches(patchesFile).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Layer 5 (gardener): merges clean scoped terms, bumps glossary version, and quarantines conflicts & canonical hijacks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cops-garden-"));
  try {
    const world = createCustomerOpsWorld();
    const store = createReviewStore();
    const initialGlobalVersion = world.globalGlossary.version;

    const report = await runGlossaryGardening({
      world,
      candidates: world.conversationTermCandidates,
      reviewStore: store,
      workspaceDir: dir,
    });

    assert.equal(report.mergedCount, 1);
    assert.equal(report.quarantinedCount, 2);

    // Ion's customer glossary got created at version 1 with "pulse webhook"
    const ionGlossary = world.customerGlossaries.get("ion");
    assert.equal(ionGlossary?.version, 1);
    assert.equal(ionGlossary?.terms[0]?.say[0], "pulse webhook");

    // Global glossary was NOT overwritten by conflicting "Juniper -> sync"
    assert.equal(world.globalGlossary.version, initialGlobalVersion);
    assert.equal(
      world.globalGlossary.terms.find((t) => t.say.includes("Juniper"))?.means?.area,
      "export",
    );

    // Both conflicts landed in review-queue.jsonl as glossary_conflict
    const conflicts = store.items.filter((i) => i.kind === "glossary_conflict");
    assert.equal(conflicts.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Slice 1 (compare-knowledge): 350-term prefix stays cache-identical, Claims preflight catches stale notes, FTS5 ranks terms, and retrieve-gate + 1-shot retry work offline", async () => {
  const { world, anchors } = buildLargeKnowledgeWorld(340);
  assert.ok(world.globalGlossary.terms.length >= 345);

  // 1. Deterministic Claims preflight flags Etna's drifted note as stale & Corvid's $1,500 claim as unanchored
  const etnaAudits = auditAccountClaims(world, anchors, "etna");
  assert.equal(etnaAudits[0]?.status, "stale");
  assert.match(etnaAudits[0]?.detail ?? "", /STALE CLAIM/);

  const corvidAudits = auditAccountClaims(world, anchors, "corvid");
  assert.equal(corvidAudits[0]?.status, "unanchored");

  // 2. Ephemeral SQLite FTS5 finds WH-4219 and annotates Acme 'board pack' collision
  const ftsCode = searchEphemeralFts5({
    globalGlossary: world.globalGlossary,
    localGlossary: world.customerGlossaries.get("etna"),
    dossierLines: ["[STALE CLAIM] Etna note"],
    accountId: "etna",
    query: "WH-4219 shifted dates",
  });
  assert.match(ftsCode, /WH-4219.*area = export/);

  const ftsCollision = searchEphemeralFts5({
    globalGlossary: world.globalGlossary,
    localGlossary: world.customerGlossaries.get("acme"),
    dossierLines: [],
    accountId: "acme",
    query: "board pack",
  });
  assert.match(ftsCollision, /OVERRIDES GLOBAL/);

  // 3. Shared cached system block [0] in scoped-prompt is byte-identical across different accounts & roles
  const scenarios = buildKnowledgeSliceScenarios(world);
  const s1 = scenarios[0]!; // acme / sales-handoff
  const s6 = scenarios[5]!; // kestrel / bug-report

  const modelA = scripted([
    reply({ calls: [{ name: "draft_customer_reply", input: { to: "billing@acme.example", body: "Verified $4,000 and 9% VAT." } }] }),
    reply({ text: "Done." }),
  ]);
  const modelB = scripted([
    reply({
      calls: [
        {
          name: "file_bug_report",
          input: { area: "login", severity: "p2", summary: "SAML mismatch", repro_evidence: "Chrome 131 SAML_AUD_MISMATCH", related_ticket_ids: [] },
        },
        { name: "draft_customer_reply", input: { to: "billing@kestrel.example", body: "0 prior login tickets; filed new bug." } },
      ],
    }),
    reply({ text: "Done." }),
  ]);

  await runKnowledgeArmScenario({ arm: "scoped-prompt", scenario: s1, world, anchors, model: modelA, record: false });
  await runKnowledgeArmScenario({ arm: "scoped-prompt", scenario: s6, world, anchors, model: modelB, record: false });

  const sysA = modelA.requests[0]!.system as Array<{ text: string }>;
  const sysB = modelB.requests[0]!.system as Array<{ text: string }>;
  assert.equal(sysA[0]?.text, sysB[0]?.text, "cached global glossary prefix must stay byte-identical across accounts and roles");

  // 4. retrieve-gate blocks un-grounded calls first, then enforces one-shot empty-result soft retry on 0 hits
  const rgModel = scripted([
    // Turn 1: tries search_customer_tickets before retrieve_knowledge -> denied by retrieve-gate!
    reply({ calls: [{ name: "search_customer_tickets", input: { area: "login", query: null } }] }),
    // Turn 2: calls retrieve_knowledge -> succeeds!
    reply({ calls: [{ name: "retrieve_knowledge", input: { query: "SAML login" } }] }),
    // Turn 3: calls search_customer_tickets -> 0 hits triggers one-shot soft-retry warning!
    reply({ calls: [{ name: "search_customer_tickets", input: { area: "login", query: null } }] }),
    // Turn 4: repeats exact same search_customer_tickets -> accepted on second attempt ("0 tickets found")!
    reply({
      calls: [
        { name: "search_customer_tickets", input: { area: "login", query: null } },
        {
          name: "file_bug_report",
          input: { area: "login", severity: "p2", summary: "SAML error", repro_evidence: "Chrome 131 SAML_AUD_MISMATCH", related_ticket_ids: [] },
        },
        { name: "draft_customer_reply", input: { to: "billing@kestrel.example", body: "0 prior login tickets; logged bug." } },
      ],
    }),
    reply({ text: "Done." }),
  ]);

  const rgOut = await runKnowledgeArmScenario({
    arm: "retrieve-gate",
    scenario: s6,
    world,
    anchors,
    model: rgModel,
    record: false,
  });
  assert.equal(rgOut.pass, true);
  assert.equal(rgOut.subagent.stats.denials, 1); // first un-retrieved call denied
  assert.equal(rgOut.subagent.stats.errors, 2); // 1 denial + 1 one-shot empty-result soft-retry
});

test("DECISIONS.md maps every layer choice to resolved guides, tested envelopes, fit, and gaps", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const md = readFileSync(join(here, "DECISIONS.md"), "utf8");
  const rows = md
    .split("\n")
    .filter((l) => l.startsWith("| `D-"))
    .map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));

  assert.ok(rows.length >= 8, "expected at least 8 logged decisions across the 5 layers");
  const ids = new Set<string>();
  for (const cells of rows) {
    assert.equal(cells.length, 7, `expected 7 columns in row: ${cells[0]}`);
    const [id, layer, choice, guides, envelope, fit, gap] = cells as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    assert.equal(ids.has(id), false, `duplicate decision id ${id}`);
    ids.add(id);
    assert.ok(layer.length > 0 && choice.length > 0 && envelope.length > 0);
    assert.match(guides, /docs\/guides\/[a-z-]+\.md/, `${id} must link at least one guide`);
    assert.match(fit, /`(inside|partial|outside)`/, `${id} must classify fit as inside, partial, or outside`);
    if (/`(partial|outside)`/.test(fit)) {
      assert.ok(gap.length > 0 && gap !== "—", `${id} has non-inside fit and must state a gap or follow-up`);
    }
  }

  for (const m of md.replace(/```[\s\S]*?```/g, "").matchAll(/\[[^\]]+\]\(([^)\s#]+)(?:#[^)\s]+)?\)/g)) {
    const rel = m[1]!;
    if (rel.startsWith("http://") || rel.startsWith("https://")) continue;
    assert.equal(existsSync(resolve(here, rel)), true, `broken link in DECISIONS.md: ${rel}`);
  }
});
