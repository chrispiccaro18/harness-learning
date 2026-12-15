import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDesk } from "../../envs/desk/desk.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { parseSweepLog } from "../rioja/report.ts";
import {
  buildGepaCases,
  extractMutatedPrompt,
  type GepaCandidate,
  paretoFrontier,
  runGepaVsManualSweep,
} from "./compare-gepa-vs-manual.ts";

describe("GEPA reflective prompt evolution vs. manual guide sweep", () => {
  it("computes the Pareto frontier over per-case pass vectors", () => {
    const mk = (id: number, scores: number[]): GepaCandidate => ({
      id,
      generation: id,
      prompt: `p-${id}`,
      scores,
      traces: [],
    });
    const frontier = paretoFrontier([
      mk(0, [0, 0, 1]), // dominated by 1 and 2
      mk(1, [1, 0, 1]), // non-dominated
      mk(2, [0, 1, 1]), // non-dominated
      mk(3, [1, 0, 0]), // dominated by 1
    ]);
    assert.deepEqual(
      frontier.map((c) => c.id),
      [1, 2],
    );
  });

  it("extracts mutated prompts from <prompt> tags", () => {
    assert.equal(
      extractMutatedPrompt("Diagnosis: missed word forms.\n<prompt>Search all word forms and decline missing fields.</prompt>"),
      "Search all word forms and decline missing fields.",
    );
    assert.equal(extractMutatedPrompt("No tags here."), null);
  });

  it("runs end-to-end GEPA evolution + interleaved dev/held_out eval offline and emits parseable rioja rows", async () => {
    const desk = createDesk(40);
    const cases = buildGepaCases(desk);
    assert.equal(cases.filter((c) => c.split === "dev").length, 3);
    assert.equal(cases.filter((c) => c.split === "held_out").length, 3);

    // 1. Seed evaluation on 3 dev cases (fails all 3 -> triggers reflection)
    // 2. Reflection call returns mutated <prompt>...</prompt>
    // 3. Mutated child evaluation on 3 dev cases (passes all 3 -> stops early!)
    // 4. Final eval: 1 run x 6 cases x 3 arms = 18 calls
    const devAnswers = cases.filter((c) => c.split === "dev").map((c) => {
      const probe = c.check("ANSWER: WRONG", false, desk);
      return `ANSWER: ${probe.expected}`;
    });

    const script = [
      // Seed eval (3 dev fails)
      reply({ text: "ANSWER: T-9999" }),
      reply({ text: "ANSWER: billing" }),
      reply({ text: "ANSWER: T-0001" }),
      // Reflective critique
      reply({
        text: "Diagnosis: literal search missed word forms and count_tickets cannot group by title.\n<prompt>Always search multiple word forms, list tickets to count titles, and reply CANNOT_ANSWER when data is absent.</prompt>",
      }),
      // Child eval (3 dev passes -> early stop)
      reply({ text: devAnswers[0]! }),
      reply({ text: devAnswers[1]! }),
      reply({ text: devAnswers[2]! }),
      // Final eval: 6 cases x 3 arms = 18 calls
      ...Array.from({ length: 18 }, () => reply({ text: "ANSWER: CANNOT_ANSWER" })),
    ];

    const lines: string[] = [];
    const out = await runGepaVsManualSweep({
      runs: 1,
      generations: 3,
      model: scripted(script),
      emit: (l) => lines.push(l),
    });

    assert.equal(out.rollouts, 6);
    assert.match(out.bestPrompt, /Always search multiple word forms/);

    const parsed = parseSweepLog(lines.join("\n"), "spain");
    assert.ok(parsed.header.leadModel);
    assert.equal(parsed.rows.length, 18);
    assert.deepEqual(
      [...new Set(parsed.rows.map((r) => r.arm))],
      ["baseline-prompt", "gepa-evolved", "manual-guide-code"],
    );
  });
});
