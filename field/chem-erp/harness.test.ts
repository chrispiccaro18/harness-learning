import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runGated } from "../../kit/anthropic/gated.ts";
import { createGatedAgent } from "./agent.ts";
import { appendEpisode, readEpisodes, summarizeEpisodes } from "./episodes.ts";
import { allow, deny, type RuleSpec } from "./rules.ts";

const DIR = fileURLToPath(new URL(".", import.meta.url));

describe("scaffolded gated-agent harness (offline)", () => {
  it("enforces a paired before-hook rule with zero API calls", async () => {
    const rules: RuleSpec<void>[] = [
      {
        id: "cap-amount",
        prose: "Never approve transfers over $50; escalate to a manager instead.",
        gate: () => (call) => {
          const amount = Number((call.input as { amount?: number }).amount ?? 0);
          return amount > 50 ? deny("Amount exceeds $50 limit; escalate to a manager.") : allow;
        },
      },
    ];
    const model = scripted([
      reply({ calls: [{ name: "transfer", input: { amount: 120 } }] }),
      reply({ text: "Escalated $120 transfer to a manager." }),
    ]);
    let executed = 0;
    const ask = createGatedAgent({
      loop: runGated,
      model,
      system: "You handle transfer requests.",
      maxTurns: 5,
      rules,
      context: undefined,
      tools: [
        {
          name: "transfer",
          description: "Execute an approved transfer up to the policy cap.",
          strict: true,
          input_schema: {
            type: "object",
            properties: { amount: { type: "number" } },
            required: ["amount"],
            additionalProperties: false,
          },
        },
      ],
      execute: () => {
        executed += 1;
        return "done";
      },
    });
    const outcome = await ask("Transfer $120");
    assert.equal(executed, 0);
    assert.equal(outcome.denials, 1);
    assert.equal(outcome.reason, "end_turn");
  });

  it("round-trips PII-free episodes.jsonl and detects dead rules", () => {
    const tmp = mkdtempSync(join(tmpdir(), "episodes-"));
    try {
      const epPath = join(tmp, "episodes.jsonl");
      appendEpisode(epPath, {
        ts: "2026-12-09T00:00:00Z",
        trace_id: "t-1",
        harness_version: "built-001",
        human_override: { kind: "corrected", reason_code: "tone_adjust" },
        rule_outcomes: [{ rule_id: "cap-amount", outcome: "denied" }],
        verdict: { passed: true },
      });
      const summary = summarizeEpisodes(readEpisodes(epPath), ["cap-amount", "unused-rule"]);
      assert.equal(summary.human_overrides, 1);
      assert.deepEqual(summary.dead_rules, ["unused-rule"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ships a valid harness.lock.json with kit hashes", () => {
    const lock = JSON.parse(readFileSync(join(DIR, "harness.lock.json"), "utf8")) as {
      schema_version: number;
      template: string;
      kit_files: { path: string; sha256: string }[];
    };
    assert.equal(lock.schema_version, 1);
    assert.equal(lock.template, "templates/gated-agent");
    assert.ok(lock.kit_files.length > 0);
  });
});
