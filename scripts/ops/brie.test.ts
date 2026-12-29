import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type Model, reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  collectBrieAuditTargets,
  computeDeterministicRuleFlags,
  parseBrieAuditJson,
  runBrie,
} from "./brie.ts";

describe("brie skeptical receipt & guide auditor", () => {
  it("flags underpowered guide changes, banned certainty wording, and over-budget runs deterministically", () => {
    const flags = computeDeterministicRuleFlags({
      outcome: "guide-changed",
      expect: "arm >= 80%",
      falsified_if: null,
      n: 5,
      spent_usd: 3.5,
      budget_usd: 2.0,
      result_summary: "New arm strictly better and refuted baseline.",
      report_excerpt: "",
    });
    assert.ok(flags.some((f) => f.startsWith("underpowered_guide_change")));
    assert.ok(flags.some((f) => f.startsWith("missing_ground_rule_8")));
    assert.ok(flags.some((f) => f.startsWith("over_budget")));
    assert.ok(flags.some((f) => f.startsWith("banned_certainty_wording")));

    const ceilingFlags = computeDeterministicRuleFlags({
      outcome: "no-change",
      expect: "arm A >= 80%",
      falsified_if: "arm A < 70%",
      n: 5,
      spent_usd: 0.7,
      budget_usd: 1.5,
      result_summary:
        "80 runs: no-agents-md 20/20 (100.0%; 20/20 spain); model-written 20/20 (100.0%; 20/20 spain); human-concise 20/20 (100.0%; 20/20 spain).",
      report_excerpt: "",
    });
    assert.ok(ceilingFlags.some((f) => f.startsWith("ceiling_effect")));

    const mixedFlags = computeDeterministicRuleFlags({
      outcome: "no-change",
      expect: "arm A >= 80%",
      falsified_if: "arm A < 70%",
      n: 5,
      spent_usd: 0.05,
      budget_usd: 1.0,
      result_summary: "60 runs: agent-loop 20/20 (100.0%; 20/20 france); fixed-linear 10/20 (50.0%; 10/20 france).",
      report_excerpt: "",
    });
    assert.equal(mixedFlags.length, 0);
  });

  it("parses strict JSON verdicts and rejects malformed responses", () => {
    const ok = parseBrieAuditJson(
      '{"verdict":"caveat","findings":["Ceiling effect: all arms scored 100% on 3 of 4 scenarios."],"revisit_suggestion":"Revisit on harder multi-turn trap scenarios."}',
    );
    assert.ok(ok);
    assert.equal(ok.verdict, "caveat");
    assert.equal(ok.findings.length, 1);
    assert.match(ok.revisit_suggestion ?? "", /harder multi-turn/);

    assert.equal(parseBrieAuditJson('{"verdict":"bogus","findings":["x"]}'), null);
    assert.equal(parseBrieAuditJson('{"verdict":"clean","findings":[]}'), null);
  });

  it("audits recent closed receipts with scripted model and yields when rioja locks france", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brie-run-"));
    try {
      const riojaHome = join(dir, "chorizo");
      mkdirSync(join(riojaHome, "lock"), { recursive: true });

      const queueLines = [
        JSON.stringify({
          ts: "2026-12-20T10:00:00Z",
          id: "q-088",
          event: "opened",
          source: { kind: "lab", ref: "sc-018" },
          claim: "quorum review catches more bugs",
          expect: "quorum >= 90%",
          falsified_if: "quorum <= single",
          control: "single",
          budget_usd: 2,
          lands_in: "docs/guides/composition.md",
        }),
        JSON.stringify({
          ts: "2026-12-21T10:00:00Z",
          id: "q-088",
          event: "ran",
          spent_usd: 0.4,
          runs: "scripts/sweeps/runs/q-088.md",
          model: "claude-haiku-5-5",
          n: 10,
          result: "quorum 95% vs single 80%",
        }),
        JSON.stringify({
          ts: "2026-12-21T12:00:00Z",
          id: "q-088",
          event: "closed",
          outcome: "guide-changed",
          changed: ["docs/guides/composition.md"],
        }),
        JSON.stringify({
          ts: "2026-12-22T10:00:00Z",
          id: "q-089",
          event: "opened",
          source: { kind: "lab", ref: "sc-020" },
          claim: "fresh review branch reduces missed bugs",
          expect: "fresh >= 80%",
          falsified_if: "fresh <= same-session",
          control: "same-session",
          budget_usd: 2,
          lands_in: "docs/guides/composition.md",
        }),
        JSON.stringify({
          ts: "2026-12-22T11:00:00Z",
          id: "q-089",
          event: "ran",
          spent_usd: 0.3,
          runs: "scripts/sweeps/runs/q-089.md",
          model: "claude-haiku-5-5",
          n: 5,
          result: "all arms 100%",
        }),
        JSON.stringify({
          ts: "2026-12-22T12:00:00Z",
          id: "q-089",
          event: "closed",
          outcome: "no-change",
          changed: [],
        }),
      ].join("\n");

      const targets = collectBrieAuditTargets({ repoDir: dir, queueText: queueLines, gitShow: () => null });
      assert.equal(targets.length, 2);
      assert.equal(targets[0]!.id, "q-088");
      assert.equal(targets[1]!.id, "q-089");

      let calls = 0;
      const fakeModel = scripted([
        reply({ text: '{"verdict":"clean","findings":["n=10 confirmation supports guide update."]}' }),
        reply({ text: '{"verdict":"caveat","findings":["Ceiling effect: all arms scored 100% at n=5."],"revisit_suggestion":"Add harder multi-bug PRs."}' }),
      ]);
      const wrappedModel: Model = async (req) => {
        calls++;
        const res = await fakeModel(req);
        if (calls === 1) {
          writeFileSync(
            join(riojaHome, "lock", "owner.json"),
            JSON.stringify({ job: "q-093.sweep", pid: 77, started_at: "2026-12-23T12:00:00Z", workers: ["france"] }),
            "utf8",
          );
        }
        return res;
      };

      const { report, outPath } = await runBrie({
        workDir: dir,
        repoDir: dir,
        queueText: queueLines,
        gitShow: () => null,
        model: wrappedModel,
        modelName: "qwen3:14b-lab16k",
        guardOpts: { checkLock: false, riojaHome, workerName: "france", nutUps: "" },
        now: new Date("2026-12-23T04:45:00Z"),
      });

      assert.equal(report.items_audited, 2);
      assert.equal(report.audited_llm, 1);
      assert.equal(report.audited_deterministic, 1);
      assert.equal(report.by_verdict.clean, 2);
      assert.equal(report.items[0]!.id, "q-088");
      assert.equal(report.items[0]!.audited_by, "llm");
      assert.equal(report.items[1]!.id, "q-089");
      assert.equal(report.items[1]!.audited_by, "deterministic");
      assert.match(report.yielded ?? "", /sweep_lock/);
      assert.match(outPath, /scratch\/brie\/2026-12-23\.json$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
