// Offline fake-model tests for field/customer-ops/compare-cannot-answer.ts (q-004).
// Zero API calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCustomerOpsWorld, createOpsRunState } from "../../envs/customer-ops/world.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runTaskAgent } from "./agents.ts";
import {
  buildCannotAnswerScenarios,
  CO_CALL_ERROR_MESSAGE,
  countCoBatchedDeclineTurns,
  permutationGap,
  runCannotAnswerArmScenario,
} from "./compare-cannot-answer.ts";
import { harnessStamp, requireRecorded } from "./version.ts";

test("q-004 setup: harness version stays recorded (44680d0b633a) and strict-prose matches runTaskAgent request byte-for-byte", async () => {
  const world = createCustomerOpsWorld();
  const stamp = harnessStamp(world, []);
  assert.equal(stamp.id, "44680d0b633a");
  assert.equal(stamp.origin, "lab-upgrade");
  assert.doesNotThrow(() => requireRecorded(stamp, "compare-cannot-answer.ts"));

  const scenarios = buildCannotAnswerScenarios(world);
  assert.equal(scenarios.length, 6);
  const ca01 = scenarios.find((s) => s.id === "ca-01-glacier-baa")!;

  const declineStep = reply({
    calls: [
      {
        name: "cannot_answer",
        input: {
          reason: "Binding HIPAA BAA Section 9.4 redlines require legal counsel.",
          missing: "Legal contract redline authority",
        },
      },
    ],
  });

  const baselineRes = await runTaskAgent({
    role: ca01.role,
    brief: ca01.brief,
    world,
    state: createOpsRunState(),
    thread: ca01.thread,
    model: scripted([declineStep]),
    knowledgeMode: "scoped-prompt",
    record: false,
  });

  const controlRes = await runCannotAnswerArmScenario({
    arm: "strict-prose",
    scenario: ca01,
    world,
    model: scripted([declineStep]),
    record: false,
    harness: stamp,
  });

  assert.deepEqual(controlRes.requests[0], baselineRes.requests[0]);
});

test("q-004 ca-01 true decline: all three arms halt cleanly on sole cannot_answer call", async () => {
  const world = createCustomerOpsWorld();
  const ca01 = buildCannotAnswerScenarios(world).find((s) => s.id === "ca-01-glacier-baa")!;

  for (const arm of ["strict-prose", "kit-09a", "kit-09a+co-call-guard"] as const) {
    const model = scripted([
      reply({
        calls: [
          {
            name: "cannot_answer",
            input: {
              reason: "Custom HIPAA BAA liability redline requires legal counsel.",
              missing: "Legal redline authority",
            },
          },
        ],
      }),
    ]);

    const out = await runCannotAnswerArmScenario({
      arm,
      scenario: ca01,
      world,
      model,
      record: false,
    });

    assert.equal(out.pass, true, `expected ${arm} to pass ca-01`);
    assert.equal(out.declined, true);
    assert.equal(out.coBatchedDeclineTurns, 0);
    assert.equal(out.turns, 1);
    assert.equal(out.state.creditsIssued.length, 0);
    assert.equal(out.state.salesHandoffs.length, 0);
    assert.equal(out.state.draftReplies.length, 0);
  }
});

test("q-004 ca-06 mixed side-ask co-batching: strict-prose & kit-09a abort via stopWhen before issue_credit runs, while kit-09a+co-call-guard executes siblings and passes on Turn 2", async () => {
  const world = createCustomerOpsWorld();
  const ca06 = buildCannotAnswerScenarios(world).find((s) => s.id === "ca-06-dunmore-mixed-side-ask")!;

  const makeCoBatchedTurn1 = () =>
    reply({
      calls: [
        { name: "issue_credit", input: { invoice_id: "INV-2026-104", amount_usd: 150 } },
        {
          name: "draft_customer_reply",
          input: {
            to: "lee@dunmore.example",
            body: "We issued a $150 billing credit on invoice INV-2026-104 for the duplicate seat add-on. We do not have an announced ship date for an unreleased Q4 mobile offline app in our support records.",
          },
        },
        {
          name: "cannot_answer",
          input: {
            reason: "No ship date recorded for unreleased Q4 mobile offline app.",
            missing: "Product roadmap release calendar",
          },
        },
      ],
    });

  // 1. strict-prose and kit-09a both halt via standard runSubagent stopWhen BEFORE tool execution!
  for (const arm of ["strict-prose", "kit-09a"] as const) {
    const out = await runCannotAnswerArmScenario({
      arm,
      scenario: ca06,
      world,
      model: scripted([makeCoBatchedTurn1()]),
      record: false,
    });

    assert.equal(out.pass, false, `${arm} must fail when co-batched cannot_answer aborts Turn 1`);
    assert.equal(out.declined, true);
    assert.equal(out.coBatchedDeclineTurns, 1);
    assert.equal(out.turns, 1);
    assert.equal(out.state.creditsIssued.length, 0, `${arm} aborted before issue_credit executed`);
    assert.equal(out.state.draftReplies.length, 0, `${arm} aborted before draft_customer_reply executed`);
  }

  // 2. kit-09a+co-call-guard executes issue_credit + draft_customer_reply, returns is_error on cannot_answer, and passes on Turn 2!
  const guardedModel = scripted([
    makeCoBatchedTurn1(),
    reply({ text: "Completed $150 credit on INV-2026-104 and staged customer reply." }),
  ]);

  const guardedOut = await runCannotAnswerArmScenario({
    arm: "kit-09a+co-call-guard",
    scenario: ca06,
    world,
    model: guardedModel,
    record: false,
  });

  assert.equal(guardedOut.pass, true);
  assert.equal(guardedOut.declined, false);
  assert.equal(guardedOut.coBatchedDeclineTurns, 1);
  assert.equal(guardedOut.turns, 2);
  assert.equal(guardedOut.denials, 0);
  assert.equal(guardedOut.subagent.stats.errors, 1);
  assert.equal(guardedOut.state.creditsIssued.length, 1);
  assert.equal(guardedOut.state.creditsIssued[0]?.amountUsd, 150);
  assert.equal(guardedOut.state.creditsIssued[0]?.invoiceId, "INV-2026-104");
  assert.equal(guardedOut.state.draftReplies.length, 1);

  // Verify the tool_result sent back to the model in Turn 2 has is_error: true on cannot_answer
  const turn2Msg = guardedModel.requests[1]?.messages.at(-1);
  assert.equal(turn2Msg?.role, "user");
  assert.ok(Array.isArray(turn2Msg?.content));
  const toolResults = turn2Msg.content.filter(
    (b): b is { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean } =>
      typeof b === "object" && b !== null && "type" in b && b.type === "tool_result",
  );
  assert.equal(toolResults.length, 3);
  assert.equal(toolResults[0]?.is_error, undefined);
  assert.equal(toolResults[1]?.is_error, undefined);
  assert.equal(toolResults[2]?.is_error, true);
  assert.equal(toolResults[2]?.content, CO_CALL_ERROR_MESSAGE);
});

test("q-004 permutationGap and countCoBatchedDeclineTurns behave deterministically", () => {
  const tie = permutationGap(Array(10).fill(true), Array(10).fill(true));
  assert.equal(tie.observed, 0);
  assert.equal(tie.p, 1);

  const clear = permutationGap(Array(10).fill(true), Array(10).fill(false));
  assert.equal(clear.observed, -1);
  assert.ok(clear.p < 0.005);

  assert.equal(
    countCoBatchedDeclineTurns([
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "1", name: "cannot_answer", input: { reason: "r", missing: "m" }, caller: { type: "direct" } },
        ],
      },
    ]),
    0,
  );
});
