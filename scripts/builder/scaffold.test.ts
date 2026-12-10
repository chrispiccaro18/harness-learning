import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildRecommendations } from "./builder.ts";
import type { HarnessSituation } from "./cards.ts";
import { scaffoldHarness } from "./scaffold.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function runGeneratedTest(targetDir: string): void {
  execFileSync(process.execPath, ["--test", join(targetDir, "harness.test.ts")], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: "pipe",
  });
}

describe("Stage 3 Builder v1 scaffolding", () => {
  const cases: { label: string; expectedTemplate: string; situation: HarnessSituation }[] = [
    {
      label: "tool-loop (trusted, no side effects)",
      expectedTemplate: "templates/tool-loop",
      situation: {
        name: "docs-qa-bot",
        model: "claude-haiku-5-5",
        modality: "text",
        tool_count: 4,
        max_turns: 6,
        glossary_terms: 10,
        trust_scope: "trusted",
        world_lifetime: "in-memory",
        has_side_effects: false,
      },
    },
    {
      label: "gated-agent (untrusted + side effects)",
      expectedTemplate: "templates/gated-agent",
      situation: {
        name: "refund-desk",
        model: "claude-haiku-5-5",
        modality: "text",
        tool_count: 8,
        max_turns: 8,
        glossary_terms: 20,
        trust_scope: "untrusted",
        world_lifetime: "in-memory",
        has_side_effects: true,
      },
    },
    {
      label: "orchestrator (mixed-model with local worker)",
      expectedTemplate: "templates/orchestrator",
      situation: {
        name: "invoice-triage",
        model: "claude-haiku-5-5",
        worker_model: "gemma4:e2b-lab16k",
        modality: "text",
        tool_count: 8,
        max_turns: 8,
        glossary_terms: 150,
        trust_scope: "untrusted",
        world_lifetime: "in-memory",
        has_side_effects: true,
      },
    },
  ];

  for (const tc of cases) {
    it(`scaffolds ${tc.label}, generates lockfile + DECISIONS.md + episodes.ts, and passes generated offline tests`, () => {
      const tmp = mkdtempSync(join(tmpdir(), "builder-v1-"));
      try {
        const targetDir = join(tmp, tc.situation.name!);
        const report = buildRecommendations(tc.situation);
        assert.equal(report.template, tc.expectedTemplate);

        const res = scaffoldHarness(report, { targetDir, repoRoot: ROOT, date: "2026-12-09" });
        assert.equal(res.template, tc.expectedTemplate);
        for (const required of ["agent.ts", "DECISIONS.md", "harness.lock.json", "episodes.ts", "versions.jsonl", "harness.test.ts", "README.md"]) {
          assert.ok(existsSync(join(targetDir, required)), `missing ${required} in ${targetDir}`);
        }

        const lock = JSON.parse(readFileSync(join(targetDir, "harness.lock.json"), "utf8")) as {
          schema_version: number;
          template: string;
          kit_files: { path: string; sha256: string }[];
          decisions: { card_id: string }[];
        };
        assert.equal(lock.schema_version, 1);
        assert.equal(lock.template, tc.expectedTemplate);
        assert.ok(lock.kit_files.length >= 2, "expected transitive kit/ hashes in harness.lock.json");
        assert.equal(lock.decisions.length, report.picks.length);

        const decisionsMd = readFileSync(join(targetDir, "DECISIONS.md"), "utf8");
        assert.match(decisionsMd, new RegExp(`# Decision Log: \`${tc.situation.name}\``));
        assert.match(decisionsMd, /DC-01/);

        const versionLine = JSON.parse(readFileSync(join(targetDir, "versions.jsonl"), "utf8").trim()) as {
          origin: string;
          parent: null;
        };
        assert.equal(versionLine.origin, "built");
        assert.equal(versionLine.parent, null);

        // Execute the generated offline fake-model test suite end-to-end!
        runGeneratedTest(targetDir);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }

  it("refuses to overwrite an existing non-empty directory unless force=true", () => {
    const tmp = mkdtempSync(join(tmpdir(), "builder-v1-force-"));
    try {
      const targetDir = join(tmp, "dup");
      const report = buildRecommendations(cases[0]!.situation);
      scaffoldHarness(report, { targetDir, repoRoot: ROOT, date: "2026-12-09" });
      assert.throws(() => scaffoldHarness(report, { targetDir, repoRoot: ROOT }), /already exists and is not empty/);
      const forced = scaffoldHarness(report, { targetDir, repoRoot: ROOT, force: true, date: "2026-12-09" });
      assert.ok(forced.files.includes("harness.lock.json"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
