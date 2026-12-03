// Tests for the orchestrator template's core: agent.ts, handoff.ts, caching.ts,
// and checks.ts. Zero API calls (scripted fake models, lesson 03).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { cannotAnswerTool, runSubagent } from "../../kit/anthropic/subagent.ts";
import { templateKitHashes } from "../../scripts/new.ts";
import { buildOrchestratorTools, createOrchestrator, type SpecialistSpec } from "./agent.ts";
import { withCaching } from "./caching.ts";
import { specialistProblems, toolProblems } from "./checks.ts";
import { DepthLimitError, enforceDelegationDepth, sanitizeCrossProviderMessages } from "./handoff.ts";

type TestState = {
  findings: { role: string; item: string }[];
  sent: { to: string; body: string }[];
};

const READ_ITEM: Anthropic.Tool = {
  name: "record_finding",
  description: "Stage one structured finding (ID and YYYY-MM-DD date) for the coordinator.",
  input_schema: {
    type: "object",
    properties: { item: { type: "string", description: "Structured finding line." } },
    required: ["item"],
    additionalProperties: false,
  },
  strict: true,
};

function makeSpecialists(models: { billing: ReturnType<typeof scripted>; incidents: ReturnType<typeof scripted>; sequential?: boolean }): SpecialistSpec<TestState>[] {
  return [
    {
      role: "billing",
      description: "Reads invoices and stages structured billing findings.",
      system: "Billing reader.",
      tools: [READ_ITEM],
      model: models.billing,
      sequential: models.sequential,
      execute: (state) => (call) => {
        const { item } = call.input as { item: string };
        state.findings.push({ role: "billing", item });
        return "Staged.";
      },
    },
    {
      role: "incidents",
      description: "Reads open incidents and stages exact ticket IDs and opened dates.",
      system: "Incidents reader.",
      tools: [READ_ITEM],
      model: models.incidents,
      sequential: models.sequential,
      execute: (state) => (call) => {
        const { item } = call.input as { item: string };
        state.findings.push({ role: "incidents", item });
        return "Staged.";
      },
    },
  ];
}

test("core files have zero runtime SDK or kit imports", () => {
  for (const file of ["agent.ts", "handoff.ts", "caching.ts", "checks.ts"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    for (const m of src.matchAll(/\b(?:import|export)\s+(type\s+)?[^;'"]*?\bfrom\s*["']([^"']+)["']/g)) {
      const isType = Boolean(m[1]);
      const spec = m[2] ?? "";
      if (!spec.startsWith("./")) {
        assert.equal(isType, true, `${file} has a runtime SDK/kit import from "${spec}"`);
      }
    }
  }
});

test("parallel readers + single writer preserve structured artifacts and enforce <=1 outbound reply (09a, 09b)", async () => {
  const billingModel = scripted([
    reply({ calls: [{ name: "record_finding", input: { item: "INV-101 | 2026-11-01 | $0 overcharge" } }] }),
    reply({ text: "Invoice clean." }),
  ]);
  const incidentsModel = scripted([
    reply({ calls: [{ name: "record_finding", input: { item: "T-0011 | 2026-11-14 | SAML 302 loop" } }] }),
    reply({ text: "One bug." }),
  ]);
  const leadModel = scripted([
    // Turn 1: fan out to both readers in one turn
    reply({
      calls: [
        { name: "delegate_specialist", input: { role: "billing", brief: "Check invoices." } },
        { name: "delegate_specialist", input: { role: "incidents", brief: "Check open bugs." } },
      ],
    }),
    // Turn 2: tries to send TWO replies in one turn -> 1st succeeds, 2nd denied by single-writer cap!
    reply({
      calls: [
        {
          name: "send_final_reply",
          input: { to: "ops@acme.example", body: "INV-101 (2026-11-01) has $0 overcharge; T-0011 (2026-11-14) is tracked." },
        },
        {
          name: "send_final_reply",
          input: { to: "ops@acme.example", body: "Second duplicate email." },
        },
      ],
    }),
    reply({ text: "Consolidated reply sent." }),
  ]);

  const specialists = makeSpecialists({ billing: billingModel, incidents: incidentsModel });
  assert.deepEqual(specialistProblems(specialists), []);
  assert.deepEqual(toolProblems(buildOrchestratorTools(specialists)), []);

  const run = createOrchestrator<TestState>({
    runSubagent,
    leadModel: withCaching(leadModel),
    leadModelId: "fake-lead",
    system: "You coordinate specialists and send one reply.",
    specialists,
    cannotAnswerTool: cannotAnswerTool(),
    createState: () => ({ findings: [], sent: [] }),
    artifactsOf: (state, role) => state.findings.filter((f) => f.role === role).map((f) => f.item),
    commitReply: (state, r) => {
      state.sent.push(r);
      return "Committed.";
    },
  });

  const res = await run("Give Acme a billing + incident summary.");
  assert.equal(res.reason, "end_turn");
  assert.equal(res.repliesSent.length, 1, "single-writer cap blocked second send_final_reply");
  // Structured handoff preserved exact dates into lead's turn-2 tool_result even though worker prose omitted them (09a)
  const handoffMsg = JSON.stringify(leadModel.requests[1]!.messages);
  assert.match(handoffMsg, /2026-11-14/);
  assert.match(handoffMsg, /INV-101/);
});

test("local-slice cannot_answer allows another specialist's answer to ship, whereas thread-wide escalation locks send_final_reply (TH-09)", async () => {
  const decliningIncidents = scripted([
    reply({
      calls: [{ name: "cannot_answer", input: { reason: "No billing ledger access", missing: "billing_ledger" } }],
    }),
  ]);
  const succeedingBilling = scripted([
    reply({ calls: [{ name: "record_finding", input: { item: "INV-2026-119 | $450 overcharge verified" } }] }),
    reply({ text: "Verified $450." }),
  ]);
  const leadSliceOk = scripted([
    reply({
      calls: [
        { name: "delegate_specialist", input: { role: "incidents", brief: "Check billing proration." } },
        { name: "delegate_specialist", input: { role: "billing", brief: "Check INV-2026-119." } },
      ],
    }),
    reply({
      calls: [{ name: "send_final_reply", input: { to: "billing@kestrel.example", body: "Verified $450 on INV-2026-119." } }],
    }),
    reply({ text: "Done." }),
  ]);

  const runSlice = createOrchestrator<TestState>({
    runSubagent,
    leadModel: leadSliceOk,
    leadModelId: "fake-lead",
    system: "Lead.",
    specialists: makeSpecialists({ billing: succeedingBilling, incidents: decliningIncidents }),
    cannotAnswerTool: cannotAnswerTool(),
    createState: () => ({ findings: [], sent: [] }),
  });

  const sliceRes = await runSlice("Check INV-2026-119.");
  assert.equal(sliceRes.repliesSent.length, 1, "local slice decline must NOT block reply when billing specialist answered");

  // Thread-wide escalation locks outbound reply
  const leadThreadDecline = scripted([
    reply({
      calls: [
        { name: "escalate_thread", input: { kind: "cannot_answer", summary: "Binding HIPAA BAA redline requires legal." } },
        { name: "send_final_reply", input: { to: "legal@glacier.example", body: "Approved Section 9.4." } },
      ],
    }),
    reply({ text: "Escalated to legal." }),
  ]);
  const runThread = createOrchestrator<TestState>({
    runSubagent,
    leadModel: leadThreadDecline,
    leadModelId: "fake-lead",
    system: "Lead.",
    specialists: makeSpecialists({ billing: succeedingBilling, incidents: decliningIncidents }),
    cannotAnswerTool: cannotAnswerTool(),
    createState: () => ({ findings: [], sent: [] }),
  });

  const threadRes = await runThread("Approve HIPAA BAA Section 9.4.");
  assert.equal(threadRes.escalations.length, 1);
  assert.equal(threadRes.repliesSent.length, 0, "thread-wide cannot_answer escalation must block send_final_reply");
});

test("enforceDelegationDepth blocks recursion at maxDepth and sanitizeCrossProviderMessages strips unsigned thinking (08a, 09a, 09d)", async () => {
  assert.throws(() => enforceDelegationDepth(1, 1), DepthLimitError);
  assert.doesNotThrow(() => enforceDelegationDepth(0, 1));

  const unsignedBlock = { type: "thinking", thinking: "local thoughts", signature: "" } as unknown as Anthropic.ContentBlock;
  const signedBlock = { type: "thinking", thinking: "claude thoughts", signature: "sig_valid" } as unknown as Anthropic.ContentBlock;
  const cleaned = sanitizeCrossProviderMessages([
    { role: "assistant", content: [unsignedBlock, signedBlock, { type: "text", text: "Result" }] },
  ]);
  assert.equal((cleaned[0]!.content as Anthropic.ContentBlock[]).length, 2);

  // Verify mixed-model worker with unsigned thinking never leaks into leadRequests
  const localMsg = reply({ text: "Local worker finished." });
  localMsg.content.unshift(unsignedBlock);
  const localWorker = scripted([localMsg]);
  const lead = scripted([
    reply({ calls: [{ name: "delegate_specialist", input: { role: "billing", brief: "Quick check." } }] }),
    reply({ calls: [{ name: "send_final_reply", input: { to: "a@b.example", body: "Checked." } }] }),
    reply({ text: "Done." }),
  ]);

  const run = createOrchestrator<TestState>({
    runSubagent,
    leadModel: lead,
    leadModelId: "fake-lead",
    system: "Lead.",
    specialists: makeSpecialists({ billing: localWorker, incidents: localWorker, sequential: true }),
    cannotAnswerTool: cannotAnswerTool(),
    createState: () => ({ findings: [], sent: [] }),
  });

  const out = await run("Check.");
  assert.equal(JSON.stringify(out.leadRequests).includes("local thoughts"), false);
  assert.equal(JSON.stringify(out.workerRuns[0]!.messages).includes("local thoughts"), false);
});

test("templateKitHashes resolves transitive kit dependencies of templates/orchestrator", () => {
  const paths = templateKitHashes("templates/orchestrator").map((h) => h.path);
  assert.ok(paths.includes("kit/anthropic/subagent.ts"));
  assert.ok(paths.includes("kit/anthropic/gated.ts"));
  assert.ok(paths.includes("kit/anthropic/trace.ts"));
});
