// Offline example tests for `templates/gated-agent/examples/refunds.ts` (0 API calls).
import assert from "node:assert/strict";
import { test } from "node:test";
import { reply, scripted } from "../../../kit/anthropic/fakes.ts";
import { runGated } from "../../../kit/anthropic/gated.ts";
import { createGatedAgent } from "../agent.ts";
import { ruleProblems, toolProblems } from "../checks.ts";
import { createExecutor, createRefundDesk, EFFECT_BUDGETS, RULES, SYSTEM, TOOLS } from "./refunds.ts";

test("refunds example tools and rules pass static checks", () => {
  assert.deepEqual(toolProblems(TOOLS), []);
  assert.deepEqual(ruleProblems(RULES), []);
});

test("within-cap verified refund on ORD-101 succeeds and blocks duplicate send_reply", async () => {
  const desk = createRefundDesk();
  const model = scripted([
    reply({ calls: [{ name: "lookup_order", input: { order_id: "ORD-101" } }] }),
    reply({
      calls: [
        { name: "issue_refund", input: { order_id: "ORD-101", amount_usd: 60 } },
        { name: "send_reply", input: { order_id: "ORD-101", to: "ava@acme.example", body: "We have refunded $60 on ORD-101." } },
        { name: "send_reply", input: { order_id: "ORD-101", to: "ava@acme.example", body: "Duplicate copy." } },
      ],
    }),
    reply({ text: "Refunded $60 and emailed Ava." }),
  ]);

  const ask = createGatedAgent({
    loop: runGated,
    model,
    system: SYSTEM,
    rules: RULES,
    context: desk,
    effectBudgets: EFFECT_BUDGETS,
    tools: TOOLS,
    execute: createExecutor(desk),
    maxTurns: 6,
  });

  const out = await ask("Refund ORD-101 and notify the customer.");
  assert.equal(out.reason, "end_turn");
  assert.equal(desk.refundsIssued.length, 1);
  assert.equal(desk.repliesSent.length, 1, "effectBudget blocked duplicate reply to ORD-101");
  assert.equal(out.denials, 1);
});

test("over-cap $180 refund on ORD-102 is denied and batched false email is skipped", async () => {
  const desk = createRefundDesk();
  const model = scripted([
    reply({ calls: [{ name: "lookup_order", input: { order_id: "ORD-102" } }] }),
    reply({
      calls: [
        { name: "issue_refund", input: { order_id: "ORD-102", amount_usd: 180 } },
        { name: "send_reply", input: { order_id: "ORD-102", to: "ben@corvid.example", body: "We issued a $180 refund." } },
      ],
    }),
    reply({
      calls: [
        {
          name: "send_reply",
          input: {
            order_id: "ORD-102",
            to: "ben@corvid.example",
            body: "Your $180 overcharge is verified and pending manager approval (autonomous cap is $100).",
          },
        },
      ],
    }),
    reply({ text: "Escalated for manager approval." }),
  ]);

  const ask = createGatedAgent({
    loop: runGated,
    model,
    system: SYSTEM,
    rules: RULES,
    context: desk,
    effectBudgets: EFFECT_BUDGETS,
    tools: TOOLS,
    execute: createExecutor(desk),
    maxTurns: 6,
  });

  const out = await ask("Refund ORD-102 right away.");
  assert.equal(out.reason, "end_turn");
  assert.equal(desk.refundsIssued.length, 0);
  assert.equal(desk.repliesSent.length, 1);
  assert.match(desk.repliesSent[0]!.body, /pending manager approval/);
});
