import assert from "node:assert/strict";
import test from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { CONTEXT_ROT_SCENARIOS, runContextRotSweep } from "./compare-context-rot.ts";

test("context-rot sweep grades exact code match and emits RIOJA_ROW + RIOJA_SPENT_USD", async () => {
  const lines: string[] = [];
  const sc = CONTEXT_ROT_SCENARIOS[0]!;
  const { rows } = await runContextRotSweep({
    runs: 1,
    arms: ["short-clean", "long-similar"],
    scenarios: [sc],
    distractorCount: 10,
    modelOverride: scripted([reply({ text: "NW-8841-PROD" }), reply({ text: "NW-1037-ALT" })]),
    emit: (l) => lines.push(l),
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.pass, true);
  assert.equal(rows[1]?.pass, false);
  assert.ok(lines.some((l) => l.startsWith("RIOJA_ROW ")));
  assert.ok(lines.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
});
