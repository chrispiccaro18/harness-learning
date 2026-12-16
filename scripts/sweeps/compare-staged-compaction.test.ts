import assert from "node:assert/strict";
import test from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  runStagedCompactionSweep,
  runStagedCompactionTrial,
  STAGED_SCENARIOS,
} from "./compare-staged-compaction.ts";

test("staged-by-age and background-presummary run cleanly and emit RIOJA_ROW", async () => {
  const sc = STAGED_SCENARIOS[0]!;
  // 7 turns + 1 summary + 1 audit = 9 calls per arm
  const makeModel = () =>
    scripted([
      reply({ text: "Ack 1." }),
      reply({ text: "Ack 2." }),
      reply({ text: "Ack 3." }),
      reply({ text: "Ack 4." }),
      reply({ text: "Ack 5." }),
      reply({ text: "Ack 6." }),
      reply({ text: "Ack 7." }),
      reply({ text: "Summary: ORION-7, budget 42000." }),
      reply({ text: JSON.stringify(sc.expected) }),
    ]);

  const staged = await runStagedCompactionTrial({
    arm: "staged-by-age",
    scenario: sc,
    modelOverride: makeModel(),
  });
  assert.equal(staged.pass, true);
  assert.equal(staged.matched_keys, 5);

  const lines: string[] = [];
  const { rows } = await runStagedCompactionSweep({
    runs: 1,
    arms: ["background-presummary"],
    scenarios: [sc],
    modelOverride: scripted([
      reply({ text: "Ack 1." }),
      reply({ text: "Ack 2." }),
      reply({ text: "Ack 3." }),
      reply({ text: "Ack 4." }),
      reply({ text: "Background summary: ORION-7, budget 42000." }),
      reply({ text: "Ack 5." }),
      reply({ text: "Ack 6." }),
      reply({ text: "Ack 7." }),
      reply({ text: JSON.stringify(sc.expected) }),
    ]),
    emit: (l) => lines.push(l),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.pass, true);
  assert.ok(lines.some((l) => l.startsWith("RIOJA_ROW ")));
  assert.ok(lines.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
});
