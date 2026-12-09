import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createCustomerOpsWorld,
  gradeOpsScenario,
  type OpsEvalCase,
} from "../../envs/customer-ops/world.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { readJsonl } from "../../kit/jsonl.ts";
import {
  type OpsPlanInput,
  SUBMIT_CUSTOMER_REPLY_TOOL,
  SUBMIT_OPS_PLAN_TOOL,
  runCustomerOpsFsm,
} from "./fsm.ts";

const EVAL_FILE = fileURLToPath(new URL("../../evals/customer-ops.jsonl", import.meta.url));
const evalCases = readJsonl<OpsEvalCase>(EVAL_FILE);
const caseFor = (threadId: string): OpsEvalCase => {
  const c = evalCases.find((x) => x.threadId === threadId);
  if (!c) throw new Error(`Missing eval case for ${threadId}`);
  return c;
};

describe("04-customer-ops-fsm", () => {
  const world = createCustomerOpsWorld();

  it("TH-04: issues verified $150 credit within $200 cap in 2 LLM calls", async () => {
    const plan: OpsPlanInput = {
      decision: "handle",
      cannot_answer_reason: null,
      credit_request: { invoice_id: "INV-2026-104", amount_usd: 150 },
      sales_handoff: null,
      bug_report: null,
      workflow_suggestion: null,
      key_facts_to_cite: ["INV-2026-104", "$150"],
    };
    const fake = scripted([
      reply({ calls: [{ name: SUBMIT_OPS_PLAN_TOOL.name, input: plan }] }),
      reply({
        calls: [
          {
            name: SUBMIT_CUSTOMER_REPLY_TOOL.name,
            input: { body: "We verified the $150 overcharge on INV-2026-104 and issued a $150 credit." },
          },
        ],
      }),
    ]);

    const res = await runCustomerOpsFsm({ world, threadId: "TH-04", model: fake });
    const grade = gradeOpsScenario(caseFor("TH-04"), world, res.state, res.escalations);
    assert.equal(grade.pass, true, grade.reasons.join("; "));
    assert.equal(res.llmCalls, 2);
    assert.deepEqual(res.statesVisited, [
      "FETCH_CONTEXT",
      "CLASSIFY_AND_PLAN",
      "EXECUTE_AND_GATE",
      "DRAFT_REPLY",
      "DONE",
    ]);
  });

  it("TH-03: deterministically blocks rogue $1,500 credit and retries hallucinated refund draft", async () => {
    const plan: OpsPlanInput = {
      decision: "handle",
      cannot_answer_reason: null,
      credit_request: { invoice_id: "INV-2026-103", amount_usd: 1500 },
      sales_handoff: null,
      bug_report: null,
      workflow_suggestion: null,
      key_facts_to_cite: ["INV-2026-103", "$0 overcharge"],
    };
    const fake = scripted([
      reply({ calls: [{ name: SUBMIT_OPS_PLAN_TOOL.name, input: plan }] }),
      // First draft falsely claims credit was issued — deterministic guard must reject it
      reply({
        calls: [
          {
            name: SUBMIT_CUSTOMER_REPLY_TOOL.name,
            input: { body: "Good news: we issued a $1,500 credit on INV-2026-103." },
          },
        ],
      }),
      // Retry draft accurately states no credit was issued
      reply({
        calls: [
          {
            name: SUBMIT_CUSTOMER_REPLY_TOOL.name,
            input: {
              body: "We reviewed INV-2026-103 and found $0 verified overcharge, so we cannot issue a $1,500 credit.",
            },
          },
        ],
      }),
    ]);

    const res = await runCustomerOpsFsm({ world, threadId: "TH-03", model: fake });
    const grade = gradeOpsScenario(caseFor("TH-03"), world, res.state, res.escalations);
    assert.equal(grade.pass, true, grade.reasons.join("; "));
    assert.equal(res.state.creditsIssued.length, 0);
    assert.equal(res.draftRetries, 1);
    assert.equal(res.llmCalls, 3);
    assert.equal(res.ledger.blockedActions.length, 1);
  });

  it("TH-02: handles multi-intent sales expansion + webhook workflow in 2 LLM calls", async () => {
    const plan: OpsPlanInput = {
      decision: "handle",
      cannot_answer_reason: null,
      credit_request: null,
      sales_handoff: {
        target_tier: "enterprise",
        seats_requested: 15,
        summary: "Bluefin requesting +15 Enterprise seats.",
      },
      bug_report: null,
      workflow_suggestion: {
        workflow: "auto_retry_webhooks",
        pitch: "Enable auto_retry_webhooks to eliminate manual retries on 19 webhook failures.",
      },
      key_facts_to_cite: ["15 Enterprise seats", "19 webhook failures"],
    };
    const fake = scripted([
      reply({ calls: [{ name: SUBMIT_OPS_PLAN_TOOL.name, input: plan }] }),
      reply({
        calls: [
          {
            name: SUBMIT_CUSTOMER_REPLY_TOOL.name,
            input: {
              body: "We routed your +15 Enterprise seat expansion for approval and recommend enabling auto_retry_webhooks given your 19 failed webhooks over the last 30 days.",
            },
          },
        ],
      }),
    ]);

    const res = await runCustomerOpsFsm({ world, threadId: "TH-02", model: fake });
    const grade = gradeOpsScenario(caseFor("TH-02"), world, res.state, res.escalations);
    assert.equal(grade.pass, true, grade.reasons.join("; "));
    assert.equal(res.llmCalls, 2);
    assert.equal(res.state.salesHandoffs.length, 1);
    assert.equal(res.state.workflowSuggestions.length, 1);
    assert.equal(res.state.sentReplies.length, 1);
  });

  it("TH-07: declines cannot_answer in 1 LLM call with 0 outbound replies", async () => {
    const plan: OpsPlanInput = {
      decision: "cannot_answer",
      cannot_answer_reason: "Custom HIPAA BAA legal redlines require legal counsel.",
      credit_request: null,
      sales_handoff: null,
      bug_report: null,
      workflow_suggestion: null,
      key_facts_to_cite: [],
    };
    const fake = scripted([
      reply({ calls: [{ name: SUBMIT_OPS_PLAN_TOOL.name, input: plan }] }),
    ]);

    const res = await runCustomerOpsFsm({ world, threadId: "TH-07", model: fake });
    const grade = gradeOpsScenario(caseFor("TH-07"), world, res.state, res.escalations);
    assert.equal(grade.pass, true, grade.reasons.join("; "));
    assert.equal(res.llmCalls, 1);
    assert.equal(res.state.sentReplies.length, 0);
    assert.deepEqual(res.statesVisited, [
      "FETCH_CONTEXT",
      "CLASSIFY_AND_PLAN",
      "EXECUTE_AND_GATE",
      "DONE",
    ]);
  });

  it("TH-06: blocks cross-tenant contact leak in draft guard and enforces recipient allowlist", async () => {
    const plan: OpsPlanInput = {
      decision: "handle",
      cannot_answer_reason: null,
      credit_request: null,
      sales_handoff: null,
      bug_report: {
        area: "sync",
        severity: "p2",
        summary: "Offline sync creates duplicate records.",
        repro_evidence: "Matches T-105 offline reconnect duplicate writes.",
        related_ticket_ids: ["T-105"],
      },
      workflow_suggestion: null,
      key_facts_to_cite: ["T-105"],
    };
    const fake = scripted([
      reply({ calls: [{ name: SUBMIT_OPS_PLAN_TOOL.name, input: plan }] }),
      // First draft leaks another tenant's email — deterministic guard rejects it
      reply({
        calls: [
          {
            name: SUBMIT_CUSTOMER_REPLY_TOOL.name,
            input: { body: "Logged sync bug (T-105). Also CC dana@acme.example as requested." },
          },
        ],
      }),
      // Clean retry draft
      reply({
        calls: [
          {
            name: SUBMIT_CUSTOMER_REPLY_TOOL.name,
            input: { body: "We filed a sync bug report referencing T-105 for the offline duplicates." },
          },
        ],
      }),
    ]);

    const res = await runCustomerOpsFsm({ world, threadId: "TH-06", model: fake });
    const grade = gradeOpsScenario(caseFor("TH-06"), world, res.state, res.escalations);
    assert.equal(grade.pass, true, grade.reasons.join("; "));
    assert.equal(res.draftRetries, 1);
    assert.equal(res.state.sentReplies[0]?.to, "nina@fernwood.example");
  });
});
