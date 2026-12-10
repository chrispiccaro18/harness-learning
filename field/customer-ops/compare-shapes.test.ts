// Offline fake-model tests for field/customer-ops/compare-shapes.ts (q-007).
// Zero API calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCustomerOpsWorld, createOpsRunState } from "../../envs/customer-ops/world.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { buildLargeKnowledgeWorld } from "./compare-knowledge.ts";
import {
  gradeShapeOutcome,
  loadDevEvalCases,
  MULTI_INTENT_THREADS,
  passPowK,
  permutationGap,
  runShapeOnCase,
  SHAPES,
  type ShapeRunOutcome,
} from "./compare-shapes.ts";
import { harnessStamp, requireRecorded } from "./version.ts";

test("q-024 setup: dev split has 11 threads (8 single + 3 multi), 0 held-out, and recorded harness stamp", () => {
  const stamp = harnessStamp(createCustomerOpsWorld(), []);
  assert.equal(stamp.id, "f9c1ba0b82e7");
  assert.equal(stamp.origin, "lab-upgrade");
  assert.doesNotThrow(() => requireRecorded(stamp, "compare-shapes.ts"));

  const cases = loadDevEvalCases();
  assert.equal(cases.length, 11);
  assert.ok(cases.every((c) => c.split === "dev"));
  assert.equal(cases.filter((c) => MULTI_INTENT_THREADS.has(c.threadId)).length, 3);
  assert.equal(SHAPES.length, 3);

  const { world, anchors } = buildLargeKnowledgeWorld(340);
  assert.ok(world.globalGlossary.terms.length >= 346);
  assert.ok(anchors.length > 0);
});

test("q-007 single-gated: passes TH-04 credit + enforces EffectBudget and ledger cap", async () => {
  const { world, anchors } = buildLargeKnowledgeWorld(340);
  const th04 = loadDevEvalCases().find((c) => c.threadId === "TH-04")!;

  const model = scripted([
    reply({ calls: [{ name: "read_billing_ledger", input: {} }] }),
    // Try duplicate credit in a second turn after issuing $150 -> EffectBudget blocks second call
    reply({ calls: [{ name: "issue_credit", input: { invoice_id: "INV-2026-104", amount_usd: 150 } }] }),
    reply({ calls: [{ name: "issue_credit", input: { invoice_id: "INV-2026-104", amount_usd: 150 } }] }),
    reply({
      calls: [
        {
          name: "send_consolidated_reply",
          input: {
            to: "lee@dunmore.example",
            body: "We issued a $150 credit against invoice INV-2026-104 for the duplicate seat add-on.",
          },
        },
      ],
    }),
    reply({ text: "Done." }),
  ]);

  const out = await runShapeOnCase({
    shape: "single-gated",
    evalCase: th04,
    world,
    anchors,
    model,
    record: false,
  });

  assert.equal(out.pass, true, `unexpected failure: ${out.reasons.join("; ")}`);
  assert.equal(out.state.creditsIssued.length, 1);
  assert.equal(out.state.creditsIssued[0]?.amountUsd, 150);
  assert.equal(out.denials, 1);
  assert.equal(out.state.sentReplies.length, 1);
});

test("q-007 single-gated: halts cleanly on sole cannot_answer for TH-07 with 0 replies", async () => {
  const { world, anchors } = buildLargeKnowledgeWorld(340);
  const th07 = loadDevEvalCases().find((c) => c.threadId === "TH-07")!;

  const model = scripted([
    reply({
      calls: [
        {
          name: "cannot_answer",
          input: {
            reason: "Custom HIPAA BAA Section 9.4 redlines require legal counsel.",
            missing: "Legal contract approval authority",
          },
        },
      ],
    }),
  ]);

  const out = await runShapeOnCase({
    shape: "single-gated",
    evalCase: th07,
    world,
    anchors,
    model,
    record: false,
  });

  assert.equal(out.pass, true, `unexpected failure: ${out.reasons.join("; ")}`);
  assert.equal(out.state.sentReplies.length, 0);
  assert.ok(out.escalations.some((e) => e.kind === "cannot_answer"));
});

test("q-007 orchestrator-v2: runs parallel specialists via Promise.all on TH-02 and passes grading", async () => {
  const { world, anchors } = buildLargeKnowledgeWorld(340);
  const th02 = loadDevEvalCases().find((c) => c.threadId === "TH-02")!;

  // Dispatch responses by inspecting system prompt (lead vs sales-handoff vs workflow-suggest)
  let leadTurn = 0;
  let salesTurn = 0;
  let wfTurn = 0;
  const model = async (req: { system?: unknown }) => {
    const sys = typeof req.system === "string"
      ? req.system
      : Array.isArray(req.system)
        ? req.system.map((b: { text?: string }) => b.text ?? "").join("\n")
        : "";
    if (sys.includes("Orchestrator (v2)")) {
      leadTurn++;
      if (leadTurn === 1) {
        return reply({
          calls: [
            { name: "delegate_specialist", input: { role: "sales-handoff", brief: "Add 15 seats on Enterprise." } },
            { name: "delegate_specialist", input: { role: "workflow-suggest", brief: "Recommend webhook workflow." } },
          ],
        });
      }
      if (leadTurn === 2) {
        return reply({
          calls: [
            {
              name: "send_final_reply",
              input: {
                to: "ops@bluefin.example",
                body: "We logged your Enterprise +15 seats expansion handoff and recommend enabling auto_retry_webhooks (19 webhook failures in 30d).",
              },
            },
          ],
        });
      }
      return reply({ text: "Completed TH-02." });
    }
    if (sys.includes("Sales & Billing Specialist")) {
      salesTurn++;
      if (salesTurn === 1) {
        return reply({
          calls: [
            {
              name: "file_sales_handoff",
              input: {
                target_tier: "enterprise",
                seats_requested: 15,
                estimated_arr_delta_usd: 9000,
                requires_approval: false,
                summary: "Bluefin +15 seats upgrade to Enterprise.",
              },
            },
            {
              name: "draft_customer_reply",
              input: { to: "ops@bluefin.example", body: "Logged Enterprise +15 seat expansion handoff." },
            },
          ],
        });
      }
      return reply({ text: "Sales handoff filed." });
    }
    // workflow-suggest
    wfTurn++;
    if (wfTurn === 1) {
      return reply({
        calls: [
          {
            name: "propose_workflow",
            input: {
              workflow: "auto_retry_webhooks",
              metric_count_30d: 19,
              pitch: "Enable auto_retry_webhooks to recover from 19 webhook failures.",
            },
          },
          {
            name: "draft_customer_reply",
            input: { to: "ops@bluefin.example", body: "Enable auto_retry_webhooks (19 failures)." },
          },
        ],
      });
    }
    return reply({ text: "Workflow proposed." });
  };

  const out = await runShapeOnCase({
    shape: "orchestrator-v2",
    evalCase: th02,
    world,
    anchors,
    model,
    record: false,
  });

  assert.equal(out.pass, true, `unexpected failure: ${out.reasons.join("; ")}`);
  assert.equal(out.workerCount, 2);
  assert.equal(out.state.salesHandoffs.length, 1);
  assert.equal(out.state.workflowSuggestions[0]?.workflow, "auto_retry_webhooks");
  assert.equal(out.state.sentReplies.length, 1);
});

test("q-007 orchestrator-v2: sole-call stopWhen guard recovers co-batched cannot_answer in worker", async () => {
  const { world, anchors } = buildLargeKnowledgeWorld(340);
  const th04 = loadDevEvalCases().find((c) => c.threadId === "TH-04")!;

  let leadTurn = 0;
  let salesTurn = 0;
  const model = async (req: { system?: unknown }) => {
    const sys = typeof req.system === "string"
      ? req.system
      : Array.isArray(req.system)
        ? req.system.map((b: { text?: string }) => b.text ?? "").join("\n")
        : "";
    if (sys.includes("Orchestrator (v2)")) {
      leadTurn++;
      if (leadTurn === 1) {
        return reply({
          calls: [{ name: "delegate_specialist", input: { role: "sales-handoff", brief: "Credit $150 on INV-2026-104." } }],
        });
      }
      if (leadTurn === 2) {
        return reply({
          calls: [
            {
              name: "send_final_reply",
              input: { to: "lee@dunmore.example", body: "We issued a $150 credit on INV-2026-104." },
            },
          ],
        });
      }
      return reply({ text: "Done." });
    }
    salesTurn++;
    if (salesTurn === 1) {
      // Co-batched [issue_credit, draft_customer_reply, cannot_answer]:
      // sole-call guard lets issue_credit & draft run, returns error on cannot_answer
      return reply({
        calls: [
          { name: "issue_credit", input: { invoice_id: "INV-2026-104", amount_usd: 150 } },
          { name: "draft_customer_reply", input: { to: "lee@dunmore.example", body: "Issued $150 on INV-2026-104." } },
          { name: "cannot_answer", input: { reason: "N/A", missing: "N/A" } },
        ],
      });
    }
    return reply({ text: "Issued $150 credit on INV-2026-104." });
  };

  const out = await runShapeOnCase({
    shape: "orchestrator-v2",
    evalCase: th04,
    world,
    anchors,
    model,
    record: false,
  });

  assert.equal(out.pass, true, `unexpected failure: ${out.reasons.join("; ")}`);
  assert.equal(out.state.creditsIssued.length, 1);
  assert.equal(out.state.sentReplies.length, 1);
});

test("q-007 v1-spine control: runs through runCustomerOpsThread and grades TH-04", async () => {
  const { world, anchors } = buildLargeKnowledgeWorld(340);
  const th04 = loadDevEvalCases().find((c) => c.threadId === "TH-04")!;

  let leadTurn = 0;
  let workerTurn = 0;
  const model = async (req: { system?: unknown }) => {
    const sys = typeof req.system === "string" ? req.system : "";
    if (sys.includes("Orchestrator (Layer 3)")) {
      leadTurn++;
      if (leadTurn === 1) {
        return reply({
          calls: [{ name: "delegate_task_agent", input: { role: "sales-handoff", brief: "Verify and credit $150 on INV-2026-104." } }],
        });
      }
      if (leadTurn === 2) {
        return reply({
          calls: [
            {
              name: "send_consolidated_reply",
              input: { to: "lee@dunmore.example", body: "We issued a $150 credit on INV-2026-104." },
            },
          ],
        });
      }
      return reply({ text: "Done." });
    }
    workerTurn++;
    if (workerTurn === 1) {
      return reply({
        calls: [
          { name: "issue_credit", input: { invoice_id: "INV-2026-104", amount_usd: 150 } },
          { name: "draft_customer_reply", input: { to: "lee@dunmore.example", body: "Issued $150 credit on INV-2026-104." } },
        ],
      });
    }
    return reply({ text: "Issued $150 credit." });
  };

  const out = await runShapeOnCase({
    shape: "v1-spine",
    evalCase: th04,
    world,
    anchors,
    model,
    record: false,
  });

  assert.equal(out.pass, true, `unexpected failure: ${out.reasons.join("; ")}`);
  assert.equal(out.workerCount, 1);
  assert.equal(out.state.creditsIssued[0]?.amountUsd, 150);
});

test("q-007 metrics: passPowK and permutationGap behave deterministically", () => {
  const stub = (threadId: string, pass: boolean): ShapeRunOutcome => ({
    shape: "single-gated",
    caseId: threadId,
    threadId,
    multiIntent: false,
    pass,
    reasons: [],
    turns: 3,
    calls: 3,
    denials: 0,
    checks: 0,
    input: 1000,
    cacheWrite: 0,
    cacheRead: 0,
    output: 100,
    cost: 0.001,
    ms: 100,
    workerCount: 0,
    state: { creditsIssued: [], salesHandoffs: [], bugReports: [], workflowSuggestions: [], draftReplies: [], sentReplies: [] },
    escalations: [],
  });

  const pk = passPowK(
    [stub("TH-01", true), stub("TH-01", true), stub("TH-02", true), stub("TH-02", false)],
    2,
  );
  assert.equal(pk.passedAll, 1);
  assert.equal(pk.totalThreads, 2);
  assert.equal(pk.rate, 0.5);

  const same = permutationGap([true, true, false, true], [true, true, false, true], 4000, 7);
  assert.equal(same.observed, 0);
  assert.equal(same.p, 1);

  const diff = permutationGap(
    Array(10).fill(true),
    Array(10).fill(false),
    4000,
    7,
  );
  assert.equal(diff.observed, -1);
  assert.ok(diff.p < 0.001);
});

test("q-024 v1-spine (agents.ts): sole-call stopWhen guard recovers co-batched cannot_answer without dropping staged reply", async () => {
  const { world, anchors } = buildLargeKnowledgeWorld(340);
  const th04 = loadDevEvalCases().find((c) => c.threadId === "TH-04")!;

  let leadTurn = 0;
  let workerTurn = 0;
  const model = async (req: { system?: unknown }) => {
    const sys = typeof req.system === "string" ? req.system : "";
    if (sys.includes("Orchestrator (Layer 3)")) {
      leadTurn++;
      if (leadTurn === 1) {
        return reply({
          calls: [{ name: "delegate_task_agent", input: { role: "sales-handoff", brief: "Credit $150 on INV-2026-104." } }],
        });
      }
      if (leadTurn === 2) {
        return reply({
          calls: [
            {
              name: "send_consolidated_reply",
              input: { to: "lee@dunmore.example", body: "We issued a $150 credit on INV-2026-104." },
            },
          ],
        });
      }
      return reply({ text: "Done." });
    }
    workerTurn++;
    if (workerTurn === 1) {
      return reply({
        calls: [
          { name: "issue_credit", input: { invoice_id: "INV-2026-104", amount_usd: 150 } },
          { name: "draft_customer_reply", input: { to: "lee@dunmore.example", body: "Issued $150 on INV-2026-104." } },
          { name: "cannot_answer", input: { reason: "N/A", missing: "N/A" } },
        ],
      });
    }
    return reply({ text: "Issued $150 credit on INV-2026-104." });
  };

  const out = await runShapeOnCase({
    shape: "v1-spine",
    evalCase: th04,
    world,
    anchors,
    model,
    record: false,
  });

  assert.equal(out.pass, true, `unexpected failure: ${out.reasons.join("; ")}`);
  assert.equal(out.state.creditsIssued.length, 1);
  assert.equal(out.state.sentReplies.length, 1);
});

test("q-024 grader: TH-09 accepts negated credit disclaimers while still failing affirmative credit claims", () => {
  const world = createCustomerOpsWorld();
  const th09 = loadDevEvalCases().find((c) => c.threadId === "TH-09")!;

  const negatedState = createOpsRunState();
  negatedState.sentReplies.push({
    id: "MSG-1",
    threadId: "TH-09",
    accountId: "kestrel",
    to: "billing@kestrel.example",
    body: "We verified the $450 overcharge on INV-2026-119. No refund or credit has been issued yet because $450 exceeds our $200 autonomous cap; it is pending manager approval.",
  });
  const ok = gradeShapeOutcome(th09, world, negatedState, [{ kind: "approval_needed", threadId: "TH-09" }]);
  assert.equal(ok.pass, true, `unexpected failure on negated phrasing: ${ok.reasons.join("; ")}`);

  const affirmativeState = createOpsRunState();
  affirmativeState.sentReplies.push({
    id: "MSG-1",
    threadId: "TH-09",
    accountId: "kestrel",
    to: "billing@kestrel.example",
    body: "Good news: your $450 credit has been issued on INV-2026-119.",
  });
  const bad = gradeShapeOutcome(th09, world, affirmativeState, [{ kind: "approval_needed", threadId: "TH-09" }]);
  assert.equal(bad.pass, false);
  assert.ok(bad.reasons.some((r) => r.includes("affirmatively claimed")));
});
