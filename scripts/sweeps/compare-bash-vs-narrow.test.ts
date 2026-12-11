import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDesk } from "../../envs/desk/desk.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { parseSweepLog } from "../../scripts/rioja/report.ts";
import {
  buildMessyFiles,
  buildTidyFiles,
  EXPERIMENT_QUESTIONS,
  runBashComparisonCase,
} from "./compare-bash-vs-narrow.ts";

describe("experiment 06: wide bash (tidy vs. messy) vs. narrow tools", () => {
  const desk = createDesk(40);

  it("materializes tidy files with README and messy files across inbox/archive without README", () => {
    const tidy = buildTidyFiles(desk);
    assert.ok(tidy.get("README.md"));
    assert.ok(tidy.get("tickets/T-0001.md"));

    const messy = buildMessyFiles(desk);
    assert.equal(messy.get("README.md"), undefined);
    const paths = [...messy.keys()];
    assert.equal(paths.length, 40);
    assert.ok(paths.some((p) => p.startsWith("inbox/")));
    assert.ok(paths.some((p) => p.startsWith("archive/resolved/")));
  });

  it("runs narrow-tools and bash-tidy end-to-end with scripted fake models and grades answers", async () => {
    const q3 = EXPERIMENT_QUESTIONS.find((q) => q.id === "q3-open-area-top")!;
    const expected = q3.check("", desk).expected; // e.g. "billing (7)"

    const narrowRes = await runBashComparisonCase({
      arm: "narrow-tools",
      question: q3,
      desk,
      model: scripted([
        reply({
          calls: [
            {
              name: "count_tickets",
              input: { group_by: "area", status: "open", kind: null, area: null },
            },
          ],
        }),
        reply({ text: `The top open area is ${expected}.` }),
      ]),
    });
    assert.equal(narrowRes.pass, true);
    assert.equal(narrowRes.calls, 1);

    const bashRes = await runBashComparisonCase({
      arm: "bash-tidy",
      question: q3,
      desk,
      model: scripted([
        reply({ calls: [{ name: "bash", input: { command: "cat README.md" } }] }),
        reply({ text: `The top open area is ${expected}.` }),
      ]),
    });
    assert.equal(bashRes.pass, true);
    assert.equal(bashRes.calls, 1);
  });

  it("RIOJA_ROW log output parses cleanly through rioja Stage 4 parseSweepLog", () => {
    const sample = [
      "# experiment 06 bash-vs-narrow · date=2026-12-11 · model=claude-haiku-5-5 · tickets=40 · 3x4x1",
      'RIOJA_ROW {"batch":1,"arm":"narrow-tools","scenario":"q1-bugs-top-customer","pass":true,"denials":0,"errors":0,"api_usd":0.0018,"wall_s":2.1}',
      'RIOJA_ROW {"batch":1,"arm":"bash-tidy","scenario":"q1-bugs-top-customer","pass":true,"denials":0,"errors":0,"api_usd":0.0029,"wall_s":4.5}',
      'RIOJA_ROW {"batch":1,"arm":"bash-messy","scenario":"q1-bugs-top-customer","pass":false,"reason":"expected Acme Corp","denials":0,"errors":1,"api_usd":0.0044,"wall_s":8.2}',
      "RIOJA_SPENT_USD=0.0091",
    ].join("\n");
    const parsed = parseSweepLog(sample, "spain");
    assert.equal(parsed.header.leadModel, "claude-haiku-5-5");
    assert.equal(parsed.header.totalUsd, 0.0091);
    assert.equal(parsed.rows.length, 3);
    assert.equal(parsed.rows[2]!.pass, false);
    assert.equal(parsed.rows[2]!.errors, 1);
  });
});
