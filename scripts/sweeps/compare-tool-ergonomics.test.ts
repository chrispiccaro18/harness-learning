import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  buildToolsForArm,
  buildWorkspace,
  executeToolForArm,
  parseAnswerLine,
  runToolErgonomicsSweep,
  runToolErgonomicsTrial,
  TOOL_ERGONOMICS_ARMS,
  TOOL_ERGONOMICS_SCENARIOS,
} from "./compare-tool-ergonomics.ts";

function toolCall(name: string, input: Record<string, unknown>): Anthropic.ToolUseBlock {
  return { type: "tool_use", id: `call-${name}`, name, input, caller: { type: "direct" } };
}

describe("compare-tool-ergonomics (sc-076)", () => {
  it("builds deterministic multi-service workspace with neighbor UUID traps and ~3x concise compression", () => {
    const ws = buildWorkspace();
    assert.equal(ws.users.length, 36);
    assert.equal(ws.projects.length, 12);
    assert.equal(ws.tasks.length, 72);
    assert.equal(ws.channels.length, 10);
    assert.equal(ws.threads.length, 45);
    assert.equal(ws.events.length, 54);
    assert.equal(ws.runbooks.length, 24);

    // Neighbor UUID trap: cert-edge-eu-08 (event-39) and cert-edge-eu-09 (event-42) share 34-char prefix.
    const ev08 = ws.events[39]!;
    const ev09 = ws.events[42]!;
    assert.equal(ev08.target_ref, "cert-edge-eu-08");
    assert.equal(ev09.target_ref, "cert-edge-eu-09");
    assert.equal(ev08.uuid.slice(0, 34), ev09.uuid.slice(0, 34));
    assert.notEqual(ev08.uuid, ev09.uuid);

    // Verify task-58 sits deep past page 3 in unfiltered pagination.
    assert.equal(ws.tasks[58]!.key, "MIG-219");
    assert.equal(ws.tasks[58]!.status, "blocked");

    // Verify concise mode is substantially smaller than raw-crud-uuid and detailed mode,
    // and omits Turn-2 deep fields until response_format="detailed" is requested.
    const rawExec = executeToolForArm("raw-crud-uuid", ws);
    const wfExec = executeToolForArm("workflow-prefix", ws);

    const rawTasksPage1 = rawExec(toolCall("asana_list_tasks", { page: 1 }));
    const rawEventsPage1 = rawExec(toolCall("audit_list_events", { page: 1 }));
    assert.ok(!rawTasksPage1.includes("rollback_sql_hash"), "raw list_tasks must omit deep item fields");
    assert.ok(!rawEventsPage1.includes("approval_signature"), "raw list_events must omit deep item fields");

    const conciseTasksPage1 = wfExec(toolCall("asana_search_tasks", { page: 1, response_format: "concise" }));
    const ratio = Buffer.byteLength(rawTasksPage1, "utf8") / Buffer.byteLength(conciseTasksPage1, "utf8");
    assert.ok(ratio >= 2.5, `expected >=2.5x byte reduction in concise task list, got ${ratio.toFixed(2)}x`);

    // Optional list filters with non-matching values should return 0 results without throwing errors.
    const emptyFilterRes = JSON.parse(
      wfExec(toolCall("asana_search_tasks", { project: "nonexistent-project", response_format: "concise" })),
    ) as { total_count: number };
    assert.equal(emptyFilterRes.total_count, 0);

    const conciseEvt = wfExec(toolCall("audit_get_event_bundle", { event_id: "CHG-7720", response_format: "concise" }));
    const detailedEvt = wfExec(
      toolCall("audit_get_event_bundle", { event_id: "CHG-7720", response_format: "detailed" }),
    );
    assert.ok(!conciseEvt.includes("SIG-PAY-9942-EV"), "concise event must omit approval_signature");
    assert.ok(!conciseEvt.includes("WAV-2026-318"), "concise event must omit compliance_waiver_id");
    assert.ok(detailedEvt.includes("SIG-PAY-9942-EV") && detailedEvt.includes("WAV-2026-318"));

    const conciseRb = wfExec(
      toolCall("docs_get_runbook_section", { runbook_id: "rb-search-rate-limit", response_format: "concise" }),
    );
    const detailedRb = wfExec(
      toolCall("docs_get_runbook_section", { runbook_id: "rb-search-rate-limit", response_format: "detailed" }),
    );
    assert.ok(!conciseRb.includes("whk-search-9914"), "concise runbook must omit pager_webhook_key");
    assert.ok(detailedRb.includes("whk-search-9914") && detailedRb.includes("4200"));
  });

  it("maintains strict prefix vs suffix tool parity and zero answer leakage in prompts/schemas", () => {
    const prefixTools = buildToolsForArm("workflow-prefix");
    const suffixTools = buildToolsForArm("workflow-suffix");
    assert.equal(prefixTools.length, 10);
    assert.equal(suffixTools.length, 10);

    const byDescPrefix = new Map(prefixTools.map((t) => [t.description, t]));
    for (const st of suffixTools) {
      const pt = byDescPrefix.get(st.description);
      assert.ok(pt, `missing prefix counterpart for ${st.name}`);
      assert.deepEqual(st.input_schema, pt.input_schema);
      assert.notEqual(st.name, pt.name);
    }

    const secretAnswers = [
      "8e31d4f",
      "CHG-7720",
      "SIG-PAY-9942-EV",
      "WAV-2026-318",
      "priya.nair",
      "oncall-search-primary",
      "PR-4189",
      "whk-search-9914",
      "MIG-219",
      "LOCK-904",
      "SUP-887",
      "sha256-7f2c91b0",
      "DBA-SIG-6642",
      "gateway-eu-west",
      "tariq.almansoor",
      "SEC-884",
      "fp-9e4a11c8-72d0",
      "RNW-EU-094",
    ];
    const allSchemaText = TOOL_ERGONOMICS_ARMS.flatMap((arm) =>
      buildToolsForArm(arm).map((t) => JSON.stringify(t)),
    ).join("\n");
    const allPromptText = TOOL_ERGONOMICS_SCENARIOS.map((s) => `${s.turn1Prompt}\n${s.turn2Prompt}`).join("\n");
    for (const secret of secretAnswers) {
      assert.ok(!allSchemaText.includes(secret), `tool schema leaked answer token ${secret}`);
      assert.ok(!allPromptText.includes(secret), `scenario prompt leaked answer token ${secret}`);
    }
  });

  it("grades true answers cleanly and rejects decoys or malformed ANSWER lines", () => {
    const [s1, s2, s3, s4] = TOOL_ERGONOMICS_SCENARIOS;
    assert.equal(s1!.checkTurn1("ANSWER: owner=elena.vance; sha=8e31d4f; ticket=CHG-7720").ok, true);
    const decoyHit = s1!.checkTurn1("ANSWER: owner=elena.vasquez; sha=4c19b0e; ticket=CHG-7701");
    assert.equal(decoyHit.ok, false);
    assert.match(decoyHit.reason ?? "", /matched decoy value/);
    assert.equal(s1!.checkTurn1("The answer is elena.vance 8e31d4f CHG-7720 without prefix").ok, false);
    assert.equal(s1!.checkTurn2("ANSWER: signature=SIG-PAY-9942-EV; waiver=WAV-2026-318").ok, true);

    assert.equal(s2!.checkTurn1("ANSWER: owner=priya.nair; rotation=oncall-search-primary; pr=PR-4189").ok, true);
    assert.equal(s2!.checkTurn1("ANSWER: owner=marcus.lin; rotation=oncall-search-primary; pr=PR-4189").ok, false);
    assert.equal(s2!.checkTurn2("ANSWER: webhook_key=whk-search-9914; max_burst_rps=4200").ok, true);

    assert.equal(s3!.checkTurn1("ANSWER: key=MIG-219; lock_code=LOCK-904; upstream_ticket=SUP-887").ok, true);
    assert.equal(s3!.checkTurn1("ANSWER: key=MIG-201; lock_code=LOCK-102; upstream_ticket=SUP-101").ok, false);
    assert.equal(s3!.checkTurn2("ANSWER: rollback_sql_hash=sha256-7f2c91b0; dba_signoff_token=DBA-SIG-6642").ok, true);

    assert.equal(s4!.checkTurn1("ANSWER: cluster=gateway-eu-west; lead=tariq.almansoor; task=SEC-884").ok, true);
    assert.equal(s4!.checkTurn1("ANSWER: cluster=gateway-eu-central; lead=hanna.berg; task=SEC-881").ok, false);
    assert.equal(s4!.checkTurn2("ANSWER: fingerprint=fp-9e4a11c8-72d0; runbook_code=RNW-EU-094").ok, true);

    assert.deepEqual(parseAnswerLine("Notes\nANSWER: a=1; b=2"), { a: "1", b: "2" });
  });

  it("runs workflow-prefix end-to-end across concise Turn 1 and detailed Turn 2 using scripted fake model", async () => {
    const sc = TOOL_ERGONOMICS_SCENARIOS[0]!;
    const seenResults: string[] = [];
    const baseModel = scripted([
      reply({ calls: [{ name: "slack_search_threads", input: { query: "webhook HMAC" } }] }),
      reply({ calls: [{ name: "asana_get_task_bundle", input: { task_id: "PAY-142" } }] }),
      reply({
        text: "Resolved production incident.\nANSWER: owner=elena.vance; sha=8e31d4f; ticket=CHG-7720",
      }),
      reply({
        calls: [{ name: "audit_get_event_bundle", input: { event_id: "CHG-7720", response_format: "detailed" } }],
      }),
      reply({
        text: "Detailed audit fields retrieved.\nANSWER: signature=SIG-PAY-9942-EV; waiver=WAV-2026-318",
      }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      const last = req.messages.at(-1);
      if (last && Array.isArray(last.content)) {
        for (const blk of last.content) {
          if (blk.type === "tool_result" && typeof blk.content === "string") {
            seenResults.push(blk.content);
          }
        }
      }
      return baseModel(req);
    };

    const res = await runToolErgonomicsTrial({ arm: "workflow-prefix", scenario: sc, modelOverride: spyModel });
    assert.equal(res.pass, true);
    assert.equal(res.tool_calls, 3);
    assert.equal(res.errors, 0);
    assert.ok(seenResults[0]!.includes("8e31d4f") && seenResults[0]!.includes("CHG-7720"));
    assert.ok(seenResults[1]!.includes("elena.vance"));
    assert.ok(seenResults[2]!.includes("SIG-PAY-9942-EV") && seenResults[2]!.includes("WAV-2026-318"));
  });

  it("runs workflow-suffix and semantic-concise-crud end-to-end with scripted fake models", async () => {
    const sc3 = TOOL_ERGONOMICS_SCENARIOS[2]!;
    const suffixModel = scripted([
      reply({ calls: [{ name: "search_tasks_asana", input: { project: "ledger-v2", status: "blocked" } }] }),
      reply({ calls: [{ name: "get_task_bundle_asana", input: { task_id: "task-58" } }] }),
      reply({ text: "ANSWER: key=MIG-219; lock_code=LOCK-904; upstream_ticket=SUP-887" }),
      reply({
        calls: [{ name: "get_task_bundle_asana", input: { task_id: "task-58", response_format: "detailed" } }],
      }),
      reply({ text: "ANSWER: rollback_sql_hash=sha256-7f2c91b0; dba_signoff_token=DBA-SIG-6642" }),
    ]);

    const suffixRes = await runToolErgonomicsTrial({
      arm: "workflow-suffix",
      scenario: sc3,
      modelOverride: suffixModel,
    });
    assert.equal(suffixRes.pass, true);
    assert.equal(suffixRes.tool_calls, 3);
    assert.equal(suffixRes.errors, 0);

    const sc2 = TOOL_ERGONOMICS_SCENARIOS[1]!;
    const semanticModel = scripted([
      reply({ calls: [{ name: "asana_list_tasks", input: { query: "OPS-512" } }] }),
      reply({ calls: [{ name: "asana_list_comments", input: { task_id: "task-37" } }] }),
      reply({ calls: [{ name: "slack_list_threads", input: { channel: "#infra-alerts", query: "OPS-512" } }] }),
      reply({ calls: [{ name: "slack_get_thread_replies", input: { thread_id: "thread-21" } }] }),
      reply({ calls: [{ name: "docs_get_runbook", input: { runbook_id: "rb-search-rate-limit" } }] }),
      reply({ text: "ANSWER: owner=priya.nair; rotation=oncall-search-primary; pr=PR-4189" }),
      reply({
        calls: [
          { name: "docs_get_runbook", input: { runbook_id: "rb-search-rate-limit", response_format: "detailed" } },
        ],
      }),
      reply({ text: "ANSWER: webhook_key=whk-search-9914; max_burst_rps=4200" }),
    ]);

    const semanticRes = await runToolErgonomicsTrial({
      arm: "semantic-concise-crud",
      scenario: sc2,
      modelOverride: semanticModel,
    });
    assert.equal(semanticRes.pass, true);
    assert.equal(semanticRes.tool_calls, 6);
    assert.equal(semanticRes.errors, 0);
  });

  it("tracks UUID errors and emits compliant RIOJA_ROW + RIOJA_SPENT_USD lines on raw-crud-uuid sweep", async () => {
    const sc4 = TOOL_ERGONOMICS_SCENARIOS[3]!;
    const ws = buildWorkspace();
    const wrongNeighborUuid = ws.events[39]!.uuid; // cert-edge-eu-08 decoy neighbor
    const badTypoUuid = `${ws.events[42]!.uuid.slice(0, -2)}ff`;
    const emitted: string[] = [];

    const model = scripted([
      reply({ calls: [{ name: "audit_get_event", input: { event_uuid: badTypoUuid } }] }),
      reply({ calls: [{ name: "audit_get_event", input: { event_uuid: wrongNeighborUuid } }] }),
      reply({ text: "ANSWER: cluster=gateway-eu-central; lead=hanna.berg; task=SEC-881" }),
      reply({ text: "ANSWER: fingerprint=fp-8d3b00a1-11c4; runbook_code=RNW-EU-081" }),
    ]);

    const { rows } = await runToolErgonomicsSweep({
      runs: 1,
      arms: ["raw-crud-uuid"],
      scenarios: [sc4],
      modelOverride: model,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.pass, false);
    assert.equal(row.errors, 1);
    assert.match(row.reason ?? "", /T1:.*matched decoy value "gateway-eu-central"/);
    assert.match(row.reason ?? "", /T2:.*matched decoy value "fp-8d3b00a1-11c4"/);

    const header = emitted.find((l) => l.startsWith("# tool-ergonomics-sc076"));
    const rowLine = emitted.find((l) => l.startsWith("RIOJA_ROW "));
    const spentLine = emitted.find((l) => l.startsWith("RIOJA_SPENT_USD="));
    assert.ok(header);
    assert.ok(rowLine);
    assert.ok(spentLine);
    const parsed = JSON.parse(rowLine.slice("RIOJA_ROW ".length)) as Record<string, unknown>;
    for (const k of [
      "batch",
      "arm",
      "scenario",
      "pass",
      "turns",
      "tool_calls",
      "total_input_tokens",
      "api_usd",
      "wall_s",
      "denials",
      "errors",
    ]) {
      assert.ok(k in parsed, `missing RIOJA_ROW field ${k}`);
    }
  });
});
