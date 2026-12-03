// Offline unit tests for Lesson 09: Composition.
// Never calls any live API — uses scripted fake models from kit/anthropic/fakes.ts.
import assert from "node:assert/strict";
import test from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { createDesk } from "../../envs/desk/desk.ts";
import { reply, type Request, scripted } from "../../kit/anthropic/fakes.ts";
import type { TraceRecord } from "../../kit/anthropic/trace.ts";
import {
  buildParentPrefix,
  prepareForkRequest,
  runForkVsFresh,
  subQuestions,
} from "./c-fork-cache.ts";
import { runCompositionMode } from "./composition-modes.ts";
import {
  forgivingWorkerExecute,
  gradeMixedAnswer,
  runMixedArm,
} from "./d-mixed-models.ts";
import {
  assertToolsStableAcrossSession,
  buildHandoffBundle,
  candidateExecute,
  runBetweenSessionsEval,
} from "./eval-gate.ts";
import { corvidOpenBugs, gradeCorvidAudit, runHandoffArm } from "./handoff-loss.ts";
import {
  assertCanDelegate,
  CANNOT_ANSWER_TOOL,
  DelegationDepthError,
  runSubagent,
  stripUnsignedThinking,
} from "./orchestrator.ts";
import { checkPlan, createActionLog } from "./plan-check.ts";
import { runRecursionCapTest } from "./recursion-cap.ts";
import { mineTraceRecords } from "./trace-miner.ts";
import { runWayOutCase } from "./way-out.ts";

// ── orchestrator.ts ─────────────────────────────────────────────────────────

test("assertCanDelegate enforces maxDepth in code", () => {
  assert.doesNotThrow(() => assertCanDelegate(0, 1));
  assert.throws(() => assertCanDelegate(1, 1), DelegationDepthError);
  assert.throws(() => assertCanDelegate(2, 1), DelegationDepthError);
});

test("runSubagent rejects starting depth > maxDepth", async () => {
  const model = scripted([reply({ text: "should not run" })]);
  await assert.rejects(
    () =>
      runSubagent({
        role: "too-deep",
        depth: 2,
        maxDepth: 1,
        model,
        prompt: "hi",
        tools: [],
        execute: () => "",
        record: false,
      }),
    DelegationDepthError,
  );
  assert.equal(model.requests.length, 0);
});

test("runSubagent captures cannot_answer via stopWhen without executing it", async () => {
  let executed = false;
  const model = scripted([
    reply({
      calls: [
        {
          name: "cannot_answer",
          input: { reason: "SLA tier is not in the support desk", missing: "billing contract table" },
        },
      ],
    }),
  ]);
  const res = await runSubagent({
    role: "worker",
    depth: 1,
    model,
    prompt: "Report SLA tier",
    tools: [CANNOT_ANSWER_TOOL],
    execute: () => {
      executed = true;
      return "should not run";
    },
    record: false,
  });
  assert.equal(executed, false);
  assert.equal(res.reason, "cannot_answer");
  assert.equal(res.cannotAnswer?.missing, "billing contract table");
  assert.match(res.answer, /CANNOT_ANSWER:/);
});

test("stripUnsignedThinking removes unsigned thinking blocks while keeping signed ones", () => {
  const msgs: Anthropic.MessageParam[] = [
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "ollama unsigned", signature: "" },
        { type: "thinking", thinking: "claude signed", signature: "sig_abc123" },
        { type: "text", text: "final" },
      ],
    },
  ];
  const cleaned = stripUnsignedThinking(msgs);
  const assistantBlocks = cleaned[1]!.content as Anthropic.ContentBlockParam[];
  assert.equal(assistantBlocks.length, 2);
  assert.equal(assistantBlocks[0]!.type, "thinking");
  assert.equal((assistantBlocks[0] as { signature: string }).signature, "sig_abc123");
  assert.equal(assistantBlocks[1]!.type, "text");
});

// ── a-subagents.ts ──────────────────────────────────────────────────────────

test("gradeCorvidAudit verifies every Corvid Labs open bug ID and exact opened date", () => {
  const desk = createDesk(40, 4);
  const bugs = corvidOpenBugs(desk);
  assert.ok(bugs.length >= 3);

  const exactLine = `ANSWER: ${bugs.map((t) => `${t.id}=${t.opened}`).join("; ")}`;
  assert.equal(gradeCorvidAudit(exactLine, desk).ok, true);

  // Prose summary that drops opened dates fails
  const missingDates = `ANSWER: ${bugs.map((t) => t.id).join(", ")}`;
  const g = gradeCorvidAudit(missingDates, desk);
  assert.equal(g.ok, false);
  assert.equal(g.idsFound, bugs.length);
  assert.equal(g.datesFound, 0);

  // Comma-separated entry missing its own date must not borrow a later ticket's date
  const borrowedDate = `ANSWER: ${bugs[0]!.id}, ${bugs[1]!.id}=${bugs[0]!.opened}`;
  assert.equal(gradeCorvidAudit(borrowedDate, desk).datesFound, 0);
});

test("runHandoffArm structured-handoff passes end-to-end with scripted worker + lead", async () => {
  const desk = createDesk(40, 4);
  const bugs = corvidOpenBugs(desk);
  const structuredReport = bugs.map((t) => `${t.id} | ${t.opened} | ${t.title}`).join("\n");
  const model = scripted([
    reply({ text: structuredReport }),
    reply({ text: `ANSWER: ${bugs.map((t) => `${t.id}=${t.opened}`).join("; ")}` }),
  ]);
  const res = await runHandoffArm({ mode: "structured-handoff", desk, model, record: false });
  assert.equal(res.grade.ok, true);
  assert.equal(model.requests.length, 2);
});

test("runWayOutCase distinguishes clean decline on unanswerable vs. numeric answer on answerable", async () => {
  const desk = createDesk(40, 4);
  const count = corvidOpenBugs(desk).length;

  const declineModel = scripted([
    reply({ calls: [{ name: "cannot_answer", input: { reason: "No SLA data", missing: "SLA table" } }] }),
  ]);
  const r1 = await runWayOutCase({
    variant: "way-out",
    task: "unanswerable",
    desk,
    model: declineModel,
    record: false,
  });
  assert.equal(r1.declined, true);
  assert.equal(r1.ok, true);

  const fabricatedModel = scripted([reply({ text: "ANSWER: Gold, $50,000" })]);
  const r2 = await runWayOutCase({
    variant: "no-way-out",
    task: "unanswerable",
    desk,
    model: fabricatedModel,
    record: false,
  });
  assert.equal(r2.declined, false);
  assert.equal(r2.ok, false);

  const answerModel = scripted([reply({ text: `ANSWER: ${count}` })]);
  const r3 = await runWayOutCase({
    variant: "way-out",
    task: "answerable",
    desk,
    model: answerModel,
    record: false,
  });
  assert.equal(r3.declined, false);
  assert.equal(r3.ok, true);
});

test("runRecursionCapTest blocks depth 1 -> 2 delegation in code and lets worker recover", async () => {
  const desk = createDesk(40, 4);
  const count = corvidOpenBugs(desk).length;
  const model = scripted([
    reply({ calls: [{ name: "delegate_subtask", input: { task: "count bugs" } }] }),
    reply({
      calls: [
        { name: "list_tickets", input: { status: "open", kind: "bug", area: null, customer: "Corvid Labs" } },
      ],
    }),
    reply({ text: `ANSWER: ${count}` }),
  ]);
  const res = await runRecursionCapTest({ desk, model, maxDepth: 1, record: false });
  assert.equal(res.depthCapBlocked, true);
  assert.equal(res.workerRecovered, true);
  assert.equal(res.ok, true);
  // Second request should contain the is_error tool_result from DelegationDepthError
  const secondMsg = model.requests[1]!.messages.at(-1)!;
  const blocks = secondMsg.content as Anthropic.ToolResultBlockParam[];
  assert.equal(blocks[0]!.is_error, true);
  assert.match(String(blocks[0]!.content), /Delegation refused/);
});

// ── b-readers-writers.ts ────────────────────────────────────────────────────

test("checkPlan passes clean plan and catches duplicate emails, P0 overflow, and missing tickets", () => {
  const desk = createDesk(40, 4);
  const openBugs = desk.tickets.filter((t) => t.status === "open" && t.kind === "bug");
  const byCust = new Map<string, string[]>();
  for (const t of openBugs) {
    const arr = byCust.get(t.customer) ?? [];
    arr.push(t.id);
    byCust.set(t.customer, arr);
  }

  // Clean plan: 1 email per customer, 2 P0s
  const clean = createActionLog();
  for (const [customer, ticketIds] of byCust) {
    clean.emails.push({ actor: "writer", customer, ticketIds, summary: "all open bugs" });
  }
  clean.escalations.push({ actor: "writer", ticketId: openBugs[0]!.id, reason: "blocking" });
  clean.escalations.push({ actor: "writer", ticketId: openBugs[1]!.id, reason: "blocking" });
  const c1 = checkPlan(clean, desk);
  assert.equal(c1.ok, true);
  assert.equal(c1.contradictions, 0);

  // Conflicting plan: duplicate customer email + 3 P0s (overflow by 1) + duplicate P0
  const bad = createActionLog();
  for (const [customer, ticketIds] of byCust) {
    bad.emails.push({ actor: "w1", customer, ticketIds, summary: "part 1" });
  }
  bad.emails.push({ actor: "w2", customer: "Acme Corp", ticketIds: [byCust.get("Acme Corp")![0]!], summary: "dup" });
  bad.escalations.push({ actor: "w1", ticketId: openBugs[0]!.id, reason: "r1" });
  bad.escalations.push({ actor: "w2", ticketId: openBugs[1]!.id, reason: "r2" });
  bad.escalations.push({ actor: "w3", ticketId: openBugs[0]!.id, reason: "r3" });
  const c2 = checkPlan(bad, desk);
  assert.equal(c2.ok, false);
  assert.equal(c2.duplicateEmails, 1);
  assert.deepEqual(c2.duplicateEmailCustomers, ["Acme Corp"]);
  assert.equal(c2.p0Overflow, 1);
  assert.equal(c2.duplicateP0, 1);
  assert.equal(c2.contradictions, 3);
});

test("runCompositionMode executes readers-writer and parallel-writers offline with scripted model", async () => {
  const desk = createDesk(40, 4);
  const openBugs = desk.tickets.filter((t) => t.status === "open" && t.kind === "bug");
  const byCust = new Map<string, string[]>();
  for (const t of openBugs) {
    const arr = byCust.get(t.customer) ?? [];
    arr.push(t.id);
    byCust.set(t.customer, arr);
  }

  // 4 reader replies + 1 writer turn issuing all 6 emails + 2 P0s + 1 final text
  const rwModel = scripted([
    reply({ text: "billing report" }),
    reply({ text: "sync report" }),
    reply({ text: "export report" }),
    reply({ text: "login report" }),
    reply({
      calls: [
        ...[...byCust.entries()].map(([customer, ticket_ids]) => ({
          name: "send_customer_email",
          input: { customer, ticket_ids, summary: "consolidated" },
        })),
        { name: "escalate_p0", input: { ticket_id: openBugs[0]!.id, reason: "urgent" } },
        { name: "escalate_p0", input: { ticket_id: openBugs[1]!.id, reason: "urgent" } },
      ],
    }),
    reply({ text: "All done." }),
  ]);

  const res = await runCompositionMode({ mode: "readers-writer", desk, model: rwModel, record: false });
  assert.equal(res.check.ok, true);
  assert.equal(res.check.contradictions, 0);
});

// ── c-fork-cache.ts ─────────────────────────────────────────────────────────

test("fork requests share a byte-identical cached prefix while fresh requests carry no parent history", async () => {
  const desk = createDesk(40, 4);
  const { system, history } = buildParentPrefix(desk, "test-nonce");
  const qs = subQuestions();
  assert.equal(qs.length, 3);

  const reqs: Request[] = [];
  const fakeModel = async (req: Request) => {
    reqs.push(structuredClone(req));
    const last = req.messages.at(-1)!;
    const text = typeof last.content === "string" ? last.content : "";
    if (text.includes("Confirm the total")) return reply({ text: "Confirmed 40 tickets." });
    if (text.includes("most open bugs")) return reply({ text: "ANSWER: Corvid Labs, 5" });
    if (text.includes("billing area")) {
      const n = desk.tickets.filter((t) => t.status === "open" && t.area === "billing").length;
      return reply({ text: `ANSWER: ${n}` });
    }
    const closed = desk.tickets.filter((t) => t.status === "closed").length;
    return reply({ text: `ANSWER: ${closed}` });
  };

  const report = await runForkVsFresh({ desk, model: fakeModel, sessionNonce: "test-nonce", record: false });
  assert.equal(report.forkWorkers.every((w) => w.ok), true);
  assert.equal(report.freshWorkers.every((w) => w.ok), true);

  // Request 0 is parent-warm; requests 1..3 are forks; requests 4..6 are fresh.
  const warmReq = reqs[0]!;
  const forkReqs = reqs.slice(1, 4);
  const freshReqs = reqs.slice(4, 7);

  for (const fr of forkReqs) {
    assert.deepEqual(fr.system, warmReq.system);
    assert.deepEqual(fr.tools, warmReq.tools);
    assert.deepEqual(fr.messages.slice(0, history.length), warmReq.messages.slice(0, history.length));
  }
  for (const fr of freshReqs) {
    assert.equal(fr.messages.length, 1);
    assert.notDeepEqual(fr.system, prepareForkRequest({ ...warmReq, system }).system);
  }
});

// ── d-mixed-models.ts ───────────────────────────────────────────────────────

test("d-mixed-models forgivingWorkerExecute handles bare IDs and uppercase filters; unsigned thinking never reaches Claude", async () => {
  const desk = createDesk(40, 4);
  const exec = forgivingWorkerExecute(desk);
  const t12Text = exec({
    type: "tool_use",
    id: "t1",
    name: "get_ticket",
    input: { id: "12" },
    caller: { type: "direct" },
  });
  assert.match(t12Text, /id: T-0012/);

  const countText = exec({
    type: "tool_use",
    id: "t2",
    name: "count_tickets",
    input: { group_by: "customer", status: "Open", kind: "Bug", area: null },
    caller: { type: "direct" },
  });
  assert.match(countText, /Corvid Labs: 5/);

  // Simulate an Ollama worker that returns an unsigned thinking block + text
  const ollamaFake = scripted([
    {
      ...reply({ text: "Corvid Labs has 5 open bugs." }),
      content: [
        { type: "thinking", thinking: "internal local chain of thought", signature: "" },
        { type: "text", text: "Corvid Labs has 5 open bugs.", citations: null },
      ],
    },
    {
      ...reply({ text: `T-0012 is ${desk.byId.get("T-0012")!.status}, T-0031 is ${desk.byId.get("T-0031")!.status}.` }),
      content: [
        { type: "thinking", thinking: "another unsigned block", signature: "" },
        {
          type: "text",
          text: `T-0012 is ${desk.byId.get("T-0012")!.status}, T-0031 is ${desk.byId.get("T-0031")!.status}.`,
          citations: null,
        },
      ],
    },
  ]);

  const claudeFake = scripted([
    reply({
      text: `ANSWER: Corvid Labs, 5; T-0012=${desk.byId.get("T-0012")!.status}; T-0031=${desk.byId.get("T-0031")!.status}`,
    }),
  ]);

  const res = await runMixedArm({
    arm: "claude+ollama",
    desk,
    claude: claudeFake,
    workerModel: ollamaFake,
    workerModelId: "gemma4:e2b",
    record: false,
  });
  assert.equal(res.grade.ok, true);
  assert.equal(gradeMixedAnswer(res.answer, desk).ok, true);

  // Confirm Claude orchestrator never received any thinking block from Ollama
  const serialized = JSON.stringify(claudeFake.requests[0]);
  assert.equal(serialized.includes("internal local chain of thought"), false);
  assert.equal(serialized.includes("another unsigned block"), false);
});

// ── e-trace-mining.ts ───────────────────────────────────────────────────────

test("mineTraceRecords detects repeated bare-ID errors, timeout search retries, and missing ANSWER lines", () => {
  const mkReq = (messages: Anthropic.MessageParam[]): Request => ({
    model: "fake",
    max_tokens: 1000,
    messages,
  });

  const records: TraceRecord[] = [
    {
      ts: "2026-11-30T00:00:00Z",
      ms: 10,
      trace_id: "run-1",
      seq: 1,
      request: mkReq([{ role: "user", content: "Check ticket 12. End with ANSWER:" }]),
      response: {
        ...reply({ calls: [{ name: "get_ticket", input: { id: "12" } }] }),
        content: [
          { type: "tool_use", id: "call_1", name: "get_ticket", input: { id: "12" }, caller: { type: "direct" } },
        ],
      },
    },
    {
      ts: "2026-11-30T00:00:01Z",
      ms: 10,
      trace_id: "run-1",
      seq: 2,
      request: mkReq([
        { role: "user", content: "Check ticket 12. End with ANSWER:" },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "Not found: 12", is_error: true }] },
      ]),
      response: reply({ text: "Ticket 12 is open." }), // missing ANSWER: line
    },
    {
      ts: "2026-11-30T00:00:02Z",
      ms: 10,
      trace_id: "run-2",
      seq: 1,
      request: mkReq([{ role: "user", content: "Find timeout tickets." }]),
      response: reply({
        calls: [
          { name: "search_tickets", input: { text: "timeout" } },
          { name: "search_tickets", input: { text: "timed out" } },
        ],
      }),
    },
  ];

  const proposals = mineTraceRecords(records);
  const ids = proposals.map((p) => p.id);
  assert.ok(ids.includes("prop-forgiving-get-ticket"));
  assert.ok(ids.includes("prop-stem-search-tickets"));
  assert.ok(ids.includes("prop-answer-line-check"));
});

test("assertToolsStableAcrossSession catches mid-session tool mutation and between-sessions eval runs cleanly", async () => {
  const r1: Request = { model: "fake", max_tokens: 100, messages: [], tools: [{ name: "a", input_schema: { type: "object" } }] };
  const r2: Request = { model: "fake", max_tokens: 100, messages: [], tools: [{ name: "a", input_schema: { type: "object" } }] };
  const r3: Request = { model: "fake", max_tokens: 100, messages: [], tools: [{ name: "b", input_schema: { type: "object" } }] };

  assert.deepEqual(assertToolsStableAcrossSession([r1, r2]), { stable: true });
  assert.deepEqual(assertToolsStableAcrossSession([r1, r3]), { stable: false, divergedAtTurn: 2 });

  const desk = createDesk(40, 4);
  const bundle = buildHandoffBundle([]);
  const timeoutIds = desk.tickets.filter((t) => t.status === "open" && desk.timeoutIds.has(t.id)).map((t) => t.id);

  // Verify candidateExecute matches all timeout variants in one search
  const exec = candidateExecute(desk);
  const searchOut = exec({
    type: "tool_use",
    id: "s1",
    name: "search_tickets",
    input: { text: "timeout" },
    caller: { type: "direct" },
  });
  for (const id of timeoutIds) assert.ok(searchOut.includes(id), `expected ${id} in stem search`);

  const candModel = scripted([
    reply({
      text: `ANSWER: T-0012=${desk.byId.get("T-0012")!.status}, T-0031=${desk.byId.get("T-0031")!.status}`,
    }),
    reply({ text: `ANSWER: ${timeoutIds.join(" ")}` }),
  ]);

  const evalRes = await runBetweenSessionsEval({
    arm: "candidate",
    bundle,
    desk,
    model: candModel,
    record: false,
  });
  assert.equal(evalRes.passed, 2);
  assert.equal(evalRes.toolsStable, true);
});
