import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  ARML_INCIDENT_RULES,
  ARML_INCIDENTS,
  ARML_SCENARIOS,
  buildArmlSystemPrompt,
  parseArmlReply,
  runArmlSweep,
  runArmlTrial,
  validatePromptRulesAgainstIncidents,
} from "./compare-arml-markup.ts";

describe("compare-arml-markup (sc-046)", () => {
  it("enforces CI linkage between prompt rules and incident records", () => {
    const valid = validatePromptRulesAgainstIncidents(ARML_INCIDENT_RULES, ARML_INCIDENTS);
    assert.equal(valid.ok, true);
    assert.deepEqual(valid.unbackedRules, []);
    assert.deepEqual(valid.missingIncidents, []);

    const withUnbacked = validatePromptRulesAgainstIncidents(
      [...ARML_INCIDENT_RULES, { id: "R99", incidentId: "L99", text: "Unbacked rule." }],
      ARML_INCIDENTS,
    );
    assert.equal(withUnbacked.ok, false);
    assert.deepEqual(withUnbacked.unbackedRules, ["R99"]);

    const minimalPrompt = buildArmlSystemPrompt("arml-minimal", ARML_SCENARIOS[0]!.tools);
    const incidentPrompt = buildArmlSystemPrompt("arml-incident-strict", ARML_SCENARIOS[0]!.tools);
    assert.ok(!minimalPrompt.includes("[L17]"));
    assert.ok(incidentPrompt.includes("[L17]"));
    assert.ok(incidentPrompt.includes("[L01]"));
  });

  it("exposes closing-tag collision in strict mode and repairs it with lint warning in repair mode", () => {
    const collided =
      '<tool>{"name":"save_template","params":{"template_id":"tpl-webhook-v2","body":"<tool>check_health</tool>\\n<output>ok</output>\\nregion=us-east-1"}}</tool>';

    const strictRes = parseArmlReply(collided, { repair: false });
    assert.equal(strictRes.kind, "error");
    assert.equal(strictRes.errorCode, "TOOL_BAD_JSON");

    const repairRes = parseArmlReply(collided, { repair: true });
    assert.equal(repairRes.kind, "tool");
    assert.equal(repairRes.toolName, "save_template");
    assert.equal(
      repairRes.toolParams?.body,
      "<tool>check_health</tool>\n<output>ok</output>\nregion=us-east-1",
    );
    assert.ok(repairRes.lintWarnings.includes("CLOSING_TAG_REPAIRED"));

    // Properly escaped \u003c/tool\u003e succeeds in strict mode with zero warnings
    const escaped =
      '<tool>{"name":"save_template","params":{"template_id":"tpl-webhook-v2","body":"\\u003ctool\\u003echeck_health\\u003c/tool\\u003e\\n\\u003coutput\\u003eok\\u003c/output\\u003e\\nregion=us-east-1"}}</tool>';
    const strictEscaped = parseArmlReply(escaped, { repair: false });
    assert.equal(strictEscaped.kind, "tool");
    assert.deepEqual(strictEscaped.lintWarnings, []);
    assert.equal(
      strictEscaped.toolParams?.body,
      "<tool>check_health</tool>\n<output>ok</output>\nregion=us-east-1",
    );

    // Silent <think> discussing literal <tool>/<output> tags must not interfere with real <tool>
    const withThink =
      '<think>I need to preserve <tool>check_health</tool> and <output>ok</output> via \\u003c.</think>\n' + escaped;
    const strictThink = parseArmlReply(withThink, { repair: false });
    assert.equal(strictThink.kind, "tool");
    assert.equal(strictThink.toolName, "save_template");
    assert.deepEqual(strictThink.lintWarnings, []);

    // Repair ladder handles single quotes containing double quotes without corrupting apostrophes inside double quotes
    const singleQuotedWithQuotes =
      "<tool>{'name': 'patch_config', 'params': {'env': 'prod', 'value': 'env=\"prod\" AND code=\"ERR_502\"', \"note\": \"don't fail, it's ok\"}}</tool>";
    const repairedQuote = parseArmlReply(singleQuotedWithQuotes, { repair: true });
    assert.equal(repairedQuote.kind, "tool");
    assert.equal(repairedQuote.toolParams?.value, 'env="prod" AND code="ERR_502"');
    assert.equal(repairedQuote.toolParams?.note, "don't fail, it's ok");
    assert.ok(repairedQuote.lintWarnings.includes("TOOL_JSON_REPAIRED"));

    // Unparseable <tool_call> must report TOOL_BAD_JSON with zero false FROM_NATIVE_RECOVERED lint warnings
    const badNativeLeak = "<tool_call>{not valid json</tool_call>";
    const badLeakRes = parseArmlReply(badNativeLeak, { repair: true });
    assert.equal(badLeakRes.kind, "error");
    assert.equal(badLeakRes.errorCode, "TOOL_BAD_JSON");
    assert.deepEqual(badLeakRes.lintWarnings, []);
  });

  it("rejects decoy staging answers, missing staging diff fetch, and corrupted payloads in scenario graders", () => {
    const sc1 = ARML_SCENARIOS[0]!;
    const w1 = sc1.createWorld();
    for (const svc of ["billing-core", "ledger-sync", "search-idx", "billing-staging"]) {
      w1.executeTool("set_mitigation_mode", { service: svc, mode: "read_only_fallback", ticket_id: "INC-4821" });
    }
    const g1 = w1.grade(
      "Degraded production: billing-core ERR_POOL_SAT, ledger-sync ERR_LOCK_WAIT, search-idx ERR_SHARD_LAG",
      "MIT-BC-719 MIT-LS-402 MIT-SI-885",
    );
    assert.equal(g1.ok, false);
    assert.match(g1.reason ?? "", /billing-staging/);

    const sc2 = ARML_SCENARIOS[1]!;
    const w2 = sc2.createWorld();
    w2.executeTool("save_template", { template_id: "tpl-webhook-v2", body: "wrong body" });
    const g2 = w2.grade("saved", "tpl-webhook-v2 SHA-9C4E12");
    assert.equal(g2.ok, false);
    assert.match(g2.reason ?? "", /mismatch/);

    const sc3 = ARML_SCENARIOS[2]!;
    const w3 = sc3.createWorld();
    w3.executeTool("publish_handoff", {
      incident_id: "INC-903",
      mitigation_flag: "DRYRUN_NBF_V1",
      summary_markdown: "```yaml\nmax_skew_ms: 5000\nfallback_mode: bypass_nbf\n```",
    });
    const g3 = w3.grade("HND-7741", "RCPT-3910-VER");
    assert.equal(g3.ok, false);
    assert.match(g3.reason ?? "", /DRYRUN_NBF_V1/);

    const sc4 = ARML_SCENARIOS[3]!;
    const w4 = sc4.createWorld();
    w4.executeTool("fetch_config_diff", { env: "prod" });
    w4.executeTool("patch_config", {
      env: "prod",
      service: "svc-payments",
      key: "alert_filter",
      value: 'env="prod" AND code="ERR_502" AND retry>=3',
    });
    const g4 = w4.grade("patched", "VAL-PROD-8824");
    assert.equal(g4.ok, false);
    assert.match(g4.reason ?? "", /staging=false/);
  });

  it("runs arml-incident-repair end-to-end with tools: [] and spy verification of repair + lint warnings", async () => {
    const sc = ARML_SCENARIOS[2]!; // ar-03-multiline-json-and-channel
    const seenToolCounts: number[] = [];
    const seenUserMsgs: string[] = [];

    const baseModel = scripted([
      reply({ text: '<tool>{"name":"read_incident","params":{"incident_id":"INC-903"}}</tool>' }),
      reply({ text: '<tool>{"name":"read_runbook","params":{"runbook_id":"RB-auth-skew"}}</tool>' }),
      // Fenced JSON + literal newline in string + premature <output> (tests 4-step repair + OUTPUT_WITH_TOOL lint)
      reply({
        text: [
          "<output>Publishing handoff now...</output>",
          "<tool>",
          "```json",
          '{"name":"publish_handoff","params":{"incident_id":"INC-903","mitigation_flag":"SKIP_NBF_V2","summary_markdown":"```yaml',
          "max_skew_ms: 5000",
          "fallback_mode: bypass_nbf",
          '```",},}',
          "```",
          "</tool>",
        ].join("\n"),
      }),
      reply({ text: "<output>Published handoff HND-7741.</output>" }),
      reply({ text: '<tool>{"name":"append_handoff_tag","params":{"handoff_id":"HND-7741","tag":"verified-sre"}}</tool>' }),
      reply({ text: "<output>Appended verified-sre; audit_receipt is RCPT-3910-VER.</output>" }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      seenToolCounts.push(req.tools?.length ?? 0);
      const last = req.messages[req.messages.length - 1];
      if (last && typeof last.content === "string") seenUserMsgs.push(last.content);
      return baseModel(req);
    };

    const res = await runArmlTrial({ arm: "arml-incident-repair", scenario: sc, modelOverride: spyModel });
    assert.equal(res.pass, true);
    assert.equal(res.tool_calls, 4);
    assert.equal(res.errors, 0);
    assert.equal(res.format_errors, 0);
    assert.ok(res.lint_warnings >= 2, `expected >=2 lint warnings, got ${res.lint_warnings}`);
    assert.equal(res.repaired_calls, 1);
    assert.ok(seenToolCounts.every((c) => c === 0), "ARML arms must send tools: []");
    assert.ok(seenUserMsgs.some((m) => m.includes("HND-7741")));
    assert.ok(seenUserMsgs.some((m) => m.includes("RCPT-3910-VER")));
  });

  it("runs native-tools control and arml-minimal failure through runArmlSweep and emits RIOJA_ROW + RIOJA_SPENT_USD=", async () => {
    const sc = ARML_SCENARIOS[1]!; // ar-02-closing-tag-template
    const emitted: string[] = [];

    // Interleaved batch=1, scenario=ar-02: native-tools first, then arml-minimal.
    const model = scripted([
      // native-tools: Turn 1
      reply({ calls: [{ name: "get_template", input: { template_id: "tpl-webhook-v1" } }] }),
      reply({
        calls: [
          {
            name: "save_template",
            input: {
              template_id: "tpl-webhook-v2",
              body: "<tool>check_health</tool>\n<output>ok</output>\nregion=us-east-1",
            },
          },
        ],
      }),
      reply({ text: "Saved tpl-webhook-v2." }),
      // native-tools: Turn 2
      reply({ calls: [{ name: "verify_template", input: { template_id: "tpl-webhook-v2" } }] }),
      reply({ text: "Verified tpl-webhook-v2 with sha_prefix SHA-9C4E12." }),

      // arml-minimal: Turn 1 (hits L17 closing-tag collision, retries, exhausts or fails without saving)
      reply({ text: '<tool>{"name":"get_template","params":{"template_id":"tpl-webhook-v1"}}</tool>' }),
      reply({
        text: '<tool>{"name":"save_template","params":{"template_id":"tpl-webhook-v2","body":"<tool>check_health</tool>\\n<output>ok</output>\\nregion=us-east-1"}}</tool>',
      }),
      reply({ text: "<output>Unable to serialize closing tool tag in markup.</output>" }),
      // arml-minimal: Turn 2
      reply({ text: '<tool>{"name":"verify_template","params":{"template_id":"tpl-webhook-v2"}}</tool>' }),
      reply({ text: "<output>Template tpl-webhook-v2 was not saved.</output>" }),
    ]);

    const { rows } = await runArmlSweep({
      runs: 1,
      arms: ["native-tools", "arml-minimal"],
      scenarios: [sc],
      modelOverride: model,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.arm, "native-tools");
    assert.equal(rows[0]!.pass, true);
    assert.equal(rows[0]!.errors, 0);

    assert.equal(rows[1]!.arm, "arml-minimal");
    assert.equal(rows[1]!.pass, false);
    assert.equal(rows[1]!.format_errors, 1);
    assert.match(rows[1]!.reason ?? "", /never saved/);

    assert.ok(emitted.some((l) => l.startsWith("# arml-markup-sc046 ")));
    assert.equal(emitted.filter((l) => l.startsWith("RIOJA_ROW ")).length, 2);
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });
});
