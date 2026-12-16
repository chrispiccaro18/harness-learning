import assert from "node:assert/strict";
import test from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  applyCheckedPatch,
  gradeAuditJson,
  MUTATING_SCENARIOS,
  runStateCompactionSweep,
  runStateCompactionTrial,
} from "./compare-state-compaction.ts";

test("applyCheckedPatch overwrites superseded keys and deletes removed keys", () => {
  const s1 = applyCheckedPatch({}, '{"set":{"acme.refund_cap":"250","acme.legacy":"active"}}');
  const s2 = applyCheckedPatch(s1, '{"set":{"acme.refund_cap":"450"},"delete":["acme.legacy"]}');
  assert.deepEqual(s2, { "acme.refund_cap": "450" });
});

test("gradeAuditJson scores exact key matches and names mismatches", () => {
  const ok = gradeAuditJson('{"a":"1","b":"two"}', { a: "1", b: "two" });
  assert.equal(ok.ok, true);
  assert.equal(ok.matched, 2);
  const bad = gradeAuditJson('{"a":"1","b":"old"}', { a: "1", b: "two" });
  assert.equal(bad.ok, false);
  assert.equal(bad.matched, 1);
  assert.match(bad.reason ?? "", /b: got "old" want "two"/);
});

test("keyed-state-patch compacts twice and emits RIOJA_ROW + RIOJA_SPENT_USD", async () => {
  const scenario = MUTATING_SCENARIOS[0]!;
  const lines: string[] = [];
  // 6 turns + 2 compactions + 1 audit = 9 model calls
  const model = scripted([
    reply({ text: "Ack 1." }),
    reply({ text: "Ack 2." }),
    reply({ text: '{"set":{"acme.tier":"growth","acme.refund_cap":"400","inc_42.owner":"bob"}}' }),
    reply({ text: "Ack 3." }),
    reply({ text: "Ack 4." }),
    reply({ text: "Ack 5." }),
    reply({
      text: '{"set":{"acme.tier":"enterprise","acme.refund_cap":"500","acme.legacy_credit":"revoked","inc_42.owner":"carol","inc_42.status":"escalated","beta.sla_hours":"4"}}',
    }),
    reply({ text: "Ack 6." }),
    reply({ text: JSON.stringify(scenario.expected) }),
  ]);

  const { rows } = await runStateCompactionSweep({
    runs: 1,
    arms: ["keyed-state-patch"],
    scenarios: [scenario],
    modelOverride: model,
    emit: (l) => lines.push(l),
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.pass, true);
  assert.equal(rows[0]?.matched_keys, 6);
  assert.ok(lines.some((l) => l.startsWith("RIOJA_ROW ")));
  assert.ok(lines.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
});

test("prose-summary trial runs end-to-end with scripted model", async () => {
  const scenario = MUTATING_SCENARIOS[1]!;
  const model = scripted([
    reply({ text: "Ack 1." }),
    reply({ text: "Ack 2." }),
    reply({ text: "Summary after turn 2." }),
    reply({ text: "Ack 3." }),
    reply({ text: "Ack 4." }),
    reply({ text: "Ack 5." }),
    reply({ text: "Summary after turn 5." }),
    reply({ text: "Ack 6." }),
    reply({ text: JSON.stringify(scenario.expected) }),
  ]);
  const res = await runStateCompactionTrial({ arm: "prose-summary", scenario, modelOverride: model });
  assert.equal(res.pass, true);
  assert.equal(res.matched_keys, 5);
});
