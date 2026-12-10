import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildRecommendations } from "./builder.ts";
import type { HarnessSituation } from "./cards.ts";
import { type HarnessLockfile, scaffoldHarness } from "./scaffold.ts";
import {
  analyzeEpisodesForAblation,
  checkHarnessUpgrade,
  diffKitHashes,
  refreshHarnessLockfile,
  renderUpgradeMarkdown,
} from "./upgrade.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const BASE_SITUATION: HarnessSituation = {
  name: "refund-desk",
  model: "claude-haiku-5-5",
  modality: "text",
  tool_count: 8,
  max_turns: 8,
  glossary_terms: 20,
  trust_scope: "untrusted",
  world_lifetime: "in-memory",
  has_side_effects: true,
};

describe("Stage 3 Builder v1 upgrade & dead-rule ablation checker", () => {
  it("reports up-to-date immediately after scaffolding", () => {
    const tmp = mkdtempSync(join(tmpdir(), "builder-upg-clean-"));
    try {
      const targetDir = join(tmp, "refund-desk");
      const rep = buildRecommendations(BASE_SITUATION);
      scaffoldHarness(rep, { targetDir, repoRoot: ROOT, date: "2026-12-10" });

      const upg = checkHarnessUpgrade({ harnessDir: targetDir, repoRoot: ROOT, templateCommits: [] });
      assert.equal(upg.status, "up-to-date");
      assert.equal(upg.kit_drift.length, 0);
      assert.equal(upg.decision_drift.length, 0);
      assert.equal(upg.ablation.dead_rules.length, 0);
      assert.match(renderUpgradeMarkdown(upg), /`up-to-date`/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detects kit/ hash drift, template commits behind, and Decision Card drift, then refreshes lockfile", () => {
    const tmp = mkdtempSync(join(tmpdir(), "builder-upg-drift-"));
    try {
      const targetDir = join(tmp, "refund-desk");
      const rep = buildRecommendations(BASE_SITUATION);
      scaffoldHarness(rep, { targetDir, repoRoot: ROOT, date: "2026-12-10" });

      // Simulate stale lockfile: mutated kit hash + old decision pick + old template commit
      const lockPath = join(targetDir, "harness.lock.json");
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as HarnessLockfile;
      lock.kit_files[0]!.sha256 = "000000000000";
      lock.decisions[0]!.picked = "legacy-option";
      lock.decisions[0]!.fit = "outside";
      writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");

      const upg = checkHarnessUpgrade({
        harnessDir: targetDir,
        repoRoot: ROOT,
        templateCommits: ["abc1234 templates/gated-agent: tighten repeat guard"],
      });
      assert.equal(upg.status, "upgrade-available");
      assert.equal(upg.kit_drift.length, 1);
      assert.equal(upg.kit_drift[0]!.kind, "changed");
      assert.equal(upg.template_commits_behind.length, 1);
      assert.equal(upg.decision_drift.length, 1);
      assert.deepEqual(upg.decision_drift[0]!.changes, ["picked", "fit"]);

      const md = renderUpgradeMarkdown(upg);
      assert.match(md, /## Kit Drift/);
      assert.match(md, /## Decision Card Drift/);

      // Refresh lockfile and confirm it returns to up-to-date
      refreshHarnessLockfile({ harnessDir: targetDir, repoRoot: ROOT });
      const after = checkHarnessUpgrade({ harnessDir: targetDir, repoRoot: ROOT, templateCommits: [] });
      assert.equal(after.status, "up-to-date");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("flags dead rules for 07i subtraction and high human-override rates when episodes >= minEpisodes", () => {
    const tmp = mkdtempSync(join(tmpdir(), "builder-upg-ablate-"));
    try {
      const targetDir = join(tmp, "refund-desk");
      const rep = buildRecommendations(BASE_SITUATION);
      scaffoldHarness(rep, { targetDir, repoRoot: ROOT, date: "2026-12-10" });

      const epPath = join(targetDir, "episodes.jsonl");
      for (let i = 0; i < 10; i++) {
        const line = {
          ts: "2026-12-10T00:00:00Z",
          trace_id: `t-${i}`,
          harness_version: "v1",
          ...(i < 3 ? { human_override: { kind: "corrected", reason_code: "tone_adjust" } } : {}),
          rule_outcomes: [
            { rule_id: "active-cap", outcome: i === 0 ? "denied" : "allowed" },
            { rule_id: "dead-legacy-rule", outcome: "allowed" },
          ],
          verdict: { passed: true },
        };
        appendFileSync(epPath, `${JSON.stringify(line)}\n`, "utf8");
      }

      const upg = checkHarnessUpgrade({ harnessDir: targetDir, repoRoot: ROOT, templateCommits: [], minEpisodes: 10 });
      assert.equal(upg.status, "ablation-suggested");
      assert.equal(upg.ablation.sufficient_sample, true);
      assert.deepEqual(upg.ablation.dead_rules, ["dead-legacy-rule"]);
      assert.equal(upg.ablation.high_override_flag, true);
      assert.equal(upg.ablation.override_rate, 0.3);

      const md = renderUpgradeMarkdown(upg);
      assert.match(md, /dead-legacy-rule/);
      assert.match(md, /deterministic tool\/env fix -> hard hook -> prompt line/);

      // Below minEpisodes threshold, dead rules are not flagged prematurely
      const small = analyzeEpisodesForAblation({ episodesPath: epPath, minEpisodes: 20 });
      assert.equal(small.sufficient_sample, false);
      assert.deepEqual(small.dead_rules, []);
      assert.equal(small.high_override_flag, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("diffKitHashes reports changed, added, and removed kit files cleanly", () => {
    const drift = diffKitHashes(
      [
        { path: "kit/a.ts", sha256: "111" },
        { path: "kit/b.ts", sha256: "222" },
      ],
      [
        { path: "kit/a.ts", sha256: "999" },
        { path: "kit/c.ts", sha256: "333" },
      ],
    );
    assert.deepEqual(drift, [
      { path: "kit/a.ts", kind: "changed", locked_sha256: "111", current_sha256: "999" },
      { path: "kit/b.ts", kind: "removed", locked_sha256: "222" },
      { path: "kit/c.ts", kind: "added", current_sha256: "333" },
    ]);
  });
});
