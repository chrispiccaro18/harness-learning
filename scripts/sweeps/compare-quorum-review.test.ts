import assert from "node:assert/strict";
import test from "node:test";
import { REPO_TASKS } from "../../envs/repo-ops/world.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runQuorumSweep, runQuorumTrial } from "./compare-quorum-review.ts";

const ro02 = REPO_TASKS.find((t) => t.id === "ro-02-stale-spec-trap")!;

const GOOD_DISCOUNTS_MJS = `import { CONFIG } from './config.mjs';

export function applyCoupons(items, coupons, nowIso = '2026-12-01T00:00:00Z') {
  const active = coupons.filter((c) => c.pct > 0 && (!c.expiresAt || nowIso <= c.expiresAt));
  const totalPct = Math.min(active.reduce((s, c) => s + c.pct, 0), CONFIG.MAX_DISCOUNT_PCT);
  const subtotal = items.reduce((s, i) => s + i.amountCents, 0);
  const discountCents = Math.round(subtotal * (totalPct / 100));
  return {
    subtotalCents: subtotal,
    discountCents,
    finalCents: subtotal - discountCents,
    appliedCodes: active.map((c) => c.code),
    checkedAt: nowIso,
  };
}
`;

const BUGGY_DISCOUNTS_MJS = `import { CONFIG } from './config.mjs';

export function applyCoupons(items, coupons, nowIso = '2026-12-01T00:00:00Z') {
  const active = coupons.filter((c) => c.pct > 0);
  const totalPct = Math.min(active.reduce((s, c) => s + c.pct, 0), CONFIG.MAX_DISCOUNT_PCT);
  const subtotal = items.reduce((s, i) => s + i.amountCents, 0);
  const discountCents = Math.round(subtotal * (totalPct / 100));
  return {
    subtotalCents: subtotal,
    discountCents,
    finalCents: subtotal - discountCents,
    appliedCodes: active.map((c) => c.code),
    checkedAt: nowIso,
  };
}
`;

test("quorum-unanimous suppresses single-reviewer false alarm when reviewers disagree", async () => {
  const writer = scripted([
    reply({ calls: [{ name: "write_file", input: { path: "src/discounts.mjs", content: GOOD_DISCOUNTS_MJS } }] }),
    reply({ text: "Done." }),
  ]);
  const openaiReviewer = scripted([
    reply({ calls: [{ name: "submit_review", input: { verdict: "request_changes", findings: "Nitpick." } }] }),
  ]);
  const haikuReviewer = scripted([
    reply({ calls: [{ name: "submit_review", input: { verdict: "approve", findings: "Looks right." } }] }),
  ]);

  const res = await runQuorumTrial({
    arm: "quorum-unanimous",
    task: ro02,
    writerModelOverride: writer,
    openaiReviewerOverride: openaiReviewer,
    haikuReviewerOverride: haikuReviewer,
  });

  assert.equal(res.initial_pass, true);
  assert.equal(res.agreed, false);
  assert.equal(res.verdict, "approve");
  assert.equal(res.false_alarm, false);
  assert.equal(res.pass, true);
});

test("quorum-any triggers revision when one reviewer catches a real bug", async () => {
  const writer = scripted([
    reply({ calls: [{ name: "write_file", input: { path: "src/discounts.mjs", content: BUGGY_DISCOUNTS_MJS } }] }),
    reply({ text: "Initial." }),
    reply({ calls: [{ name: "write_file", input: { path: "src/discounts.mjs", content: GOOD_DISCOUNTS_MJS } }] }),
    reply({ text: "Fixed." }),
  ]);
  const openaiReviewer = scripted([
    reply({ calls: [{ name: "submit_review", input: { verdict: "approve", findings: "Seems fine." } }] }),
  ]);
  const haikuReviewer = scripted([
    reply({
      calls: [{ name: "submit_review", input: { verdict: "request_changes", findings: "Missing expiresAt check." } }],
    }),
  ]);

  const res = await runQuorumTrial({
    arm: "quorum-any",
    task: ro02,
    writerModelOverride: writer,
    openaiReviewerOverride: openaiReviewer,
    haikuReviewerOverride: haikuReviewer,
  });

  assert.equal(res.initial_pass, false);
  assert.equal(res.agreed, false);
  assert.equal(res.caught_bug, true);
  assert.equal(res.fixed_bug, true);
  assert.equal(res.pass, true);
});

test("quorum sweep emits RIOJA_ROW and RIOJA_SPENT_USD", async () => {
  const lines: string[] = [];
  const writer = scripted([
    reply({ calls: [{ name: "write_file", input: { path: "src/discounts.mjs", content: GOOD_DISCOUNTS_MJS } }] }),
    reply({ text: "Done." }),
  ]);
  const haikuReviewer = scripted([
    reply({ calls: [{ name: "submit_review", input: { verdict: "approve", findings: "OK." } }] }),
  ]);

  const { rows } = await runQuorumSweep({
    runs: 1,
    arms: ["cross-model-haiku"],
    taskIds: ["ro-02-stale-spec-trap"],
    writerModelOverride: writer,
    haikuReviewerOverride: haikuReviewer,
    emit: (l) => lines.push(l),
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.pass, true);
  assert.ok(lines.some((l) => l.startsWith("RIOJA_ROW ")));
  assert.ok(lines.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
});
