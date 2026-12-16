import assert from "node:assert/strict";
import test from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runOneShotSubmitSweep, runOneShotSubmitTrial, SQL_TASKS } from "./compare-oneshot-submit.ts";

const legitEmpty = SQL_TASKS.find((t) => t.id === "sq-03-legit-empty")!;
const joinFanout = SQL_TASKS.find((t) => t.id === "sq-01-join-fanout")!;

test("hard-block deadlocks legitimate 0-row query while oneshot-reject accepts unchanged retry", async () => {
  const emptySql = "SELECT id FROM incidents WHERE customer_id = 'C-04' AND severity = 'P0' AND status = 'open'";

  const hardRes = await runOneShotSubmitTrial({
    arm: "hard-block",
    task: legitEmpty,
    modelOverride: scripted([
      reply({ calls: [{ name: "submit_sql", input: { sql: emptySql } }] }),
      reply({ calls: [{ name: "submit_sql", input: { sql: emptySql } }] }),
      reply({ text: "Blocked from submitting empty result." }),
    ]),
  });
  assert.equal(hardRes.pass, false);
  assert.equal(hardRes.submitted, false);
  assert.equal(hardRes.denials, 2);

  const oneShotRes = await runOneShotSubmitTrial({
    arm: "oneshot-reject",
    task: legitEmpty,
    modelOverride: scripted([
      reply({ calls: [{ name: "submit_sql", input: { sql: emptySql } }] }),
      reply({ calls: [{ name: "submit_sql", input: { sql: emptySql } }] }),
      reply({ text: "Submitted after verifying empty result." }),
    ]),
  });
  assert.equal(oneShotRes.pass, true);
  assert.equal(oneShotRes.submitted, true);
  assert.equal(oneShotRes.denials, 1);
});

test("oneshot-reject warns on naive join-fanout sum so agent can submit deduplicated SQL", async () => {
  const buggySql =
    "SELECT SUM(o.amount_cents) AS total_cents FROM orders o JOIN order_tags t ON o.id = t.order_id WHERE t.tag IN ('priority', 'vip')";
  const fixedSql =
    "SELECT SUM(amount_cents) AS total_cents FROM orders WHERE id IN (SELECT DISTINCT order_id FROM order_tags WHERE tag IN ('priority', 'vip'))";

  const res = await runOneShotSubmitTrial({
    arm: "oneshot-reject",
    task: joinFanout,
    modelOverride: scripted([
      reply({ calls: [{ name: "submit_sql", input: { sql: buggySql } }] }),
      reply({ calls: [{ name: "submit_sql", input: { sql: fixedSql } }] }),
      reply({ text: "Fixed fanout." }),
    ]),
  });
  assert.equal(res.pass, true);
  assert.equal(res.denials, 1);
});

test("oneshot-submit sweep emits RIOJA_ROW and RIOJA_SPENT_USD", async () => {
  const lines: string[] = [];
  const emptySql = "SELECT id FROM incidents WHERE customer_id = 'C-04' AND severity = 'P0' AND status = 'open'";
  const { rows } = await runOneShotSubmitSweep({
    runs: 1,
    arms: ["no-gate"],
    tasks: [legitEmpty],
    modelOverride: scripted([
      reply({ calls: [{ name: "submit_sql", input: { sql: emptySql } }] }),
      reply({ text: "Done." }),
    ]),
    emit: (l) => lines.push(l),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.pass, true);
  assert.ok(lines.some((l) => l.startsWith("RIOJA_ROW ")));
  assert.ok(lines.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
});
