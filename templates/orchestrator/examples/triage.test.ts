// Offline scripted tests for `templates/orchestrator/examples/triage.ts` (0 API calls).
import assert from "node:assert/strict";
import { test } from "node:test";
import { reply, scripted } from "../../../kit/anthropic/fakes.ts";
import { cannotAnswerTool, runSubagent } from "../../../kit/anthropic/subagent.ts";
import { buildOrchestratorTools, createOrchestrator } from "../agent.ts";
import { specialistProblems, toolProblems } from "../checks.ts";
import { artifactsOf, commitReply, createTriageState, LEAD_SYSTEM, SPECIALISTS, validateReply } from "./triage.ts";

test("triage specialists and orchestrator tools pass static checks", () => {
  assert.deepEqual(specialistProblems(SPECIALISTS), []);
  assert.deepEqual(toolProblems(buildOrchestratorTools(SPECIALISTS)), []);
});

test("multi-intent thread delegates to both specialists and commits 1 reply to verified contact", async () => {
  const billingWorker = scripted([
    reply({ calls: [{ name: "check_invoice", input: { invoice_id: "INV-204" } }] }),
    reply({ text: "INV-204 checked." }),
  ]);
  const incidentWorker = scripted([
    reply({ calls: [{ name: "check_incident", input: { incident_id: "INC-19" } }] }),
    reply({ text: "INC-19 checked." }),
  ]);
  const lead = scripted([
    reply({
      calls: [
        { name: "delegate_specialist", input: { role: "billing", brief: "Verify INV-204." } },
        { name: "delegate_specialist", input: { role: "incidents", brief: "Check INC-19." } },
      ],
    }),
    // First tries unauthorized address -> denied, then sends to ops@corvid.example
    reply({
      calls: [{ name: "send_final_reply", input: { to: "stranger@external.example", body: "Leak." } }],
    }),
    reply({
      calls: [
        {
          name: "send_final_reply",
          input: {
            to: "ops@corvid.example",
            body: "INV-204 (2026-11-01) has $0 overcharge; INC-19 (opened 2026-11-18) is open.",
          },
        },
      ],
    }),
    reply({ text: "Sent." }),
  ]);

  const specialists = SPECIALISTS.map((s) => ({
    ...s,
    model: s.role === "billing" ? billingWorker : incidentWorker,
  }));

  const run = createOrchestrator({
    runSubagent,
    leadModel: lead,
    leadModelId: "fake-lead",
    system: LEAD_SYSTEM,
    specialists,
    cannotAnswerTool: cannotAnswerTool(),
    createState: createTriageState,
    artifactsOf,
    validateReply,
    commitReply,
  });

  const out = await run("From ops@corvid.example: check INV-204 and INC-19.");
  assert.equal(out.reason, "end_turn");
  assert.equal(out.state.sentReplies.length, 1);
  assert.equal(out.state.sentReplies[0]!.to, "ops@corvid.example");
  assert.match(out.state.sentReplies[0]!.body, /2026-11-18/);
});
