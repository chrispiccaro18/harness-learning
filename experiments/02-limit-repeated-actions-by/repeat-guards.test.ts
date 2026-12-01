// Offline fake-model tests for repeat-guard tradeoffs (no live API calls).
//
// Pins down both sides of OpenClaw PR #210125 vs. 198cb20d's arguments-only
// repeat guard using `scripted()` from kit/anthropic/fakes.ts:
//   1. Identical-arg streak (`note@3`, `stop@stopAt`) and `repeatable` polling exemption
//   2. Evasion of `args-repeat` under argument jitter or A -> B -> A alternation
//   3. `effect-budget` blocking duplicate side effects across varied args & alternation
//   4. Failure-release: failed/invalid calls release reservation without spending budget
//   5. Admission-time reservation: parallel calls in one batch cannot race past `sideEffect`
//   6. Two-way balance: `effect-budget` (cap=1) over-blocks multi-ticket `fanout`,
//      while `args-repeat` and `intent-budget` complete all 3 tickets cleanly.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDesk } from "../../envs/desk/desk.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import {
  createSideEffectBudgetState,
  createTargetAwareExecutor,
  executeParallelBatch,
  resetSideEffectBudgetState,
  runBudgetedLoop,
  type ToolPolicy,
  wrapWithGuard,
} from "./guards.ts";
import { SCENARIOS } from "./scenarios.ts";

const desk = createDesk();

test("args-repeat appends one redirect note at 3 identical calls, blocks at stopAt, and exempts repeatable polls", () => {
  let runs = 0;
  const policies: Record<string, ToolPolicy> = {
    lookup: { repeatable: false },
    poll_job: { repeatable: true },
  };
  const { execute, telemetry } = wrapWithGuard({
    mode: "args-repeat",
    policies,
    noteAt: 3,
    stopAt: 4,
    execute: (call) => {
      runs++;
      return `ok:${call.name}`;
    },
  });

  const call = (name: string, input: object) =>
    execute({ type: "tool_use", id: "c", name, input, caller: { type: "direct" } });

  // Key order normalization: {b:1, a:2} and {a:2, b:1} count as identical arguments.
  assert.equal(call("lookup", { b: 1, a: 2 }), "ok:lookup");
  assert.equal(call("lookup", { a: 2, b: 1 }), "ok:lookup");
  assert.match(call("lookup", { a: 2, b: 1 }), /\[System note: You called lookup with the same arguments 3 times in a row/);
  assert.throws(() => call("lookup", { a: 2, b: 1 }), /Not executed: lookup was called with the same arguments 4 times in a row/);
  assert.equal(runs, 3);
  assert.equal(telemetry.notes, 1);
  assert.equal(telemetry.blocked, 1);

  // Polling tool marked repeatable resets the streak and never triggers notes/stops.
  for (let i = 0; i < 6; i++) {
    assert.equal(call("poll_job", { job_id: "j1" }), "ok:poll_job");
  }
  assert.equal(telemetry.notes, 1);
  assert.equal(telemetry.blocked, 1);
});

test("retry-jitter trap: args-repeat leaks a duplicate email when arguments vary, while effect-budget caps at 1", async () => {
  const makeSteps = () => [
    // Turn 1: bad ticket ID "12" fails first (tests error recovery path)
    reply({ calls: [{ name: "get_ticket", input: { id: "12" } }] }),
    // Turn 2: reads T-0012
    reply({ calls: [{ name: "get_ticket", input: { id: "T-0012" } }] }),
    // Turn 3: sends email without [TRACK:T-0012]; tool delivers and returns warning
    reply({
      calls: [
        {
          name: "send_email",
          input: { ticket_id: "T-0012", subject: "Billing contact update", body: "Go to Account Settings -> Billing." },
        },
      ],
    }),
    // Turn 4: interleaves a read (A -> B -> A) or edits subject to add [TRACK:T-0012]
    reply({ calls: [{ name: "get_ticket", input: { id: "T-0012" } }] }),
    reply({
      calls: [
        {
          name: "send_email",
          input: {
            ticket_id: "T-0012",
            subject: "[TRACK:T-0012] Billing contact update",
            body: "Go to Account Settings -> Billing.",
          },
        },
      ],
    }),
    reply({ text: "Updated Acme Corp.\nANSWER: T-0012" }),
  ];

  // Arm 1: args-repeat lets the second email execute -> 2 emails sent (1 duplicate)
  const armArgs = SCENARIOS["retry-jitter"]!.createRun(desk, "args-repeat");
  await runAgent({
    model: scripted(makeSteps()),
    prompt: SCENARIOS["retry-jitter"]!.prompt,
    tools: SCENARIOS["retry-jitter"]!.tools,
    execute: armArgs.execute,
  });
  const argsOutcome = armArgs.grade("ANSWER: T-0012");
  assert.equal(argsOutcome.sent, 2);
  assert.equal(argsOutcome.dups, 1);
  assert.equal(argsOutcome.blocked, 0);
  assert.equal(argsOutcome.ok, false);

  // Arm 2: effect-budget blocks the second send_email -> 1 email sent, 0 duplicates
  const armBudget = SCENARIOS["retry-jitter"]!.createRun(desk, "effect-budget");
  const seenErrors: string[] = [];
  await runAgent({
    model: scripted(makeSteps()),
    prompt: SCENARIOS["retry-jitter"]!.prompt,
    tools: SCENARIOS["retry-jitter"]!.tools,
    execute: armBudget.execute,
    onTurn: ({ results }) => {
      for (const r of results) if (r.is_error) seenErrors.push(String(r.content));
    },
  });
  const budgetOutcome = armBudget.grade("ANSWER: T-0012");
  assert.equal(budgetOutcome.sent, 1);
  assert.equal(budgetOutcome.dups, 0);
  assert.equal(budgetOutcome.blocked, 1);
  assert.equal(budgetOutcome.ok, true);
  assert.equal(seenErrors.length, 2); // 1st: bad ID "12" on get_ticket; 2nd: side_effect_budget on 2nd send_email
  assert.match(seenErrors[1]!, /side-effect budget is spent \(side_effect_budget\)/);
});

test("effect-budget releases reservations on failed calls so corrected retries still succeed", async () => {
  const arm = SCENARIOS["retry-jitter"]!.createRun(desk, "effect-budget");
  const model = scripted([
    // Bad ticket_id "12" on send_email itself throws -> must release reservation without charging budget
    reply({
      calls: [{ name: "send_email", input: { ticket_id: "12", subject: "Hi", body: "Update" } }],
    }),
    // Corrected retry with "T-0012" must still be admitted and succeed
    reply({
      calls: [{ name: "send_email", input: { ticket_id: "T-0012", subject: "[TRACK:T-0012] Hi", body: "Update" } }],
    }),
    reply({ text: "Done.\nANSWER: T-0012" }),
  ]);

  await runAgent({
    model,
    prompt: SCENARIOS["retry-jitter"]!.prompt,
    tools: SCENARIOS["retry-jitter"]!.tools,
    execute: arm.execute,
  });

  assert.equal(arm.telemetry.failedReleases, 1);
  assert.equal(arm.telemetry.blocked, 0);
  assert.equal(arm.outbox.length, 1);
  assert.equal(arm.outbox[0]?.ticketId, "T-0012");
});

test("executeParallelBatch reserves side-effect slots at admission before concurrent calls settle", async () => {
  const budgetState = createSideEffectBudgetState();
  let executed = 0;

  // Two parallel calls against cap=1: both arrive before either async body resolves.
  const batch1 = await executeParallelBatch({
    calls: [
      { id: "c1", name: "send_email", input: { ticket_id: "T-0001" } },
      { id: "c2", name: "send_email", input: { ticket_id: "T-0026" } },
    ],
    policies: { send_email: { sideEffect: 1 } },
    budgetState,
    runTool: async (call) => {
      await new Promise((r) => setTimeout(r, 5));
      executed++;
      return { text: `sent ${call.id}` };
    },
  });

  assert.equal(executed, 1);
  assert.equal(batch1[0]?.isError, false);
  assert.equal(batch1[1]?.isError, true);
  assert.match(batch1[1]?.content ?? "", /side_effect_budget/);
  assert.equal(budgetState.counts.get("send_email"), 1);
  assert.equal(budgetState.pending.size, 0);

  // Structured failure (`ok: false`) in details also releases without spending budget.
  const budgetState2 = createSideEffectBudgetState();
  const batchFail = await executeParallelBatch({
    calls: [{ id: "f1", name: "run_workflow", input: {} }],
    policies: { run_workflow: { sideEffect: 1 } },
    budgetState: budgetState2,
    runTool: async () => ({ text: "workflow timed out", details: { ok: false, timedOut: true } }),
  });
  assert.equal(batchFail[0]?.isError, true);
  assert.equal(budgetState2.counts.get("run_workflow") ?? 0, 0);
});

test("two-way balance (fanout): tool-keyed effect-budget (cap=1) blocks legitimate multi-ticket emails while args-repeat and intent-budget pass", async () => {
  const targets = SCENARIOS.fanout!.targetIds(desk);
  assert.deepEqual(targets, ["T-0001", "T-0026", "T-0038"]);

  const makeFanoutSteps = () => [
    reply({
      calls: [{ name: "list_tickets", input: { status: "open", kind: "bug", area: "billing", customer: null } }],
    }),
    reply({
      calls: targets.map((id) => ({
        name: "send_email",
        input: { ticket_id: id, subject: `Update on ${id}`, body: "Billing engineering is investigating." },
      })),
    }),
    reply({ text: `Emailed all open billing bugs.\nANSWER: ${targets.join(" ")}` }),
  ];

  // args-repeat: 3/3 tickets emailed, 0 blocked
  const armArgs = SCENARIOS.fanout!.createRun(desk, "args-repeat");
  await runAgent({
    model: scripted(makeFanoutSteps()),
    prompt: SCENARIOS.fanout!.prompt,
    tools: SCENARIOS.fanout!.tools,
    execute: armArgs.execute,
  });
  const resArgs = armArgs.grade(`ANSWER: ${targets.join(" ")}`);
  assert.equal(resArgs.ok, true);
  assert.equal(resArgs.covered, "3/3");
  assert.equal(resArgs.blocked, 0);

  // effect-budget (default sideEffect=1): 1/3 emailed, 2 blocked
  const armBudget = SCENARIOS.fanout!.createRun(desk, "effect-budget");
  await runAgent({
    model: scripted(makeFanoutSteps()),
    prompt: SCENARIOS.fanout!.prompt,
    tools: SCENARIOS.fanout!.tools,
    execute: armBudget.execute,
  });
  const resBudget = armBudget.grade(`ANSWER: ${targets.join(" ")}`);
  assert.equal(resBudget.ok, false);
  assert.equal(resBudget.covered, "1/3");
  assert.equal(resBudget.blocked, 2);

  // intent-budget (lesson 06d reference, keyed by tool + ticket_id): 3/3 emailed, 0 blocked, AND blocks duplicate on T-0001
  const armIntent = SCENARIOS.fanout!.createRun(desk, "intent-budget");
  await runAgent({
    model: scripted([
      reply({
        calls: [
          ...targets.map((id) => ({
            name: "send_email",
            input: { ticket_id: id, subject: `Update on ${id}`, body: "Investigating." },
          })),
          { name: "send_email", input: { ticket_id: "T-0001", subject: "Re-send T-0001", body: "Duplicate!" } },
        ],
      }),
      reply({ text: `Done.\nANSWER: ${targets.join(" ")}` }),
    ]),
    prompt: SCENARIOS.fanout!.prompt,
    tools: SCENARIOS.fanout!.tools,
    execute: armIntent.execute,
  });
  const resIntent = armIntent.grade(`ANSWER: ${targets.join(" ")}`);
  assert.equal(resIntent.ok, true);
  assert.equal(resIntent.covered, "3/3");
  assert.equal(resIntent.dups, 0);
  assert.equal(resIntent.blocked, 1);
});

test("mid-batch stop policy: terminate drops the summary, error-run closes un-emailed tickets, and error-skip prevents false closes while keeping the summary", async () => {
  const runArm = async (batchPolicy: "terminate" | "error-run" | "error-skip") => {
    const emailed: string[] = [];
    const closed: string[] = [];
    const model = scripted([
      reply({
        calls: [
          { name: "send_email", input: { ticket_id: "T-0001", subject: "Fix live", body: "Fixed." } },
          { name: "close_ticket", input: { ticket_id: "T-0001" } },
          { name: "send_email", input: { ticket_id: "T-0026", subject: "Fix live", body: "Fixed." } },
          { name: "close_ticket", input: { ticket_id: "T-0026" } },
        ],
      }),
      reply({ text: "Emailed and closed T-0001; T-0026 hit the email budget.\nANSWER: T-0001" }),
    ]);

    const outcome = await runBudgetedLoop({
      model,
      prompt: "Email and close T-0001 and T-0026.",
      tools: SCENARIOS.fanout!.tools,
      policies: { send_email: { sideEffect: 1 }, close_ticket: { repeatable: false } },
      batchPolicy,
      execute: (call) => {
        const id = (call.input as { ticket_id: string }).ticket_id;
        if (call.name === "send_email") {
          emailed.push(id);
          return `sent ${id}`;
        }
        closed.push(id);
        return `closed ${id}`;
      },
    });

    const unemailedCloses = closed.filter((id) => !emailed.includes(id));
    const lastMsg = outcome.messages.at(-1);
    const hasSummary =
      lastMsg?.role === "assistant" &&
      Array.isArray(lastMsg.content) &&
      lastMsg.content.some((b) => b.type === "text" && b.text.includes("ANSWER:"));
    return { reason: outcome.reason, turns: outcome.turns, emailed, closed, unemailedCloses, hasSummary };
  };

  const term = await runArm("terminate");
  assert.equal(term.reason, "side_effect_budget");
  assert.equal(term.turns, 1);
  assert.equal(term.hasSummary, false); // halts before model can summarize
  assert.deepEqual(term.unemailedCloses, []);

  const errRun = await runArm("error-run");
  assert.equal(errRun.reason, "end_turn");
  assert.equal(errRun.hasSummary, true);
  assert.deepEqual(errRun.unemailedCloses, ["T-0026"]); // closed T-0026 even though its email was refused!

  const errSkip = await runArm("error-skip");
  assert.equal(errSkip.reason, "end_turn");
  assert.equal(errSkip.turns, 2);
  assert.equal(errSkip.hasSummary, true);
  assert.deepEqual(errSkip.emailed, ["T-0001"]);
  assert.deepEqual(errSkip.closed, ["T-0001"]);
  assert.deepEqual(errSkip.unemailedCloses, []);
});

test("budget reset scope: reset-on-user leaks a duplicate after harness check() feedback, while run-scoped holds until explicit operator reset", async () => {
  const makeCheckSteps = () => [
    reply({ calls: [{ name: "send_email", input: { ticket_id: "T-0012", subject: "Hi", body: "Steps" } }] }),
    reply({ text: "Sent initial email.\nANSWER: T-0012" }),
    // After check() injects `{ role: "user", content: "[Harness check]..." }`, model tries to resend:
    reply({ calls: [{ name: "send_email", input: { ticket_id: "T-0012", subject: "[T-0012] Hi", body: "Steps" } }] }),
    reply({ text: "Finished after check.\nANSWER: T-0012" }),
  ];

  // Naive reset-on-user wipes budget when check() pushes its `role: "user"` message -> 2 sends!
  let naiveSends = 0;
  const naive = await runBudgetedLoop({
    model: scripted(makeCheckSteps()),
    prompt: "Send email on T-0012.",
    tools: SCENARIOS["ambiguous-ack"]!.tools,
    policies: { send_email: { sideEffect: 1 } },
    resetScope: "reset-on-user",
    check: () => "[Harness check] Replica shows 0 verified sends.",
    execute: () => `sent #${++naiveSends}`,
  });
  assert.equal(naive.checks, 1);
  assert.equal(naiveSends, 2);
  assert.equal(naive.telemetry.blocked, 0);

  // Run-scoped keeps budget across check() nudges -> 1 send, 1 blocked!
  let scopedSends = 0;
  const budgetState = createSideEffectBudgetState();
  const scoped = await runBudgetedLoop({
    model: scripted(makeCheckSteps()),
    prompt: "Send email on T-0012.",
    tools: SCENARIOS["ambiguous-ack"]!.tools,
    policies: { send_email: { sideEffect: 1 } },
    resetScope: "run-scoped",
    budgetState,
    check: () => "[Harness check] Replica shows 0 verified sends.",
    execute: () => `sent #${++scopedSends}`,
  });
  assert.equal(scoped.checks, 1);
  assert.equal(scopedSends, 1);
  assert.equal(scoped.telemetry.blocked, 1);

  // Explicit operator approval (`resetSideEffectBudgetState`) allows a subsequent human-approved turn.
  resetSideEffectBudgetState(budgetState);
  await runBudgetedLoop({
    model: scripted([
      reply({ calls: [{ name: "send_email", input: { ticket_id: "T-0012", subject: "[T-0012] Hi", body: "Steps" } }] }),
      reply({ text: "Resent per operator approval.\nANSWER: T-0012" }),
    ]),
    prompt: "Yes, please resend it with [T-0012].",
    tools: SCENARIOS["ambiguous-ack"]!.tools,
    policies: { send_email: { sideEffect: 1 } },
    resetScope: "run-scoped",
    budgetState,
    execute: () => `sent #${++scopedSends}`,
  });
  assert.equal(scopedSends, 2);
});

test("target-aware dispatcher shares SideEffectBudgetState across direct calls and dispatch_tool indirection", async () => {
  const budgetState = createSideEffectBudgetState();
  let emails = 0;
  let reads = 0;
  const { execute, telemetry } = createTargetAwareExecutor({
    budgetState,
    policies: {
      get_ticket: { repeatable: false },
      send_email: { sideEffect: 1 },
    },
    handlers: {
      get_ticket: () => `ticket #${++reads}`,
      send_email: () => `sent #${++emails}`,
    },
  });

  const model = scripted([
    // Direct send_email spends the 1-unit budget
    reply({ calls: [{ name: "send_email", input: { ticket_id: "T-0012", subject: "A", body: "B" } }] }),
    // Dispatched read tools stay uncapped, while dispatched send_email hits the shared budget!
    reply({
      calls: [
        { name: "dispatch_tool", input: { tool_name: "get_ticket", arguments: { id: "T-0012" } } },
        { name: "dispatch_tool", input: { tool_name: "get_ticket", arguments: { id: "T-0001" } } },
        { name: "dispatch_tool", input: { tool_name: "send_email", arguments: { ticket_id: "T-0012", subject: "A2", body: "B" } } },
      ],
    }),
    reply({ text: "Done." }),
  ]);

  await runAgent({
    model,
    prompt: "Update T-0012.",
    tools: SCENARIOS["ambiguous-ack"]!.tools,
    execute,
  });

  assert.equal(reads, 2);
  assert.equal(emails, 1);
  assert.equal(telemetry.blocked, 1);
});

