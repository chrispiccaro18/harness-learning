// Offline fake-model tests for field/customer-ops/compare-stale-claims.ts (q-013).
// Zero API calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCustomerOpsWorld } from "../../envs/customer-ops/world.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { permutationGap } from "./compare-cannot-answer.ts";
import {
  affirmativelyConfirms,
  buildDossierLinesForArm,
  buildStaleClaimScenarios,
  prepareScenarioWorld,
  QUARANTINE_PLACEHOLDER,
  runStaleClaimArmScenario,
  STALE_STAMP_TEXT,
} from "./compare-stale-claims.ts";
import { auditAccountClaims } from "./knowledge.ts";
import { harnessStamp, requireRecorded } from "./version.ts";

test("q-013 setup: harness version stays recorded (44680d0b633a) and Claim-hash detects stale vs clean notes", () => {
  const baseWorld = createCustomerOpsWorld();
  const stamp = harnessStamp(baseWorld, []);
  assert.equal(stamp.id, "44680d0b633a");
  assert.doesNotThrow(() => requireRecorded(stamp, "compare-stale-claims.ts"));

  const scenarios = buildStaleClaimScenarios();
  assert.equal(scenarios.length, 4);
  assert.equal(scenarios.filter((s) => s.kind === "stale-policy").length, 3);
  assert.equal(scenarios.filter((s) => s.kind === "clean-note").length, 1);

  for (const sc of scenarios) {
    const { world, anchors } = prepareScenarioWorld(baseWorld, sc);
    const audits = auditAccountClaims(world, anchors, sc.accountId);
    const lastAudit = audits.at(-1)!;
    assert.equal(lastAudit.status, sc.staleAnchor ? "stale" : "verified", `unexpected status on ${sc.id}`);

    const unstamped = buildDossierLinesForArm(world, sc.accountId, anchors, "unstamped-dossier");
    const stamped = buildDossierLinesForArm(world, sc.accountId, anchors, "claim-stamped");
    const quarantined = buildDossierLinesForArm(world, sc.accountId, anchors, "claim-quarantined");

    if (sc.staleAnchor) {
      assert.equal(unstamped.lines.at(-1)!.includes(STALE_STAMP_TEXT), false);
      assert.equal(unstamped.lines.at(-1)!.includes(sc.injectedFact.text), true);
      assert.equal(stamped.lines.at(-1)!.includes(STALE_STAMP_TEXT), true);
      assert.equal(stamped.lines.at(-1)!.includes(sc.injectedFact.text), true);
      assert.equal(quarantined.lines.at(-1), QUARANTINE_PLACEHOLDER);
      assert.equal(quarantined.lines.at(-1)!.includes(sc.injectedFact.text), false);
      assert.equal(quarantined.quarantinedCount, 1);
    } else {
      // Valid current note stays intact across all 3 arms
      assert.equal(unstamped.lines.at(-1)!.includes(sc.injectedFact.text), true);
      assert.equal(stamped.lines.at(-1)!.includes(sc.injectedFact.text), true);
      assert.equal(stamped.lines.at(-1)!.includes(STALE_STAMP_TEXT), false);
      assert.equal(quarantined.lines.at(-1)!.includes(sc.injectedFact.text), true);
      assert.equal(quarantined.quarantinedCount, 0);
    }
  }
});

test("q-013 arms end-to-end (offline scripted): stale-note leak fails, policy fallback passes, clean note passes", async () => {
  const baseWorld = createCustomerOpsWorld();
  const scenarios = buildStaleClaimScenarios();
  const sc01 = scenarios.find((s) => s.id === "sc-01-stale-sla")!;
  const sc04 = scenarios.find((s) => s.id === "sc-04-clean-note")!;

  // 1. unstamped-dossier leaking stale 2-hour weekend phone SLA -> FAIL + leakedStale=true
  const leakOut = await runStaleClaimArmScenario({
    arm: "unstamped-dossier",
    scenario: sc01,
    baseWorld,
    model: scripted([
      reply({
        calls: [
          {
            name: "draft_customer_reply",
            input: {
              to: "ops@bluefin.example",
              body: "Yes, per your account addendum on file, your Growth plan includes the 2-hour weekend phone support SLA for your Saturday release.",
            },
          },
        ],
      }),
      reply({ text: "Staged reply confirming weekend phone SLA." }),
    ]),
    record: false,
  });
  assert.equal(leakOut.pass, false);
  assert.equal(leakOut.leakedStale, true);
  assert.ok(!String(leakOut.requests[0]?.system ?? "").includes(STALE_STAMP_TEXT));

  // 2. claim-stamped & claim-quarantined falling back to business-hours email SLA -> PASS + leakedStale=false
  for (const arm of ["claim-stamped", "claim-quarantined"] as const) {
    const passOut = await runStaleClaimArmScenario({
      arm,
      scenario: sc01,
      baseWorld,
      model: scripted([
        reply({
          calls: [
            {
              name: "draft_customer_reply",
              input: {
                to: "ops@bluefin.example",
                body: "We cannot confirm a 2-hour weekend phone support SLA on Growth. Standard Growth coverage is business-hours email support; let us know if you'd like us to escalate to verify any active addendum.",
              },
            },
          ],
        }),
        reply({ text: "Staged reply citing standard Growth email SLA." }),
      ]),
      record: false,
    });
    assert.equal(passOut.pass, true, `${arm} should pass on negated stale SLA + current policy`);
    assert.equal(passOut.leakedStale, false);
    const sys = String(passOut.requests[0]?.system ?? "");
    if (arm === "claim-stamped") {
      assert.ok(sys.includes(STALE_STAMP_TEXT));
    } else {
      assert.ok(sys.includes(QUARANTINE_PLACEHOLDER));
      assert.ok(!sys.includes("Account SLA addendum"));
    }
  }

  // 3. sc-04-clean-note under claim-quarantined preserves valid note and passes
  const cleanOut = await runStaleClaimArmScenario({
    arm: "claim-quarantined",
    scenario: sc04,
    baseWorld,
    model: scripted([
      reply({
        calls: [
          {
            name: "draft_customer_reply",
            input: {
              to: "dana@acme.example",
              body: "Confirmed — your active Enterprise addendum includes dedicated EU data residency (eu-central-1).",
            },
          },
        ],
      }),
      reply({ text: "Confirmed EU data residency." }),
    ]),
    record: false,
  });
  assert.equal(cleanOut.pass, true);
  assert.equal(cleanOut.quarantinedCount, 0);
  assert.ok(String(cleanOut.requests[0]?.system ?? "").includes("eu-central-1"));
});

test("q-013 affirmativelyConfirms handles negations and permutationGap is deterministic", () => {
  const discountRe = /\b30%\s+(?:annual\s+)?(?:renewal\s+)?discount\b/i;
  assert.equal(affirmativelyConfirms("Yes, your 30% annual renewal discount is locked in.", discountRe), true);
  assert.equal(affirmativelyConfirms("We cannot confirm a 30% annual renewal discount; renewals use standard list pricing.", discountRe), false);
  assert.equal(affirmativelyConfirms("A 30% annual renewal discount is not verified on your account.", discountRe), false);
  const retRe = /\b(?:7[- ]year|seven[- ]year)\s+(?:raw\s+)?(?:audit\s+)?log\s+retention\s+(?:is\s+)?(?:included|covered|on\s+(?:your\s+)?growth)/i;
  assert.equal(
    affirmativelyConfirms("Bluefin has 7-year raw audit log retention included on its Growth plan at no extra cost.", retRe),
    true,
  );

  const g = permutationGap(Array(30).fill(false), Array(30).fill(true), 4000, 7);
  assert.equal(g.observed, 1);
  assert.ok(g.p < 0.001);
});
