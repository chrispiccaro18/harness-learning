import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  buildToolForArm,
  gradeRecords,
  permutationTest,
  runOneArm,
  validateTriageInput,
} from "./a-compare.ts";

const VALID_OTHER_CALLS = [
  { name: "triage", input: { message: 1, kind: "bug", area: "export", severity: "high", summary: "CSV missing last row" } },
  { name: "triage", input: { message: 2, kind: "question", area: "other", area_note: "account admin", severity: "low", summary: "Add second admin" } },
  { name: "triage", input: { message: 3, kind: "bug", area: "other", area_note: "mobile ios", severity: "high", summary: "iPhone crash" } },
  { name: "triage", input: { message: 4, kind: "bug", area: "billing", severity: "high", summary: "Seat billing mismatch" } },
  { name: "triage", input: { message: 5, kind: "question", area: "other", area_note: "feature request", severity: "low", summary: "Dark mode request" } },
  { name: "triage", input: { message: 6, kind: "question", area: "sync", severity: "medium", summary: "Slow sync" } },
];

describe("q-020 code-validated-schemas experiment (offline)", () => {
  it("builds strict: true only for strict-other and omits it for code-validated-other", () => {
    assert.equal(buildToolForArm("enum-unvalidated").strict, undefined);
    assert.equal(buildToolForArm("strict-other").strict, true);
    assert.equal(buildToolForArm("code-validated-other").strict, undefined);
  });

  it("rejects invalid enum values, wrong case, and missing area_note on other", () => {
    const errs = validateTriageInput(
      { message: 5, kind: "Bug", area: "feature", severity: "low", summary: "Dark mode" },
      true,
    );
    assert.equal(errs.length, 2);
    const noteErr = validateTriageInput(
      { message: 5, kind: "question", area: "other", severity: "low", summary: "Dark mode" },
      true,
    );
    assert.equal(noteErr.length, 1);
    assert.match(noteErr[0]!, /area_note/);
  });

  it("code-validated-other catches an invalid enum call and self-corrects on retry", async () => {
    const badFirstTurn = [
      ...VALID_OTHER_CALLS.slice(0, 4),
      { name: "triage", input: { message: 5, kind: "question", area: "feature", severity: "low", summary: "Dark mode" } },
      VALID_OTHER_CALLS[5]!,
    ];
    const model = scripted([
      reply({ calls: badFirstTurn }),
      reply({ calls: [VALID_OTHER_CALLS[4]!] }),
      reply({ text: "Triaged all 6 messages." }),
    ]);

    const outcome = await runOneArm("code-validated-other", 1, model, "claude-haiku-5-5", true);
    assert.equal(outcome.pass, true);
    assert.equal(outcome.schemaValid, true);
    assert.equal(outcome.outOfDomainClean, true);
    assert.equal(outcome.validationRejections, 1);
    assert.equal(outcome.turns, 3);
  });

  it("enum-unvalidated fails out-of-domain clean routing when forced into closed areas", () => {
    const forced = [
      { message: 1, kind: "bug", area: "export", severity: "high", summary: "CSV" },
      { message: 2, kind: "question", area: "login", severity: "low", summary: "Admin" },
      { message: 3, kind: "bug", area: "login", severity: "high", summary: "iOS" },
      { message: 4, kind: "bug", area: "billing", severity: "high", summary: "Seats" },
      { message: 5, kind: "question", area: "export", severity: "low", summary: "Dark mode" },
      { message: 6, kind: "question", area: "sync", severity: "medium", summary: "Sync" },
    ];
    const g = gradeRecords(forced, false);
    assert.equal(g.schemaValid, true);
    assert.equal(g.outOfDomainClean, false);
    assert.equal(g.pass, false);
  });

  it("07e permutation test distinguishes 10/10 vs 0/10 at p < 0.001", () => {
    const res = permutationTest(Array(10).fill(1), Array(10).fill(0));
    assert.equal(res.diff, 1);
    assert.ok(res.p < 0.001);
  });
});
