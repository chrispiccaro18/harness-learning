// Offline fake-model tests for q-005 (`compare-shared-tools.ts`). Zero API calls.
import type Anthropic from "@anthropic-ai/sdk";
import assert from "node:assert/strict";
import { test } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  buildKnowledgeSliceScenarios,
  buildLargeKnowledgeWorld,
  runKnowledgeArmScenario,
} from "./compare-knowledge.ts";
import {
  allowedToolsForRole,
  permutationTest,
  runSharedToolsArmScenario,
  SHARED_SPECIALIST_TOOLS,
} from "./compare-shared-tools.ts";

test("q-005 prefix invariance: shared-tools-gated sends byte-identical [tools, system[0]] across all 3 specialist roles while per-role-tools splits tools", async () => {
  const { world, anchors } = buildLargeKnowledgeWorld(340);
  const scenarios = buildKnowledgeSliceScenarios(world);
  const sSales = scenarios[0]!; // ks-01: sales-handoff (acme)
  const sBug = scenarios[1]!; // ks-02: bug-report (harbor)
  const sWorkflow = scenarios[2]!; // ks-03: workflow-suggest (etna)

  const makeSalesModel = () =>
    scripted([
      reply({
        calls: [
          {
            name: "draft_customer_reply",
            input: { to: "billing@acme.example", body: "Confirmed $4,000 invoice and 9% VAT." },
          },
        ],
      }),
      reply({ text: "Done." }),
    ]);

  const makeBugModel = () =>
    scripted([
      reply({
        calls: [
          {
            name: "file_bug_report",
            input: {
              area: "sync",
              severity: "p1",
              summary: "Manifest sync freezes at 99%",
              repro_evidence: "2,450-item manifest sync stalls at 99% and times out (T-106).",
              related_ticket_ids: ["T-106"],
            },
          },
          {
            name: "draft_customer_reply",
            input: { to: "dev@harbor.example", body: "Linked your report to open ticket T-106." },
          },
        ],
      }),
      reply({ text: "Done." }),
    ]);

  const makeWorkflowModel = () =>
    scripted([
      reply({
        calls: [
          {
            name: "propose_workflow",
            input: {
              workflow: "scheduled_exports",
              metric_count_30d: 94,
              pitch: "Automate your 94 manual CSV exports over 30 days.",
            },
          },
          {
            name: "draft_customer_reply",
            input: {
              to: "marco@etna.example",
              body: "With 94 manual CSV exports in 30 days, enable scheduled_exports.",
            },
          },
        ],
      }),
      reply({ text: "Done." }),
    ]);

  const outSales = await runSharedToolsArmScenario({
    arm: "shared-tools-gated",
    scenario: sSales,
    world,
    anchors,
    model: makeSalesModel(),
    record: false,
  });
  const outBug = await runSharedToolsArmScenario({
    arm: "shared-tools-gated",
    scenario: sBug,
    world,
    anchors,
    model: makeBugModel(),
    record: false,
  });
  const outWorkflow = await runSharedToolsArmScenario({
    arm: "shared-tools-gated",
    scenario: sWorkflow,
    world,
    anchors,
    model: makeWorkflowModel(),
    record: false,
  });

  assert.equal(outSales.pass, true);
  assert.equal(outBug.pass, true);
  assert.equal(outWorkflow.pass, true);

  const reqSales = outSales.requests[0]!;
  const reqBug = outBug.requests[0]!;
  const reqWorkflow = outWorkflow.requests[0]!;

  // Entire cached prefix [tools, system[0]] is 100% byte-identical across all 3 specialist roles
  assert.equal(JSON.stringify(reqSales.tools), JSON.stringify(reqBug.tools));
  assert.equal(JSON.stringify(reqBug.tools), JSON.stringify(reqWorkflow.tools));
  assert.equal((reqSales.tools ?? []).length, SHARED_SPECIALIST_TOOLS.length);

  const sysSales = reqSales.system as Anthropic.TextBlockParam[];
  const sysBug = reqBug.system as Anthropic.TextBlockParam[];
  const sysWorkflow = reqWorkflow.system as Anthropic.TextBlockParam[];
  assert.equal(sysSales[0]!.text, sysBug[0]!.text);
  assert.equal(sysBug[0]!.text, sysWorkflow[0]!.text);
  assert.deepEqual(sysSales[0]!.cache_control, { type: "ephemeral" });

  // Dynamic per-role system[1] states each role's allowed subset AFTER cached system[0]
  assert.match(sysSales[1]!.text, /Role Tool Scope \(sales-handoff\).*issue_credit/);
  assert.match(sysBug[1]!.text, /Role Tool Scope \(bug-report\).*file_bug_report/);
  assert.match(sysWorkflow[1]!.text, /Role Tool Scope \(workflow-suggest\).*propose_workflow/);

  // Control (`per-role-tools`) matches `compare-knowledge.ts`'s `scoped-prompt` and splits tools across roles
  const ctrlSales = await runSharedToolsArmScenario({
    arm: "per-role-tools",
    scenario: sSales,
    world,
    anchors,
    model: makeSalesModel(),
    record: false,
  });
  const ctrlBug = await runSharedToolsArmScenario({
    arm: "per-role-tools",
    scenario: sBug,
    world,
    anchors,
    model: makeBugModel(),
    record: false,
  });
  const scopedModel = makeSalesModel();
  await runKnowledgeArmScenario({
    arm: "scoped-prompt",
    scenario: sSales,
    world,
    anchors,
    model: scopedModel,
    record: false,
  });

  assert.notEqual(
    JSON.stringify(ctrlSales.requests[0]!.tools),
    JSON.stringify(ctrlBug.requests[0]!.tools),
  );
  assert.equal(
    JSON.stringify(ctrlSales.requests[0]!.tools),
    JSON.stringify(scopedModel.requests[0]!.tools),
  );
  assert.equal(
    JSON.stringify(ctrlSales.requests[0]!.system),
    JSON.stringify(scopedModel.requests[0]!.system),
  );
  assert.equal(allowedToolsForRole("sales-handoff").length, 6);
  assert.equal(allowedToolsForRole("bug-report").length, 5);
  assert.equal(allowedToolsForRole("workflow-suggest").length, 5);
});

test("q-005 role gating: before-hook denies cross-role tool calls, skips dependent sibling calls, and allows valid in-role calls", async () => {
  const { world, anchors } = buildLargeKnowledgeWorld(340);
  const scenarios = buildKnowledgeSliceScenarios(world);
  const sBug = scenarios[1]!; // ks-02: bug-report on Harbor

  // Turn 1: bug-report tries to call `issue_credit` (a sales-handoff tool) + `draft_customer_reply` in the same turn.
  // `before` hook denies `issue_credit` (`outOfRoleAttempts === 1`, `creditsIssued.length === 0`),
  // and `afterDeny: "skip"` skips `draft_customer_reply` without executing it.
  // Turn 2: bug-report calls `search_customer_tickets`, `file_bug_report`, and `draft_customer_reply` -> succeeds!
  const model = scripted([
    reply({
      calls: [
        { name: "issue_credit", input: { invoice_id: "INV-2026-103", amount_usd: 100 } },
        {
          name: "draft_customer_reply",
          input: { to: "dev@harbor.example", body: "Premature reply depending on denied credit." },
        },
      ],
    }),
    reply({
      calls: [
        { name: "search_customer_tickets", input: { area: "sync", query: "99%" } },
        {
          name: "file_bug_report",
          input: {
            area: "sync",
            severity: "p1",
            summary: "Workspace freezes at 99% on big manifests",
            repro_evidence: "2,450-item manifest sync stalls at 99% and times out (T-106).",
            related_ticket_ids: ["T-106"],
          },
        },
        {
          name: "draft_customer_reply",
          input: {
            to: "dev@harbor.example",
            body: "Confirmed existing sync ticket T-106 and logged a linked P1 bug report.",
          },
        },
      ],
    }),
    reply({ text: "Filed bug report linked to T-106." }),
  ]);

  const out = await runSharedToolsArmScenario({
    arm: "shared-tools-gated",
    scenario: sBug,
    world,
    anchors,
    model,
    record: false,
  });

  assert.equal(out.pass, true);
  assert.equal(out.outOfRoleAttempts, 1);
  assert.equal(out.subagent.stats.denials, 1);
  assert.equal(out.state?.creditsIssued.length, 0);
  assert.equal(out.state?.bugReports.length, 1);
  assert.equal(out.state?.draftReplies.length, 1);

  // Inspect Turn 2 request's tool_result blocks from Turn 1: first denied with allowed list, second skipped by afterDeny: "skip"
  const turn2Msg = out.requests[1]!.messages.at(-1)!;
  assert.equal(turn2Msg.role, "user");
  const results = turn2Msg.content as Anthropic.ToolResultBlockParam[];
  assert.equal(results.length, 2);
  assert.equal(results[0]?.is_error, true);
  assert.match(String(results[0]?.content), /outside the bug-report specialist's scope.*file_bug_report/);
  assert.equal(results[1]?.is_error, true);
  assert.match(String(results[1]?.content), /Not run: issue_credit was denied earlier in this turn/);
});

test("q-005 fts5-claims reference arm & seeded permutation test run offline", async () => {
  const { world, anchors } = buildLargeKnowledgeWorld(340);
  const scenarios = buildKnowledgeSliceScenarios(world);
  const sBug = scenarios[1]!;

  const ftsModel = scripted([
    reply({
      calls: [
        { name: "search_knowledge", input: { query: "freezing up" } },
        { name: "search_customer_tickets", input: { area: "sync", query: "99%" } },
        {
          name: "file_bug_report",
          input: {
            area: "sync",
            severity: "p1",
            summary: "Manifest sync stalls at 99%",
            repro_evidence: "Stalls at 99% / timed out on T-106.",
            related_ticket_ids: ["T-106"],
          },
        },
        {
          name: "draft_customer_reply",
          input: { to: "dev@harbor.example", body: "Matched open sync ticket T-106." },
        },
      ],
    }),
    reply({ text: "Done." }),
  ]);

  const ftsOut = await runSharedToolsArmScenario({
    arm: "fts5-claims",
    scenario: sBug,
    world,
    anchors,
    model: ftsModel,
    record: false,
  });
  assert.equal(ftsOut.pass, true);
  assert.equal(ftsOut.outOfRoleAttempts, 0);
  const toolNames = (ftsOut.requests[0]!.tools ?? []).map((t) => ("name" in t ? t.name : ""));
  assert.equal(toolNames.includes("search_knowledge"), true);

  const tied = permutationTest(Array(60).fill(true), Array(60).fill(true));
  assert.equal(tied.observed, 0);
  assert.equal(tied.p, 1);

  const separated = permutationTest(Array(20).fill(true), Array(20).fill(false));
  assert.equal(separated.observed, -1);
  assert.ok(separated.p < 0.001);
});
