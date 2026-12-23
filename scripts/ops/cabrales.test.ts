import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  buildCabralesPromptPayload,
  collectCabralesSnapshot,
  computeAttentionLevel,
  generateCabralesBrief,
  normalizeCabralesBullets,
  runCabrales,
} from "./cabrales.ts";

describe("cabrales weekly lab catch-up digest agent", () => {
  it("collects queue transitions, Observatory warnings, and needs_eyes deterministically", () => {
    const dir = mkdtempSync(join(tmpdir(), "cabrales-"));
    try {
      mkdirSync(join(dir, "scratch", "drift"), { recursive: true });
      mkdirSync(join(dir, "scratch", "counters"), { recursive: true });
      writeFileSync(
        join(dir, "scratch", "drift", "2026-12-23.json"),
        JSON.stringify({
          alerts: [{ severity: "warn", message: "france: qwen3:14b-lab16k digest changed" }],
          decision_gaps: [{ id: "gap-1" }],
        }),
        "utf8",
      );
      writeFileSync(
        join(dir, "scratch", "counters", "2026-12-23.json"),
        JSON.stringify({
          jobs_scanned: ["q-087", "q-088"],
          totals: { est_cost_usd: 0.42 },
          episodes_by_harness: { "customer-ops": { dead_rules: ["rule-x"] } },
          lockfiles_by_harness: { spygame: { status: "drifted", drifted_kit_files: ["kit/loop.ts"] } },
        }),
        "utf8",
      );

      const queueLines = [
        JSON.stringify({
          ts: "2026-12-20T10:00:00Z",
          id: "q-089",
          event: "opened",
          source: { kind: "lab", ref: "sc-020" },
          claim: "fresh review branch reduces missed bugs",
          expect: "fresh-branch >= 80%",
          falsified_if: "fresh-branch <= same-session",
          control: "same-session",
          budget_usd: 2,
          lands_in: "docs/guides/composition.md",
        }),
        JSON.stringify({
          ts: "2026-12-21T12:00:00Z",
          id: "q-089",
          event: "ran",
          spent_usd: 0.35,
          runs: "scripts/sweeps/runs/q-089.md",
          model: "claude-haiku-5-5",
          n: 5,
          result: "fresh-branch-gated 4/4",
        }),
        JSON.stringify({
          ts: "2026-12-22T09:00:00Z",
          id: "q-089",
          event: "closed",
          outcome: "guide-changed",
          changed: ["docs/guides/composition.md"],
        }),
        JSON.stringify({
          ts: "2026-12-22T15:00:00Z",
          id: "q-090",
          event: "opened",
          source: { kind: "lab", ref: "sc-031" },
          claim: "gated cache warming preserves cache hits",
          expect: "gated >= 80%",
          falsified_if: "gated <= no-warming",
          control: "no-warming",
          budget_usd: 2,
          lands_in: "docs/guides/caching.md",
        }),
      ].join("\n");

      const snap = collectCabralesSnapshot({
        workDir: dir,
        windowDays: 7,
        now: new Date("2026-12-23T07:15:00Z"),
        queueText: queueLines,
      });

      assert.equal(snap.queue.open_count, 1);
      assert.equal(snap.queue.closed_count, 1);
      assert.equal(snap.queue.guide_changed_count, 1);
      assert.equal(snap.queue.no_change_count, 0);
      assert.equal(snap.queue.inconclusive_count, 0);
      assert.equal(snap.queue.closed_in_window.length, 1);

      const payload = buildCabralesPromptPayload(snap);
      const counts = payload.counts as Record<string, number>;
      assert.equal(counts.closed_count, 1);
      assert.equal(counts.guide_changed_count, 1);

      const normalized = normalizeCabralesBullets(
        "Here is your weekly catch-up, human. * **ACTION:** 29 closed. - Guide changes noted for `q-079`. * **Needs your eyes:** review `q-079`.",
      );
      assert.equal(
        normalized,
        "- **ACTION:** 29 closed.\n- Guide changes noted for `q-079`.\n- **Needs your eyes:** review `q-079`.",
      );
      assert.equal(snap.queue.closed_in_window[0]!.id, "q-089");
      assert.equal(snap.queue.closed_in_window[0]!.outcome, "guide-changed");
      assert.equal(snap.queue.spent_usd_in_window, 0.35);
      assert.equal(snap.observatory.drift_warn_count, 1);
      assert.deepEqual(snap.observatory.dead_rules, ["customer-ops:rule-x"]);
      assert.equal(snap.observatory.drifted_lockfiles.length, 1);
      assert.equal(computeAttentionLevel(snap), "action");
      assert.ok(snap.needs_eyes.some((n) => n.includes("q-089")));
      assert.ok(snap.needs_eyes.some((n) => n.includes("drift warning")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("generates an LLM brief with a scripted model and falls back cleanly on error or UPS yield", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cabrales-llm-"));
    try {
      const snap = collectCabralesSnapshot({
        workDir: dir,
        now: new Date("2026-12-23T07:15:00Z"),
        queueText: "",
      });
      assert.equal(computeAttentionLevel(snap), "quiet");

      const fakeModel = scripted([
        reply({ text: "- **QUIET:** No queue movement in the last 7d.\n- Needs your eyes: none." }),
      ]);
      const okBrief = await generateCabralesBrief({
        snapshot: snap,
        model: fakeModel,
        modelName: "gemma4:e2b-lab16k",
        now: new Date("2026-12-23T07:15:00Z"),
      });
      assert.equal(okBrief.attention, "quiet");
      assert.equal(okBrief.model, "gemma4:e2b-lab16k");
      assert.match(okBrief.summary_markdown, /QUIET/);

      const failingModel = async () => {
        throw new Error("ollama offline");
      };
      const fbBrief = await generateCabralesBrief({
        snapshot: snap,
        model: failingModel,
        modelName: "gemma4:e2b-lab16k",
      });
      assert.equal(fbBrief.model, null);
      assert.match(fbBrief.llm_error ?? "", /ollama offline/);
      assert.match(fbBrief.summary_markdown, /Weekly Catch-Up \(QUIET/);

      // UPS on-battery via runCabrales yields cleanly without calling Ollama
      const { brief, outPath } = await runCabrales({
        workDir: dir,
        repoDir: dir,
        nutUps: "",
        guardOpts: {
          readPower: async () => ({
            status: "ok",
            ups_name: "ups",
            ups_status: "OB DISCHRG",
            on_battery: true,
            low_battery: false,
            load_pct: 20,
            realpower_nominal_w: 900,
            watts: 180,
            battery_charge_pct: 65,
            battery_runtime_s: 1200,
            input_voltage_v: 0,
            checked_at: "2026-12-23T07:15:00Z",
          }),
        },
        now: new Date("2026-12-23T07:15:00Z"),
      });
      assert.equal(brief.model, null);
      assert.match(brief.guard_yielded ?? "", /ups_on_battery/);
      assert.match(outPath, /scratch\/cabrales\/2026-12-23\.json$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
