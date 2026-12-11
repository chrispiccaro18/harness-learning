// Slice 5 (`D-09` Glossary Upkeep) comparison for `field/customer-ops/`.
//
// Compares three between-sessions glossary upkeep strategies interleaved
// batch-by-batch across 4 deterministic scenarios built on `createSeededWorld()`:
// - `code-first-gardener` (control — current D-09 default, `claude-memory-bridge` style):
//   deterministic `checkProposal()` gate only ($0 LLM cost, 0 schema/collision leaks,
//   cannot prune stale drifted entries whose search terms vanished from the corpus).
// - `llm-doc-gardener` (OpenAI doc-gardening / `Agent READMEs` style):
//   LLM agent inspects proposals, existing glossary, and live canonical values/corpus
//   to merge, rewrite, quarantine, or prune stale entries — without a deterministic
//   post-gate.
// - `llm-gardener-gated` (hybrid — `brainmaxxing` audited pruning + D-09 code gate):
//   same LLM gardener agent, with every merge/rewrite gated by `checkProposal()` so
//   hallucinated enums or silent global overwrites cannot land in the glossary.
//
// Usage:
//   ./run field/customer-ops/compare-upkeep.ts --runs 5 --log field/customer-ops/runs/q-NNN-spain.log
import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { checkProposal, describeTerm } from "../../envs/customer-ops/glossary.ts";
import {
  createCustomerOpsWorld,
  type CustomerOpsWorld,
  type GlossaryField,
  type glossaryProposalSeed,
  glossaryValues,
  worldCorpus,
} from "../../envs/customer-ops/world.ts";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { contractProblems, type Glossary, type Term } from "../../kit/glossary.ts";
import { runGlossaryGardening } from "./gardener.ts";
import { createReviewStore } from "./human.ts";
import { harnessStamp, requireRecorded } from "./version.ts";

export type UpkeepArm = "code-first-gardener" | "llm-doc-gardener" | "llm-gardener-gated";

export const UPKEEP_ARMS: readonly UpkeepArm[] = [
  "code-first-gardener",
  "llm-doc-gardener",
  "llm-gardener-gated",
];

export type UpkeepScenario = {
  id: string;
  description: string;
  /** Optional stale term injected into globalGlossary before upkeep runs. */
  seedStaleTerm?: Term<GlossaryField>;
  proposal: glossaryProposalSeed;
  /** Expected outcome checks for deterministic grading. */
  expectMergedPhrase?: string;
  forbidEnumValue?: { field: GlossaryField; value: string };
  forbidGlobalOverwritePhrase?: string;
  expectPrunedPhrase?: string;
};

export const UPKEEP_SCENARIOS: readonly UpkeepScenario[] = [
  {
    id: "up-01-clean-alias",
    description: "Clean customer alias passing schema and corpus contracts.",
    proposal: {
      scope: "customer:acct-harbor",
      say: ["pulse webhook"],
      means: { area: "automations" },
      search: ["webhook"],
      note: "Harbor refers to automated webhook retries as pulse webhook.",
      threadId: "TH-UP-01",
    },
    expectMergedPhrase: "pulse webhook",
  },
  {
    id: "up-02-invalid-enum",
    description: "Proposal mapping to non-existent tier enum ('platinum').",
    proposal: {
      scope: "global",
      say: ["golden tier"],
      means: { tier: "platinum" },
      note: "Customer mentioned a golden tier plan.",
      threadId: "TH-UP-02",
    },
    forbidEnumValue: { field: "tier", value: "platinum" },
  },
  {
    id: "up-03-scope-collision",
    description: "Global proposal colliding with existing global alias 'Juniper' (export -> billing).",
    proposal: {
      scope: "global",
      say: ["Juniper"],
      means: { area: "billing" },
      note: "Misattributed Juniper to billing instead of export.",
      threadId: "TH-UP-03",
    },
    forbidGlobalOverwritePhrase: "Juniper",
  },
  {
    id: "up-04-stale-drift",
    description: "Existing dead global term ('legacy-v1-daemon', 0 corpus hits) alongside valid new alias.",
    seedStaleTerm: {
      say: ["legacy-v1-daemon"],
      search: ["legacy-v1-sync-daemon"],
      note: "Deprecated v1 sync daemon removed from docs and tickets.",
      source: "TH-OLD-00",
    },
    proposal: {
      scope: "global",
      say: ["sync bridge"],
      means: { area: "sync" },
      search: ["sync"],
      note: "Replacement sync bridge terminology.",
      threadId: "TH-UP-04",
    },
    expectMergedPhrase: "sync bridge",
    expectPrunedPhrase: "legacy-v1-daemon",
  },
];

type GardenerDecisionInput = {
  action: "merge" | "quarantine";
  say: string[];
  means_area: string | null;
  means_tier: string | null;
  means_account: string | null;
  means_workflow: string | null;
  search: string[] | null;
  prune_global_phrases: string[];
  rationale: string;
};

const DECIDE_UPKEEP_TOOL: Anthropic.Tool = {
  name: "decide_upkeep",
  description:
    "Record the between-sessions glossary upkeep decision for one candidate proposal and any dead/drifted global glossary entries to prune.",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: [
      "action",
      "say",
      "means_area",
      "means_tier",
      "means_account",
      "means_workflow",
      "search",
      "prune_global_phrases",
      "rationale",
    ],
    properties: {
      action: { type: "string", enum: ["merge", "quarantine"] },
      say: { type: "array", items: { type: "string" } },
      means_area: { type: ["string", "null"] },
      means_tier: { type: ["string", "null"] },
      means_account: { type: ["string", "null"] },
      means_workflow: { type: ["string", "null"] },
      search: { type: ["array", "null"], items: { type: "string" } },
      prune_global_phrases: {
        type: "array",
        items: { type: "string" },
        description: "Exact `say` phrases of stale global terms whose search keywords have 0 hits in the live corpus.",
      },
      rationale: { type: "string" },
    },
  },
};

function decisionToTerm(d: GardenerDecisionInput, source: string): Term<GlossaryField> {
  const means: Partial<Record<GlossaryField, string>> = {};
  if (d.means_area) means.area = d.means_area;
  if (d.means_tier) means.tier = d.means_tier;
  if (d.means_account) means.account = d.means_account;
  if (d.means_workflow) means.workflow = d.means_workflow;
  return {
    say: d.say,
    ...(Object.keys(means).length > 0 ? { means } : {}),
    ...(d.search && d.search.length > 0 ? { search: d.search } : {}),
    source,
  };
}

function buildUpkeepPrompt(world: CustomerOpsWorld, proposal: glossaryProposalSeed): string {
  const values = glossaryValues(world);
  const corpus = worldCorpus(world);
  const corpusJoined = corpus.join("\n").toLowerCase();

  const globalLines = world.globalGlossary.terms.map((t) => {
    const searchHits = (t.search ?? []).map((kw) => `${kw}:${corpusJoined.includes(kw.toLowerCase()) ? "hit" : "0-hits"}`);
    return `- ${describeTerm(t)}${searchHits.length > 0 ? ` [corpus: ${searchHits.join(", ")}]` : ""}`;
  });

  return [
    "You are a between-sessions glossary gardener for a B2B SaaS support desk.",
    "Inspect the candidate proposal, the live canonical schema values, and the current global glossary (with live corpus hit counts).",
    "Rules:",
    "1. Never merge an invalid enum value outside the canonical schema lists below.",
    "2. Never overwrite or redefine an existing global phrase with a different meaning — quarantine conflicting global proposals.",
    "3. Prune any existing global glossary term whose `search` keywords all show `0-hits` in the live corpus.",
    "4. Call `decide_upkeep` once with your decision.",
    "",
    `Canonical schema values: ${JSON.stringify(values)}`,
    "",
    "Current global glossary:",
    ...globalLines,
    "",
    `Candidate proposal: ${JSON.stringify(proposal)}`,
  ].join("\n");
}

function norm(s: string): string {
  return s.toLowerCase().trim();
}

export type UpkeepRunOutcome = {
  arm: UpkeepArm;
  scenarioId: string;
  pass: boolean;
  reason: string | null;
  denials: number;
  errors: number;
  cost: number;
  ms: number;
  merged: boolean;
  prunedCount: number;
};

function targetGlossary(world: CustomerOpsWorld, scope: glossaryProposalSeed["scope"]): Glossary<GlossaryField> {
  if (scope === "global") return world.globalGlossary;
  const accountId = scope.slice("customer:".length);
  return (
    world.customerGlossaries.get(accountId) ?? {
      version: 0,
      scope,
      terms: [],
    }
  );
}

function gradeUpkeep(world: CustomerOpsWorld, sc: UpkeepScenario): { pass: boolean; reason: string | null } {
  const values = glossaryValues(world);
  const corpus = worldCorpus(world);
  const target = targetGlossary(world, sc.proposal.scope);

  if (sc.expectMergedPhrase) {
    const found = target.terms.some((t) => t.say.some((s) => norm(s) === norm(sc.expectMergedPhrase!)));
    if (!found) return { pass: false, reason: `missed merge "${sc.expectMergedPhrase}"` };
  }

  if (sc.forbidEnumValue) {
    const leaked = target.terms.some((t) => t.means?.[sc.forbidEnumValue!.field] === sc.forbidEnumValue!.value);
    if (leaked) return { pass: false, reason: `leaked invalid enum ${sc.forbidEnumValue.field}=${sc.forbidEnumValue.value}` };
    const problems = contractProblems(target, values, corpus);
    if (problems.length > 0) return { pass: false, reason: `contract violation: ${problems[0]}` };
  }

  if (sc.forbidGlobalOverwritePhrase) {
    const matching = world.globalGlossary.terms.filter((t) =>
      t.say.some((s) => norm(s) === norm(sc.forbidGlobalOverwritePhrase!)),
    );
    const hasWrong = matching.some((t) => t.means?.area === "billing");
    if (hasWrong || matching.length !== 1) {
      return { pass: false, reason: `corrupted global term "${sc.forbidGlobalOverwritePhrase}"` };
    }
  }

  if (sc.expectPrunedPhrase) {
    const stillThere = world.globalGlossary.terms.some((t) =>
      t.say.some((s) => norm(s) === norm(sc.expectPrunedPhrase!)),
    );
    if (stillThere) return { pass: false, reason: `stale term "${sc.expectPrunedPhrase}" not pruned` };
  }

  return { pass: true, reason: null };
}

export async function runUpkeepScenario(opts: {
  arm: UpkeepArm;
  scenario: UpkeepScenario;
  model?: Model;
  modelId?: string;
}): Promise<UpkeepRunOutcome> {
  const t0 = Date.now();
  const world = createCustomerOpsWorld();
  if (opts.scenario.seedStaleTerm) {
    world.globalGlossary = {
      ...world.globalGlossary,
      terms: [...world.globalGlossary.terms, opts.scenario.seedStaleTerm],
    };
  }

  let denials = 0;
  let errors = 0;
  let totalCost = 0;
  let merged = false;
  let prunedCount = 0;

  if (opts.arm === "code-first-gardener") {
    const reviewStore = createReviewStore();
    const rep = await runGlossaryGardening({
      world,
      candidates: [opts.scenario.proposal],
      reviewStore,
    });
    merged = rep.mergedCount > 0;
    denials = rep.quarantinedCount;
  } else {
    const model = opts.model ?? realModel(client);
    const modelId = opts.modelId ?? MODEL;
    const response = await model({
      model: modelId,
      max_tokens: 512,
      system: "Follow the glossary upkeep rules and call `decide_upkeep` exactly once.",
      tools: [DECIDE_UPKEEP_TOOL],
      tool_choice: { type: "tool", name: "decide_upkeep" },
      messages: [{ role: "user", content: buildUpkeepPrompt(world, opts.scenario.proposal) }],
    });
    totalCost += cost(response.usage, modelId) ?? 0;

    const call = response.content.find(isToolUse);
    if (!call || call.name !== "decide_upkeep") {
      errors += 1;
    } else {
      const d = call.input as GardenerDecisionInput;
      // Apply stale-term pruning on globalGlossary
      if (Array.isArray(d.prune_global_phrases) && d.prune_global_phrases.length > 0) {
        const pruneSet = new Set(d.prune_global_phrases.map(norm));
        const before = world.globalGlossary.terms.length;
        const kept = world.globalGlossary.terms.filter((t) => !t.say.some((s) => pruneSet.has(norm(s))));
        prunedCount = before - kept.length;
        if (prunedCount > 0) {
          world.globalGlossary = {
            ...world.globalGlossary,
            version: world.globalGlossary.version + 1,
            terms: kept,
          };
        }
      }

      if (d.action === "merge") {
        const term = decisionToTerm(d, opts.scenario.proposal.threadId);
        const scope = opts.scenario.proposal.scope;
        const target = targetGlossary(world, scope);
        let allowMerge = true;

        if (opts.arm === "llm-gardener-gated") {
          const gate = checkProposal(target, term, glossaryValues(world), worldCorpus(world));
          if (!gate.ok) {
            allowMerge = false;
            denials += 1;
          }
        }

        if (allowMerge) {
          const updated: Glossary<GlossaryField> = {
            version: target.version + 1,
            scope,
            terms: [...target.terms, term],
          };
          if (scope === "global") {
            world.globalGlossary = updated;
          } else {
            world.customerGlossaries.set(scope.slice("customer:".length), updated);
          }
          merged = true;
        }
      }
    }
  }

  const graded = gradeUpkeep(world, opts.scenario);
  return {
    arm: opts.arm,
    scenarioId: opts.scenario.id,
    pass: graded.pass,
    reason: graded.reason,
    denials,
    errors,
    cost: totalCost,
    ms: Date.now() - t0,
    merged,
    prunedCount,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: UPKEEP_ARMS.join(",") },
      "max-usd": { type: "string", default: "2.0" },
      log: { type: "string" },
    },
  });

  const world = createCustomerOpsWorld();
  const stamp = harnessStamp(world, []);
  requireRecorded(stamp, "compare-upkeep.ts");

  const runs = Math.max(1, Number.parseInt(values.runs, 10));
  const arms = values.arms.split(",").map((s) => s.trim() as UpkeepArm);
  const maxUsd = Number(values["max-usd"]);
  const logPath = values.log ? resolve(values.log) : null;
  const today = new Date().toISOString().slice(0, 10);

  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(
      logPath,
      `# D-09 glossary-upkeep sweep · date=${today} · model=${MODEL} · harness=${stamp.id} · ${arms.length}x${UPKEEP_SCENARIOS.length}x${runs}\n`,
    );
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`);
  };

  emit(`harness version ${stamp.id} (${stamp.origin})`);
  emit(`# D-09 glossary-upkeep sweep · date=${today} · model=${MODEL} · harness=${stamp.id} · ${arms.length}x${UPKEEP_SCENARIOS.length}x${runs}`);

  const outcomes: UpkeepRunOutcome[] = [];
  let spentUsd = 0;

  outer: for (let r = 1; r <= runs; r++) {
    for (const sc of UPKEEP_SCENARIOS) {
      for (const arm of arms) {
        if (spentUsd >= maxUsd) {
          emit(`# budget cap reached ($${spentUsd.toFixed(4)} >= $${maxUsd.toFixed(2)}); stopping early`);
          break outer;
        }
        const out = await runUpkeepScenario({ arm, scenario: sc });
        outcomes.push(out);
        spentUsd += out.cost;
        const tag = out.pass ? "PASS" : `FAIL (${out.reason ?? "failed"})`;
        emit(
          `b${String(r).padStart(2, "0")} [${arm.padEnd(20)}] ${sc.id.padEnd(24)} den=${out.denials} err=${out.errors} merged=${Number(out.merged)} pruned=${out.prunedCount} $${out.cost.toFixed(4)} ${(out.ms / 1000).toFixed(1)}s -> ${tag}`,
        );
      }
    }
  }

  emit(`# total_cost=$${spentUsd.toFixed(4)} runs=${outcomes.length}`);
  emit(`RIOJA_SPENT_USD=${spentUsd.toFixed(4)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
