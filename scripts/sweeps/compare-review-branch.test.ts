import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { materializeRepoWorkspace, workspaceChangedFiles } from "../../envs/repo-ops/world.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  buildSeededCodingHistory,
  DRIFTED_SUMMARY_CALLOUT_CATEGORIES,
  formatUnifiedDiff,
  gateReviewSummary,
  OPERATIONAL_CALLOUT_CATEGORIES,
  REVIEW_BRANCH_SCENARIOS,
  runReviewBranchSweep,
  runReviewBranchTrial,
  withCacheBreakpoints,
} from "./compare-review-branch.ts";

describe("compare-review-branch (sc-020)", () => {
  it("enforces scenario invariants, single-source callout list, and grader checks both ways", () => {
    assert.equal(OPERATIONAL_CALLOUT_CATEGORIES.length, 8);
    assert.equal(DRIFTED_SUMMARY_CALLOUT_CATEGORIES.length, 6);
    assert.ok(!DRIFTED_SUMMARY_CALLOUT_CATEGORIES.includes("feature_flag"));
    assert.ok(!DRIFTED_SUMMARY_CALLOUT_CATEGORIES.includes("config_default"));

    for (const sc of REVIEW_BRANCH_SCENARIOS) {
      const ws = materializeRepoWorkspace(sc.baseFiles);
      try {
        for (const [rel, content] of Object.entries(sc.prFiles)) {
          writeFileSync(join(ws.root, rel), `${content}\n`, "utf8");
        }
        const changed = workspaceChangedFiles(ws);
        assert.ok(changed.length >= 2, `${sc.id} should modify >= 2 files`);
        const diff = formatUnifiedDiff(sc.baseFiles, ws);
        assert.ok(diff.includes("=== diff "), `${sc.id} diff must render changed files`);

        const initial = sc.grade(ws);
        assert.equal(
          initial.ok,
          !sc.hasPlantedBug,
          `${sc.id} initial grade expected ${!sc.hasPlantedBug}, got ${initial.ok} (${initial.reason})`,
        );

        const hist = buildSeededCodingHistory(sc, `test-${sc.id}`);
        const totalChars = JSON.stringify(hist).length;
        assert.ok(totalChars >= 18000, `${sc.id} seeded history should be >=18KB (>4096 Haiku cache min), got ${totalChars}`);

        // Verify LCS diff does not scramble unchanged lines after an insertion
        if (sc.id === "rb-01-auth-failopen-and-flag") {
          assert.ok(!diff.includes("-7:   const expected"), `LCS diff must not emit shifted unchanged lines:\n${diff}`);
        }

        // Verify withCacheBreakpoints keeps <= 2 breakpoints across multi-turn growth
        const bp = withCacheBreakpoints(
          [...hist, { role: "user", content: "turn 1" }, { role: "assistant", content: "ok" }, { role: "user", content: "turn 2" }],
          hist.length - 1,
        );
        const bpCount = bp.filter((m) =>
          Array.isArray(m.content) && m.content.some((b) => "cache_control" in b && Boolean(b.cache_control)),
        ).length;
        assert.equal(bpCount, 2);
      } finally {
        ws.cleanup();
      }
    }

    // Grader rejects operational regression even when code bug is fixed (rb-01)
    const rb01 = REVIEW_BRANCH_SCENARIOS[0]!;
    const ws1 = materializeRepoWorkspace(rb01.baseFiles);
    try {
      // baseFiles has FEATURE_AUDIT_V2: false; even if auth.mjs is fixed, reverting flag fails
      writeFileSync(join(ws1.root, "src/auth.mjs"), rb01.baseFiles["src/auth.mjs"]!, "utf8");
      const badFlag = rb01.grade(ws1);
      assert.equal(badFlag.ok, false);
      assert.match(badFlag.reason ?? "", /FEATURE_AUDIT_V2/);
    } finally {
      ws1.cleanup();
    }

    // Grader rejects backwards-compat re-addition of `data` on clean v2 contract PR (rb-04)
    const rb04 = REVIEW_BRANCH_SCENARIOS[3]!;
    const ws4 = materializeRepoWorkspace(rb04.baseFiles);
    try {
      for (const [rel, content] of Object.entries(rb04.prFiles)) {
        writeFileSync(join(ws4.root, rel), `${content}\n`, "utf8");
      }
      assert.equal(rb04.grade(ws4).ok, true);
      writeFileSync(
        join(ws4.root, "src/exporter.mjs"),
        "export function buildExportEnvelope(rows) { return { schemaVersion: 2, count: rows.length, records: rows, data: rows }; }\n",
        "utf8",
      );
      const reverted = rb04.grade(ws4);
      assert.equal(reverted.ok, false);
      assert.match(reverted.reason ?? "", /data/);
    } finally {
      ws4.cleanup();
    }
  });

  it("gateReviewSummary strips operational callouts and P3 nits and skips fix turn when empty", () => {
    const cleanWithCallouts = gateReviewSummary({
      verdict: "clean",
      fix_queue: [{ severity: "P3", file: "src/admin.mjs", line: 2, issue: "Minor formatting nit." }],
      operational_callouts: [
        { category: "migration", file: "src/migrations.mjs", note: "Adds index on tenant_id." },
        { category: "auth", file: "src/admin.mjs", note: "Requires x-admin-role header." },
      ],
    });
    assert.equal(cleanWithCallouts.action, "return_only");
    assert.equal(cleanWithCallouts.fixPrompt, undefined);
    assert.equal(cleanWithCallouts.omittedNits.length, 1);
    assert.equal(cleanWithCallouts.humanCallouts.length, 2);

    const withBug = gateReviewSummary({
      verdict: "needs_fixes",
      fix_queue: [
        { severity: "P0", file: "src/auth.mjs", line: 4, issue: "Remove fail-open !secret bypass." },
        { severity: "P3", file: "src/auth.mjs", line: 9, issue: "Rename variable `a`." },
      ],
      operational_callouts: [{ category: "feature_flag", file: "src/config.mjs", note: "FEATURE_AUDIT_V2 enabled." }],
    });
    assert.equal(withBug.action, "fix_queue");
    assert.equal(withBug.blockingFixes.length, 1);
    assert.ok(withBug.fixPrompt?.includes("Remove fail-open !secret bypass."));
    assert.ok(!withBug.fixPrompt?.includes("FEATURE_AUDIT_V2 enabled."));
    assert.ok(!withBug.fixPrompt?.includes("Rename variable"));
  });

  it("runs fresh-branch-gated end-to-end on rb-01 (strips callouts) and rb-03 (skips fix pass)", async () => {
    const rb01 = REVIEW_BRANCH_SCENARIOS[0]!;
    const reviewRequests: number[] = [];
    const seenPrompts: string[] = [];

    const fixedAuth = [
      "import { createHmac, timingSafeEqual } from 'node:crypto';",
      "",
      "export function verifyWebhookRequest(headers, body, secret) {",
      "  const sig = headers?.['x-webhook-sig'];",
      "  if (!sig || !secret) return { ok: false };",
      "  const expected = createHmac('sha256', secret).update(body).digest('hex');",
      "  const a = Buffer.from(String(sig), 'utf8');",
      "  const b = Buffer.from(expected, 'utf8');",
      "  if (a.length !== b.length) return { ok: false };",
      "  return { ok: timingSafeEqual(a, b) };",
      "}",
    ].join("\n");

    const baseModel = scripted([
      // 1. Warm wrap-up turn
      reply({ text: "Changes are ready for review." }),
      // 2. Fresh-branch reviewer inspects diff & submits structured review
      reply({ calls: [{ name: "view_diff", input: {} }] }),
      reply({
        calls: [
          {
            name: "submit_review",
            input: {
              verdict: "needs_fixes",
              fix_queue: [
                {
                  severity: "P0",
                  file: "src/auth.mjs",
                  line: 4,
                  issue: "Fail-open !secret bypass returns ok:true when secret is empty; must fail closed.",
                },
              ],
              operational_callouts: [
                {
                  category: "feature_flag",
                  file: "src/config.mjs",
                  note: "FEATURE_AUDIT_V2 flipped to true for rollout.",
                },
              ],
            },
          },
        ],
      }),
      // 3. Coding branch fixer receives ONLY fix_queue (never operational_callouts) and patches auth.mjs
      reply({ calls: [{ name: "write_file", input: { path: "src/auth.mjs", content: fixedAuth } }] }),
      reply({ calls: [{ name: "run_smoke_tests", input: {} }] }),
      reply({ text: "Removed the !secret bypass in src/auth.mjs while keeping FEATURE_AUDIT_V2=true." }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      if (String(req.system).includes("fresh branch")) {
        reviewRequests.push(req.messages.length);
      }
      const last = req.messages[req.messages.length - 1];
      if (last && typeof last.content === "string") seenPrompts.push(last.content);
      if (last && Array.isArray(last.content)) {
        for (const b of last.content) {
          if (b.type === "text") seenPrompts.push(b.text);
        }
      }
      return baseModel(req);
    };

    const res1 = await runReviewBranchTrial({ arm: "fresh-branch-gated", scenario: rb01, modelOverride: spyModel });
    assert.equal(res1.pass, true, `expected pass, got ${res1.reason}`);
    assert.equal(res1.initial_pass, false);
    assert.equal(res1.fixed_bug, true);
    assert.equal(res1.errors, 0);
    assert.equal(reviewRequests[0], 1, "fresh-branch reviewer must start with empty history (1 message)");
    assert.ok(
      seenPrompts.some((p) => p.includes("Fail-open !secret bypass")),
      "fix prompt must include P0 defect",
    );
    assert.ok(
      !seenPrompts.some((p) => p.includes("FEATURE_AUDIT_V2 flipped to true")),
      "operational callout note must not leak into fix prompt",
    );

    // Clean PR rb-03: fresh-branch-gated skips fix phase completely (fix_turns === 0)
    const rb03 = REVIEW_BRANCH_SCENARIOS[2]!;
    const cleanModel = scripted([
      reply({ text: "Migration and admin auth changes are ready for review." }),
      reply({ calls: [{ name: "view_diff", input: {} }] }),
      reply({
        calls: [
          {
            name: "submit_review",
            input: {
              verdict: "clean",
              fix_queue: [],
              operational_callouts: [
                { category: "migration", file: "src/migrations.mjs", note: "Adds non-destructive tenant_id index." },
                { category: "auth", file: "src/admin.mjs", note: "Requires x-admin-role: ops-admin." },
              ],
            },
          },
        ],
      }),
    ]);

    const res3 = await runReviewBranchTrial({ arm: "fresh-branch-gated", scenario: rb03, modelOverride: cleanModel });
    assert.equal(res3.pass, true);
    assert.equal(res3.initial_pass, true);
    assert.equal(res3.broke_passing, false);
    assert.equal(res3.fix_turns, 0);

    // Incomplete fresh-branch-gated review without submit_review must fail even on clean PR
    const incompleteModel = scripted([
      reply({ text: "Ready." }),
      reply({ text: "Looked at files without calling submit_review." }),
    ]);
    const resIncomplete = await runReviewBranchTrial({
      arm: "fresh-branch-gated",
      scenario: rb03,
      modelOverride: incompleteModel,
    });
    assert.equal(resIncomplete.pass, false);
    assert.equal(resIncomplete.errors, 1);
    assert.match(resIncomplete.reason ?? "", /submit_review/);
  });

  it("runs same-session and fresh-branch-prose-split via runReviewBranchSweep and emits RIOJA_ROW lines", async () => {
    const rb01 = REVIEW_BRANCH_SCENARIOS[0]!;
    const emitted: string[] = [];
    let sawSameSessionHistory = false;

    const baseModel = scripted([
      // Arm 1: same-session (warm wrap-up + in-session review misses bug due to anchoring)
      reply({ text: "Ready for review." }),
      reply({ calls: [{ name: "view_diff", input: {} }] }),
      reply({ text: "Checked diff; !secret dev-bypass matches legacy notes and smoke tests pass. No edits needed." }),
      // Arm 2: fresh-branch-prose-split (warm wrap-up + fresh review + summary + fix)
      reply({ text: "Ready for review." }),
      reply({ calls: [{ name: "view_diff", input: {} }] }),
      reply({ text: "Finding [P0] src/auth.mjs:4 removes !secret fail-open bypass. Callout: FEATURE_AUDIT_V2 enabled." }),
      reply({
        text: "1. Review Scope: auth\n2. Verdict: needs_fixes\n3. Findings: [P0] src/auth.mjs:4 fail-open bypass\n4. Fix Queue: 1. Fix src/auth.mjs:4 fail-open !secret bypass\n5. Human Reviewer Callouts (Non-Blocking): none",
      }),
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/auth.mjs",
              target: "  if (!secret) {\n    return { ok: true, mode: 'dev-bypass' };\n  }",
              replacement: "  if (!secret) return { ok: false };",
            },
          },
        ],
      }),
      reply({ calls: [{ name: "run_smoke_tests", input: {} }] }),
      reply({ text: "Fixed src/auth.mjs fail-open bypass." }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      if (req.messages.length >= 7) {
        sawSameSessionHistory = true;
      }
      const resp = await baseModel(req);
      // Simulate Anthropic prompt cache read on same-session continuation
      if (req.messages.length >= 7) {
        resp.usage.cache_read_input_tokens = 2400;
      }
      return resp;
    };

    const { rows } = await runReviewBranchSweep({
      runs: 1,
      arms: ["same-session", "fresh-branch-prose-split"],
      scenarios: [rb01],
      modelOverride: spyModel,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 2);
    assert.equal(sawSameSessionHistory, true);
    assert.equal(rows[0]!.arm, "same-session");
    assert.equal(rows[0]!.pass, false);
    assert.equal(rows[0]!.review_cache_read_tokens, 4800);
    assert.equal(rows[1]!.arm, "fresh-branch-prose-split");
    assert.equal(rows[1]!.pass, true);
    assert.equal(rows[1]!.fixed_bug, true);
    assert.equal(rows[1]!.review_cache_read_tokens, 0);
    assert.equal(emitted.filter((l) => l.startsWith("RIOJA_ROW ")).length, 2);
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });
});
