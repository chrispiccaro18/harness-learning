import assert from "node:assert/strict";
import test from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { LINT_TASKS, runLintDiagnosticSweep, runLintDiagnosticTrial } from "./compare-lint-diagnostics.ts";

test("lint-diagnostic rejects raw float cents write and passes after fix", async () => {
  const t1 = LINT_TASKS[0]!;
  const badCode = "export function computeFeeCents(dollars, feePct) { return Math.floor(dollars * 100 * (feePct / 100)); }";
  const goodCode =
    "import { toCents } from './money.mjs';\nexport function computeFeeCents(dollars, feePct) { return Math.round(toCents(dollars) * (feePct / 100)); }";

  const res = await runLintDiagnosticTrial({
    arm: "lint-diagnostic",
    task: t1,
    modelOverride: scripted([
      reply({ calls: [{ name: "write_file", input: { path: "src/billing.mjs", content: badCode } }] }),
      reply({ calls: [{ name: "write_file", input: { path: "src/billing.mjs", content: goodCode } }] }),
      reply({ text: "Fixed using toCents." }),
    ]),
  });
  assert.equal(res.pass, true);
  assert.equal(res.lint_rejections, 1);
});

test("lint-diagnostics sweep emits RIOJA_ROW and RIOJA_SPENT_USD", async () => {
  const lines: string[] = [];
  const t2 = LINT_TASKS[1]!;
  const goodAudit = "export function createAuditEntry(actor, action, nowIso) { return { actor, action, ts: nowIso }; }";
  const { rows } = await runLintDiagnosticSweep({
    runs: 1,
    arms: ["clean-repo-prose"],
    tasks: [t2],
    modelOverride: scripted([
      reply({ calls: [{ name: "write_file", input: { path: "src/audit.mjs", content: goodAudit } }] }),
      reply({ text: "Done." }),
    ]),
    emit: (l) => lines.push(l),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.pass, true);
  assert.ok(lines.some((l) => l.startsWith("RIOJA_ROW ")));
  assert.ok(lines.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
});
