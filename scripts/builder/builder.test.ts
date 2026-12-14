import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildRecommendations, draftQueueEnvelopeForGap, renderBuilderMarkdown } from "./builder.ts";
import { DECISION_CARDS, type HarnessSituation } from "./cards.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

describe("Stage 2 Decision Cards & Builder v0", () => {
  it("validates every Decision Card links to an existing guide and carries evidence + tradeoffs", () => {
    const ids = new Set<string>();
    for (const card of DECISION_CARDS) {
      assert.equal(ids.has(card.id), false, `duplicate card id ${card.id}`);
      ids.add(card.id);
      assert.ok(existsSync(join(ROOT, card.guide)), `missing guide ${card.guide} for ${card.id}`);
      assert.ok(card.options.length >= 1, `${card.id} must define at least one option`);
      for (const opt of card.options) {
        assert.ok(opt.evidence.length >= 1, `${card.id}/${opt.id} must cite backing runs`);
        assert.ok(opt.tradeoffs.trim().length > 10, `${card.id}/${opt.id} must state tradeoffs`);
        assert.ok(opt.tested_envelope.models.length >= 1, `${card.id}/${opt.id} must list tested models`);
      }
    }
    // Every practical guide under docs/guides/ (except README.md) must have a Decision Card (13/13 coverage).
    const allGuides = readdirSync(join(ROOT, "docs", "guides"))
      .filter((f) => f.endsWith(".md") && f !== "README.md")
      .map((f) => `docs/guides/${f}`)
      .sort();
    const coveredGuides = [...new Set(DECISION_CARDS.map((c) => c.guide))].sort();
    assert.deepEqual(coveredGuides, allGuides);
  });

  it("recommends orchestrator + fts5-prefetch-checked for customer-ops mixed-model with gemma4 worker", () => {
    const situation: HarnessSituation = {
      name: "customer-ops-mixed",
      model: "claude-haiku-5-5",
      worker_model: "gemma4:e2b-lab16k",
      modality: "text",
      tool_count: 8,
      max_turns: 8,
      glossary_terms: 346,
      trust_scope: "untrusted",
      world_lifetime: "in-memory",
      has_side_effects: true,
    };
    const rep = buildRecommendations(situation);
    assert.equal(rep.template, "templates/orchestrator");
    const byCat = new Map(rep.picks.map((p) => [p.category, p]));
    assert.equal(byCat.get("providers")!.picked.id, "gemma4-prefetch-checked");
    assert.equal(byCat.get("providers")!.fit, "inside");
    assert.equal(byCat.get("vocabulary")!.picked.id, "fts5-prefetch-checked");
    assert.equal(byCat.get("vocabulary")!.fit, "inside");
    assert.equal(byCat.get("control")!.picked.id, "paired-rule-spec-and-budget");
    assert.equal(byCat.get("schemas")!.picked.id, "code-validated-schemas");

    const md = renderBuilderMarkdown(rep);
    assert.match(md, /# Builder v0 Report: `customer-ops-mixed`/);
    assert.match(md, /templates\/orchestrator/);
  });

  it("flags model-check, vision modality, and long-session gaps for spygame on claude-opus-5-5", () => {
    const situation: HarnessSituation = {
      name: "spygame-opus",
      model: "claude-opus-5-5",
      modality: "vision",
      tool_count: 6,
      max_turns: 70,
      glossary_terms: 10,
      trust_scope: "trusted",
      world_lifetime: "external-process",
      has_side_effects: false,
    };
    const rep = buildRecommendations(situation);
    assert.equal(rep.template, "templates/tool-loop");
    const byCat = new Map(rep.picks.map((p) => [p.category, p]));
    assert.equal(byCat.get("recovery")!.picked.id, "append-only-session-log");
    assert.equal(byCat.get("long-sessions")!.picked.id, "staged-compaction");
    assert.equal(byCat.get("long-sessions")!.fit, "outside");

    // Must flag model-check gap for claude-opus-5-5
    assert.ok(rep.gaps.some((g) => g.kind === "model-check" && g.summary.includes("claude-opus-5-5")));
  });

  it("picks code-mode-or-deferred (preliminary -> partial) when tool_count > 40", () => {
    const situation: HarnessSituation = {
      model: "claude-haiku-5-5",
      modality: "text",
      tool_count: 120,
      max_turns: 10,
      glossary_terms: 15,
      trust_scope: "trusted",
      world_lifetime: "in-memory",
      has_side_effects: false,
    };
    const rep = buildRecommendations(situation);
    const td = rep.picks.find((p) => p.category === "tool-design")!;
    assert.equal(td.picked.id, "code-mode-or-deferred");
    assert.equal(td.fit, "partial");
    assert.ok(rep.gaps.some((g) => g.category === "tool-design" && g.kind === "preliminary-evidence"));
  });

  it("emits a valid pre-registered queue draft envelope from a Builder v0 gap", () => {
    const situation: HarnessSituation = {
      name: "invoice-auditor",
      model: "claude-haiku-5-5",
      worker_model: "gemma4:e2b-lab16k",
      modality: "text",
      tool_count: 8,
      max_turns: 8,
      glossary_terms: 120,
      trust_scope: "untrusted",
      world_lifetime: "in-memory",
      has_side_effects: true,
    };
    const rep = buildRecommendations(situation);
    const draft = draftQueueEnvelopeForGap(rep, "DC-06");
    assert.equal(draft.source.kind, "lab");
    assert.match(draft.source.ref, /DC-06/);
    assert.ok(draft.claim.length > 20);
    assert.ok(draft.expect.length > 20);
    assert.ok(draft.falsified_if.length > 20);
    assert.ok(draft.lands_in.includes("docs/guides/schemas.md"));
    assert.throws(() => draftQueueEnvelopeForGap(rep, "DC-01"), /No gap found/);
  });

  it("covers code-mode, memory, durability, and evals via DC-10..DC-13", () => {
    const rep = buildRecommendations({
      name: "code-mode-ops",
      model: "claude-haiku-5-5",
      modality: "text",
      tool_count: 120,
      max_turns: 25,
      glossary_terms: 60,
      trust_scope: "untrusted",
      world_lifetime: "external-process",
      has_side_effects: true,
    });
    const byId = new Map(rep.picks.map((p) => [p.card_id, p]));
    assert.equal(byId.get("DC-10")!.picked.id, "worker-vm-callback-gate");
    assert.equal(byId.get("DC-11")!.picked.id, "harness-memory-file");
    assert.equal(byId.get("DC-12")!.picked.id, "delta-sync-tool-boundary");
    assert.equal(byId.get("DC-13")!.picked.id, "interleaved-control-sweep");
  });
});
