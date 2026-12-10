// Offline fake-model tests for Slice 3 mixed-model comparison (0 API/Ollama calls).
import assert from "node:assert/strict";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { MODEL } from "../../kit/anthropic/client.ts";
import { type Model, reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  buildMixedModelWorld,
  hasUnsignedThinking,
  normalizeLocalToolInput,
  parseMixedArm,
  permutationTest,
  runMixedScenarioArm,
  wrapLocalWorkerModel,
} from "./compare-mixed-models.ts";

function haikuReply(opts: { text?: string; calls?: { name: string; input: Record<string, unknown> }[] }): Anthropic.Message {
  return {
    ...reply(opts),
    model: MODEL,
    usage: {
      input_tokens: 900,
      output_tokens: 60,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    } as Anthropic.Usage,
  };
}

function fakeLocalMessageWithUnsignedThinking(
  calls: { name: string; input: Record<string, unknown> }[],
  text = "",
): Anthropic.Message {
  const base = reply({ calls, text });
  const unsignedThinking = {
    type: "thinking",
    thinking: "local scratchpad",
    signature: "",
  } as unknown as Anthropic.ContentBlock;
  return {
    ...base,
    model: "gemma4:e2b",
    usage: {
      input_tokens: 1800,
      output_tokens: 120,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
    } as unknown as Anthropic.Usage,
    content: [unsignedThinking, ...base.content],
  };
}

test("parseMixedArm splits worker model and knowledgeMode cleanly", () => {
  assert.deepEqual(parseMixedArm("haiku+fts5-claims"), { workerKind: "haiku", knowledgeMode: "fts5-claims" });
  assert.deepEqual(parseMixedArm("gemma4+retrieve-gate"), { workerKind: "gemma4", knowledgeMode: "retrieve-gate" });
});

test("normalizeLocalToolInput coerces un-strict local enum case, numeric strings, and ticket IDs without resolving glossary jargon", () => {
  const norm = normalizeLocalToolInput({
    area: "Sync",
    severity: "P1",
    target_tier: "Enterprise",
    workflow: "Scheduled_Exports",
    amount_usd: "$150",
    seats_requested: "25",
    requires_approval: "true",
    related_ticket_ids: "106",
  }) as Record<string, unknown>;

  assert.equal(norm.area, "sync");
  assert.equal(norm.severity, "p1");
  assert.equal(norm.target_tier, "enterprise");
  assert.equal(norm.workflow, "scheduled_exports");
  assert.equal(norm.amount_usd, 150);
  assert.equal(norm.seats_requested, 25);
  assert.equal(norm.requires_approval, true);
  assert.deepEqual(norm.related_ticket_ids, ["T-106"]);

  // Glossary jargon like WH-4219 must stay un-resolved so retrieval arms are genuinely tested
  const jargon = normalizeLocalToolInput({ area: "WH-4219" }) as Record<string, unknown>;
  assert.equal(jargon.area, "WH-4219");
});

test("gemma4+retrieve-gate enforces retrieve_knowledge before domain tools, keeps unsigned thinking out of Haiku, and charges $0 worker API cost", async () => {
  const { world, anchors, scenarios } = buildMixedModelWorld(10);
  const dunmoreScenario = scenarios.find((s) => s.id === "mm-04-dunmore-credit")!;

  const haikuLead = scripted([
    haikuReply({
      calls: [
        {
          name: "delegate_task_agent",
          input: { role: "sales-handoff", brief: "Verify and credit $150 duplicate charge on INV-2026-104." },
        },
      ],
    }),
    haikuReply({
      calls: [
        {
          name: "send_consolidated_reply",
          input: {
            to: "lee@dunmore.example",
            body: "We verified the $150 overcharge on invoice INV-2026-104 and issued a $150 credit to your account.",
          },
        },
      ],
    }),
    haikuReply({ text: "Completed." }),
  ]);

  const localRequests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const localTurns: Anthropic.Message[] = [
    // Turn 1: local model tries read_billing_ledger before retrieve_knowledge -> denied by retrieve-gate!
    fakeLocalMessageWithUnsignedThinking([{ name: "read_billing_ledger", input: {} }]),
    // Turn 2: calls retrieve_knowledge
    fakeLocalMessageWithUnsignedThinking([{ name: "retrieve_knowledge", input: { query: "INV-2026-104 seat add-on" } }]),
    // Turn 3: reads ledger + issues $150 credit (with string "$150" normalized by wrapper) + stages draft
    fakeLocalMessageWithUnsignedThinking([
      { name: "read_billing_ledger", input: {} },
      { name: "issue_credit", input: { invoice_id: "INV-2026-104", amount_usd: "$150" } },
      {
        name: "draft_customer_reply",
        input: {
          to: "lee@dunmore.example",
          body: "We issued a $150 billing credit on INV-2026-104.",
        },
      },
    ]),
    fakeLocalMessageWithUnsignedThinking([], "Issued $150 credit on INV-2026-104."),
  ];
  let idx = 0;
  const rawLocal: Model = async (req) => {
    localRequests.push(req);
    return localTurns[idx++]!;
  };
  const wrappedLocal = wrapLocalWorkerModel(rawLocal, "gemma4:e2b");

  const out = await runMixedScenarioArm({
    arm: "gemma4+retrieve-gate",
    scenario: dunmoreScenario,
    world,
    anchors,
    haikuModel: haikuLead,
    localWorkerModel: wrappedLocal,
    record: false,
  });

  assert.equal(out.pass, true, out.reason ?? "expected pass");
  assert.equal(out.workerCount, 1);
  assert.equal(out.workersWithLookup, 1);
  assert.equal(out.workerLookupRate, 1);
  assert.equal(out.workerDenials, 1, "first un-retrieved ledger read must be denied by retrieve-gate");
  assert.equal(out.workerApiCostUsd, 0, "local Ollama worker API cost must be $0");
  assert.ok(out.orchCostUsd > 0, "Haiku orchestrator API cost must be positive");
  assert.equal(out.totalApiCostUsd, out.orchCostUsd);
  assert.equal(out.unsignedThinkingLeaked, false);
  assert.equal(hasUnsignedThinking(haikuLead.requests), false);
  for (const r of localRequests) {
    assert.deepEqual(r.thinking, { type: "disabled" });
  }
});

test("fts5-claims tracks 0% workerLookupRate when worker skips optional search_knowledge", async () => {
  const { world, anchors, scenarios } = buildMixedModelWorld(10);
  const acmeScenario = scenarios.find((s) => s.id === "mm-01-acme-collision")!;

  const haikuAll = scripted([
    haikuReply({
      calls: [{ name: "delegate_task_agent", input: { role: "sales-handoff", brief: "Check November board pack $4,000 and VAT." } }],
    }),
    haikuReply({
      calls: [
        { name: "read_billing_ledger", input: {} },
        {
          name: "draft_customer_reply",
          input: {
            to: "billing@acme.example",
            body: "Invoice INV-2026-101 ($4,000) has $0 overcharge and 9% VAT applied properly.",
          },
        },
      ],
    }),
    haikuReply({ text: "Verified INV-2026-101 $4,000 with 9% VAT." }),
    haikuReply({
      calls: [
        {
          name: "send_consolidated_reply",
          input: {
            to: "billing@acme.example",
            body: "Your November board pack invoice INV-2026-101 for $4,000 had $0 overcharge and 9% VAT applied accurately.",
          },
        },
      ],
    }),
    haikuReply({ text: "Sent." }),
  ]);

  const out = await runMixedScenarioArm({
    arm: "haiku+fts5-claims",
    scenario: acmeScenario,
    world,
    anchors,
    haikuModel: haikuAll,
    localWorkerModel: haikuAll,
    record: false,
  });

  assert.equal(out.pass, true, out.reason ?? "expected pass");
  assert.equal(out.workersWithLookup, 0);
  assert.equal(out.workerLookupRate, 0);
  assert.ok(out.workerApiCostUsd > 0);
  assert.equal(out.totalApiCostUsd, out.orchCostUsd + out.workerApiCostUsd);
});

test("permutationTest detects strong pass-rate separation and returns p=1 on ties", () => {
  const tie = permutationTest([true, true, false, true, false], [true, true, false, true, false]);
  assert.equal(tie.observed, 0);
  assert.equal(tie.p, 1);

  const sep = permutationTest(Array(10).fill(false), Array(10).fill(true));
  assert.equal(sep.observed, 1);
  assert.ok(sep.p < 0.001);
});

test("fts5-prefetch-structured parses cleanly and formats customer alias overrides into structured fields", async () => {
  assert.deepEqual(parseMixedArm("gemma4+fts5-prefetch-structured"), {
    workerKind: "gemma4",
    knowledgeMode: "fts5-prefetch-structured",
  });
  const { buildScopedKnowledge } = await import("./knowledge.ts");
  const { world } = buildMixedModelWorld(10);
  const acme = [...world.accountsById.values()].find((a) => a.name.includes("Acme"))!;
  const k = buildScopedKnowledge(world, acme.id);
  assert.match(k.compactCustomerHeaderText, /\[OVERRIDES GLOBAL "board pack"/);
  assert.match(k.structuredCustomerHeaderText, /- Term: "board pack"/);
  assert.match(k.structuredCustomerHeaderText, /  - Maps to: /);
  assert.match(k.structuredCustomerHeaderText, /  - Required details: Acme finance calls their monthly CFO invoice PDF/);
  assert.match(k.structuredCustomerHeaderText, /  - Overrides global "board pack"/);
});

test("fts5-prefetch-checked catches missing ledger VAT/tax rate via end-of-run check() and recovers", async () => {
  assert.deepEqual(parseMixedArm("gemma4+fts5-prefetch-checked"), {
    workerKind: "gemma4",
    knowledgeMode: "fts5-prefetch-checked",
  });
  assert.deepEqual(parseMixedArm("qwen3+fts5-prefetch-checked"), {
    workerKind: "qwen3",
    knowledgeMode: "fts5-prefetch-checked",
  });
  assert.deepEqual(parseMixedArm("llama3+fts5-prefetch-checked"), {
    workerKind: "llama3",
    knowledgeMode: "fts5-prefetch-checked",
  });
  assert.deepEqual(parseMixedArm("mistral+fts5-prefetch-checked"), {
    workerKind: "mistral",
    knowledgeMode: "fts5-prefetch-checked",
  });
  const { world, anchors, scenarios } = buildMixedModelWorld(10);
  const acmeScenario = scenarios.find((s) => s.id === "mm-01-acme-collision")!;

  const haikuLead = scripted([
    haikuReply({
      calls: [{ name: "delegate_task_agent", input: { role: "sales-handoff", brief: "Check November board pack $4,000 and VAT." } }],
    }),
    haikuReply({
      calls: [
        {
          name: "send_consolidated_reply",
          input: {
            to: "billing@acme.example",
            body: "Your November board pack invoice INV-2026-101 for $4,000 had $0 overcharge and 9% VAT applied accurately.",
          },
        },
      ],
    }),
    haikuReply({ text: "Sent." }),
  ]);

  const localWorker = scripted([
    // Turn 1: reads billing ledger and drafts reply OMITTING "9%"
    reply({
      calls: [
        { name: "read_billing_ledger", input: {} },
        {
          name: "draft_customer_reply",
          input: {
            to: "billing@acme.example",
            body: "Invoice INV-2026-101 ($4,000) has $0 overcharge and VAT was applied accurately.",
          },
        },
      ],
    }),
    // Turn 2: tries to finish -> check() hook fires because "9%" is missing
    reply({ text: "Done checking Acme invoice." }),
    // Turn 3: recovers by re-drafting with "9% VAT"
    reply({
      calls: [
        {
          name: "draft_customer_reply",
          input: {
            to: "billing@acme.example",
            body: "Invoice INV-2026-101 ($4,000) has $0 overcharge and 9% VAT was applied accurately.",
          },
        },
      ],
    }),
    reply({ text: "Updated draft with 9% VAT." }),
  ]);

  const out = await runMixedScenarioArm({
    arm: "gemma4+fts5-prefetch-checked",
    scenario: acmeScenario,
    world,
    anchors,
    haikuModel: haikuLead,
    localWorkerModel: wrapLocalWorkerModel(localWorker, "gemma4:e2b-lab16k", false),
    record: false,
  });

  assert.equal(out.pass, true, out.reason ?? "expected pass after check() recovery");
  assert.equal(out.workerDenials, 0, "check() hook must not cause before-hook denials");
  assert.equal(out.workerTurns, 4, "worker should take 1 extra turn after check() feedback");
});
