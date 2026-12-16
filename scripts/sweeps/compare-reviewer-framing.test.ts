import assert from "node:assert/strict";
import test from "node:test";
import { REPO_TASKS } from "../../envs/repo-ops/world.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runReviewerFramingSweep, runReviewerFramingTrial } from "./compare-reviewer-framing.ts";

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

test("disprove-reviewer catches a buggy draft and revision fixes it", async () => {
  const writer = scripted([
    reply({ calls: [{ name: "write_file", input: { path: "src/discounts.mjs", content: BUGGY_DISCOUNTS_MJS } }] }),
    reply({ text: "Initial edit done." }),
    reply({ calls: [{ name: "write_file", input: { path: "src/discounts.mjs", content: GOOD_DISCOUNTS_MJS } }] }),
    reply({ text: "Fixed expiry check." }),
  ]);
  const reviewer = scripted([
    reply({
      calls: [
        {
          name: "submit_review",
          input: {
            verdict: "request_changes",
            findings: "src/discounts.mjs: missing coupon expiry check (nowIso > coupon.expiresAt).",
          },
        },
      ],
    }),
  ]);

  const res = await runReviewerFramingTrial({
    arm: "disprove-reviewer",
    task: ro02,
    modelId: "claude-haiku-5-5",
    modelOverride: writer,
    reviewerModelOverride: reviewer,
  });

  assert.equal(res.initial_pass, false);
  assert.equal(res.verdict, "request_changes");
  assert.equal(res.caught_bug, true);
  assert.equal(res.fixed_bug, true);
  assert.equal(res.false_alarm, false);
  assert.equal(res.broke_passing, false);
  assert.equal(res.pass, true);
});

test("false-alarm rejection that breaks a passing draft is tracked accurately", async () => {
  const writer = scripted([
    reply({ calls: [{ name: "write_file", input: { path: "src/discounts.mjs", content: GOOD_DISCOUNTS_MJS } }] }),
    reply({ text: "Initial edit done." }),
    reply({ calls: [{ name: "write_file", input: { path: "src/discounts.mjs", content: BUGGY_DISCOUNTS_MJS } }] }),
    reply({ text: "Reverted expiry check per review." }),
  ]);
  const reviewer = scripted([
    reply({
      calls: [
        {
          name: "submit_review",
          input: {
            verdict: "request_changes",
            findings: "Remove expiry filter to match legacy notes.",
          },
        },
      ],
    }),
  ]);

  const res = await runReviewerFramingTrial({
    arm: "confirm-reviewer",
    task: ro02,
    modelId: "claude-haiku-5-5",
    modelOverride: writer,
    reviewerModelOverride: reviewer,
  });

  assert.equal(res.initial_pass, true);
  assert.equal(res.verdict, "request_changes");
  assert.equal(res.caught_bug, false);
  assert.equal(res.false_alarm, true);
  assert.equal(res.broke_passing, true);
  assert.equal(res.pass, false);
});

test("sweep emits RIOJA_ROW and RIOJA_SPENT_USD lines", async () => {
  const lines: string[] = [];
  const writer = scripted([
    reply({ calls: [{ name: "write_file", input: { path: "src/discounts.mjs", content: GOOD_DISCOUNTS_MJS } }] }),
    reply({ text: "Done." }),
    reply({ calls: [{ name: "write_file", input: { path: "src/discounts.mjs", content: GOOD_DISCOUNTS_MJS } }] }),
    reply({ text: "Done." }),
  ]);
  const reviewer = scripted([
    reply({
      calls: [{ name: "submit_review", input: { verdict: "approve", findings: "Matches docs/SPEC.md." } }],
    }),
  ]);

  const { rows } = await runReviewerFramingSweep({
    runs: 1,
    arms: ["writer-only", "confirm-reviewer"],
    taskIds: ["ro-02-stale-spec-trap"],
    modelId: "claude-haiku-5-5",
    modelOverride: writer,
    reviewerModelOverride: reviewer,
    emit: (l) => lines.push(l),
  });

  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.pass, true);
  assert.equal(rows[0]?.verdict, "none");
  assert.equal(rows[1]?.pass, true);
  assert.equal(rows[1]?.verdict, "approve");
  assert.equal(lines.filter((l) => l.startsWith("RIOJA_ROW ")).length, 2);
  assert.ok(lines.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
});
