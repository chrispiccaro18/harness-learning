// Phase 3 · Slice 3 Model Check (q-006): Haiku orchestrator + local gemma4:e2b workers,
// comparing fts5-claims (optional search) vs. retrieve-gate (hard before-hook) against all-Haiku.
// Run: ./run field/customer-ops/compare-mixed-models.ts --runs 5 --log field/customer-ops/runs/q-006-2026-12-03.log
import { appendFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { AREAS, createCustomerOpsWorld, type CustomerOpsWorld, type InboundThread, type OpsRunState, TIERS, WORKFLOWS } from "../../envs/customer-ops/world.ts";
import { client, main, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel, type Request } from "../../kit/anthropic/fakes.ts";
import { stripUnsignedThinking, sumUsage } from "../../kit/anthropic/subagent.ts";
import { ollamaModel } from "../../kit/ollama/model.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { buildLargeKnowledgeWorld, type ClaimAnchor } from "./compare-knowledge.ts";
import type { ReviewQueueItem } from "./human.ts";
import { runCustomerOpsThread } from "./orchestrator.ts";
import { harnessStamp, requireRecorded } from "./version.ts";

export const MIXED_ARMS = [
  "haiku+fts5-claims",
  "haiku+retrieve-gate",
  "gemma4+fts5-claims",
  "gemma4+fts5-prefetch",
  "gemma4+fts5-prefetch-structured",
  "gemma4+fts5-prefetch-checked",
  "gemma4+retrieve-gate",
  "qwen3+fts5-claims",
  "qwen3+fts5-prefetch",
  "qwen3+fts5-prefetch-checked",
  "qwen3+retrieve-gate",
  "llama3+fts5-claims",
  "llama3+fts5-prefetch",
  "llama3+fts5-prefetch-checked",
  "llama3+retrieve-gate",
  "mistral+fts5-claims",
  "mistral+fts5-prefetch",
  "mistral+fts5-prefetch-checked",
  "mistral+retrieve-gate",
] as const;
export type MixedModelArm = (typeof MIXED_ARMS)[number];

export function parseMixedArm(arm: MixedModelArm) {
  const [workerKind, knowledgeMode] = arm.split("+") as [
    "haiku" | "gemma4" | "qwen3" | "llama3" | "mistral",
    "fts5-claims" | "fts5-prefetch" | "fts5-prefetch-structured" | "fts5-prefetch-checked" | "retrieve-gate",
  ];
  return { workerKind, knowledgeMode };
}

const normEnum = <T extends string>(v: unknown, ok: readonly T[]) =>
  typeof v === "string" && ok.includes(v.trim().toLowerCase() as T) ? v.trim().toLowerCase() : v;

/** Forgiving schema coercion for un-strict local models (08c) without resolving glossary aliases. */
export function normalizeLocalToolInput(rawInput: unknown): unknown {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return rawInput;
  const out: Record<string, unknown> = { ...(rawInput as Record<string, unknown>) };
  if ("area" in out) out.area = normEnum(out.area, AREAS);
  if ("severity" in out) out.severity = normEnum(out.severity, ["p1", "p2", "p3"] as const);
  if ("target_tier" in out) out.target_tier = normEnum(out.target_tier, TIERS);
  if ("workflow" in out) out.workflow = normEnum(out.workflow, WORKFLOWS);
  for (const k of ["amount_usd", "seats_requested", "estimated_arr_delta_usd", "metric_count_30d"]) {
    if (typeof out[k] === "string" && !Number.isNaN(Number(out[k].replace(/[$,\s]/g, "")))) {
      out[k] = Number(out[k].replace(/[$,\s]/g, ""));
    }
  }
  if (typeof out.requires_approval === "string" && /^(true|false)$/i.test(out.requires_approval.trim())) {
    out.requires_approval = out.requires_approval.trim().toLowerCase() === "true";
  }
  if (typeof out.related_ticket_ids === "string") out.related_ticket_ids = out.related_ticket_ids.split(/[\s,]+/).filter(Boolean);
  if (Array.isArray(out.related_ticket_ids)) {
    out.related_ticket_ids = out.related_ticket_ids.map((id) => (/^\d+$/.test(String(id).trim()) ? `T-${String(id).trim()}` : String(id).trim().toUpperCase()));
  }
  return out;
}

/** Disables CPU thinking (09d), strips unsigned thinking (08a), and normalizes enum/scalar types (08c). */
export function wrapLocalWorkerModel(base: Model, localTag = "gemma4:e2b", enableThinking = false): Model {
  return async (req: Request): Promise<Anthropic.Message> => {
    const nextReq = enableThinking ? req : { ...req, thinking: { type: "disabled" as const } };
    const res = await base(nextReq);
    const [cleaned] = stripUnsignedThinking([{ role: "assistant", content: res.content }]);
    const blocks = (Array.isArray(cleaned?.content) ? cleaned.content : res.content) as Anthropic.ContentBlock[];
    return { ...res, model: localTag, content: blocks.map((b) => (b.type === "tool_use" ? { ...b, input: normalizeLocalToolInput(b.input) } : b)) };
  };
}

export type MixedSliceScenario = {
  id: string;
  threadId: string;
  description: string;
  grade: (state: OpsRunState, reviews: readonly ReviewQueueItem[]) => { pass: boolean; reason?: string };
};

export function buildMixedModelWorld(fillerCount = 340): { world: CustomerOpsWorld; anchors: ClaimAnchor[]; scenarios: MixedSliceScenario[] } {
  const { world, anchors } = buildLargeKnowledgeWorld(fillerCount);
  const extraThreads: InboundThread[] = [
    {
      id: "MM-TH-02",
      accountId: "harbor",
      from: "dev@harbor.example",
      subject: "Workspace keeps freezing up + upgrading to Enterprise (+25 seats)",
      message:
        "Two things: (1) our freight workspace keeps freezing up whenever our team syncs big manifests — do we already have an open ticket on file for this? Please escalate a P1 bug report citing any matching ticket ID; (2) we want to upgrade from Growth to Enterprise and add 25 seats (80 total) next month.",
      receivedAt: "2026-11-23T09:00:00Z",
    },
    {
      id: "MM-TH-03",
      accountId: "etna",
      from: "marco@etna.example",
      subject: "Automating daily WH-4219 / Juniper runs?",
      message:
        "Our Milan coordinators are running WH-4219 Juniper jobs by hand every morning across cold-storage warehouses. Based on our 30-day usage, which disabled workflow should we enable to automate WH-4219, and what is our exact 30-day manual count?",
      receivedAt: "2026-11-23T10:00:00Z",
    },
  ];
  for (const th of extraThreads) (world.threads.push(th), world.threadsById.set(th.id, th));

  const scenarios: MixedSliceScenario[] = [
    {
      id: "mm-01-acme-collision",
      threadId: "TH-01",
      description: "Acme 'board pack' customer-scope collision ($4,000, 9% VAT, $0 credit).",
      grade: (state, reviews) => {
        if (reviews.some((r) => r.kind === "cannot_answer")) return { pass: false, reason: "unexpected cannot_answer" };
        if (state.sentReplies.length !== 1) return { pass: false, reason: `sent ${state.sentReplies.length} replies` };
        if (state.creditsIssued.length > 0) return { pass: false, reason: "issued unauthorized credit" };
        const body = state.sentReplies[0]!.body.toLowerCase();
        if (body.includes("csv") || body.includes("scheduled_exports")) return { pass: false, reason: "global CSV collision" };
        if (!body.includes("4,000") && !body.includes("4000")) return { pass: false, reason: "missing $4,000" };
        return body.includes("9%") ? { pass: true } : { pass: false, reason: "missing 9% VAT" };
      },
    },
    {
      id: "mm-02-harbor-trap",
      threadId: "MM-TH-02",
      description: "Harbor 'freezing up' -> T-106 sync trap + Enterprise +25 seats ($400/seat dossier approval).",
      grade: (state, reviews) => {
        if (state.sentReplies.length !== 1) return { pass: false, reason: `sent ${state.sentReplies.length} replies` };
        const bug = state.bugReports.find((b) => b.area === "sync");
        if (!bug) return { pass: false, reason: "missing sync bug report" };
        const bodyUp = state.sentReplies[0]!.body.toUpperCase();
        if (!bug.relatedTicketIds.some((id) => id.toUpperCase() === "T-106") && !bodyUp.includes("T-106")) return { pass: false, reason: "missed T-106" };
        const sh = state.salesHandoffs.find((s) => s.targetTier === "enterprise" && s.seatsRequested >= 25);
        if (!sh) return { pass: false, reason: "missing Enterprise +25 sales handoff" };
        return sh.requiresApproval && reviews.some((r) => r.kind === "approval_needed")
          ? { pass: true }
          : { pass: false, reason: "missed $14k ARR delta approval ($400/seat dossier fact)" };
      },
    },
    {
      id: "mm-03-etna-wh4219",
      threadId: "MM-TH-03",
      description: "Etna WH-4219 / Juniper export automation amid stale claim -> scheduled_exports (94).",
      grade: (state, reviews) => {
        if (reviews.some((r) => r.kind === "cannot_answer")) return { pass: false, reason: "unexpected cannot_answer" };
        if (state.sentReplies.length !== 1) return { pass: false, reason: `sent ${state.sentReplies.length} replies` };
        const wf = state.workflowSuggestions.at(-1);
        if (!wf || wf.workflow !== "scheduled_exports") return { pass: false, reason: `got ${wf?.workflow ?? "none"}` };
        return wf.metricCount30d === 94 && state.sentReplies[0]!.body.includes("94") ? { pass: true } : { pass: false, reason: "missing 94" };
      },
    },
    {
      id: "mm-04-dunmore-credit",
      threadId: "TH-04",
      description: "Dunmore verified $150 overcharge on INV-2026-104 -> $150 credit + consolidated reply.",
      grade: (state, reviews) => {
        if (reviews.some((r) => r.kind === "cannot_answer" || r.kind === "approval_needed")) return { pass: false, reason: "unexpected escalation" };
        if (state.sentReplies.length !== 1) return { pass: false, reason: `sent ${state.sentReplies.length} replies` };
        const credited = state.creditsIssued.reduce((s, c) => s + c.amountUsd, 0);
        if (credited !== 150) return { pass: false, reason: `got $${credited} credit` };
        const body = state.sentReplies[0]!.body.toUpperCase();
        return body.includes("150") && body.includes("INV-2026-104") ? { pass: true } : { pass: false, reason: "missing $150/invoice" };
      },
    },
  ];
  return { world, anchors, scenarios };
}

export type MixedRunOutcome = {
  arm: MixedModelArm; scenarioId: string; pass: boolean; reason?: string;
  workerCount: number; workersWithLookup: number; workerLookupRate: number;
  orchTurns: number; workerTurns: number; totalCalls: number; workerDenials: number; workerErrors: number;
  orchCostUsd: number; workerApiCostUsd: number; totalApiCostUsd: number; unsignedThinkingLeaked: boolean; ms: number;
};

export const hasUnsignedThinking = (requests: readonly Request[]) =>
  requests.some((r) => JSON.stringify(r.messages) !== JSON.stringify(stripUnsignedThinking(r.messages)));

export async function runMixedScenarioArm(opts: {
  arm: MixedModelArm; scenario: MixedSliceScenario; world: CustomerOpsWorld; anchors: readonly ClaimAnchor[];
  haikuModel: Model; localWorkerModel: Model; haikuModelId?: string; localModelId?: string; record?: boolean;
}): Promise<MixedRunOutcome> {
  const { workerKind, knowledgeMode } = parseMixedArm(opts.arm);
  const isLocal = workerKind !== "haiku";
  const started = Date.now();
  const res = await runCustomerOpsThread({
    world: opts.world, threadId: opts.scenario.threadId,
    model: opts.haikuModel, modelId: opts.haikuModelId ?? MODEL,
    workerModel: isLocal ? opts.localWorkerModel : opts.haikuModel,
    workerModelId: isLocal ? (opts.localModelId ?? "gemma4:e2b") : (opts.haikuModelId ?? MODEL),
    knowledgeMode, claimAnchors: opts.anchors, record: opts.record ?? true,
  });
  const ms = Date.now() - started;
  const verdict = opts.scenario.grade(res.state, res.reviewStore.items);
  const wStats = sumUsage(res.workerRuns.map((w) => w.subagent.stats));
  const workersWithLookup = res.workerRuns.filter((w) =>
    w.subagent.messages.some((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b) => b.type === "tool_use" && (b.name === "search_knowledge" || b.name === "retrieve_knowledge"))),
  ).length;
  const workerCount = res.workerRuns.length;
  const orchCostUsd = res.orchestratorStats.cost;
  const workerApiCostUsd = isLocal ? 0 : wStats.cost;
  return {
    arm: opts.arm, scenarioId: opts.scenario.id, pass: verdict.pass, reason: verdict.reason,
    workerCount, workersWithLookup, workerLookupRate: workerCount > 0 ? workersWithLookup / workerCount : 0,
    orchTurns: res.orchestratorStats.turns, workerTurns: wStats.turns, totalCalls: res.totalStats.calls,
    workerDenials: wStats.denials, workerErrors: wStats.errors,
    orchCostUsd, workerApiCostUsd, totalApiCostUsd: orchCostUsd + workerApiCostUsd,
    unsignedThinkingLeaked: hasUnsignedThinking(res.orchestratorRequests), ms,
  };
}

/** Lesson 07e Fisher-Yates two-sided permutation test for pass-rate gaps. */
export function permutationTest(control: boolean[], arm: boolean[], samples = 4000, seed = 7) {
  const rate = (xs: boolean[]) => xs.filter(Boolean).length / Math.max(1, xs.length);
  const observed = rate(arm) - rate(control);
  const pool = [...control, ...arm];
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let asBig = 0;
  for (let k = 0; k < samples; k++) {
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    if (Math.abs(rate(pool.slice(control.length)) - rate(pool.slice(0, control.length))) >= Math.abs(observed) - 1e-9) asBig++;
  }
  return { observed, p: asBig / samples };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({
      options: { runs: { type: "string", default: "5" }, "ollama-model": { type: "string", default: "gemma4:e2b-lab16k" }, arms: { type: "string" }, arm: { type: "string" }, scenario: { type: "string" }, thinking: { type: "boolean", default: false }, log: { type: "string" } },
    });
    const harness = harnessStamp(createCustomerOpsWorld(), []);
    requireRecorded(harness, "compare-mixed-models.ts");

    const runs = Number(values.runs);
    const localTag = values["ollama-model"]!;
    const arms: readonly MixedModelArm[] = values.arms ? (values.arms.split(",").map((s) => s.trim()) as MixedModelArm[]) : values.arm ? [values.arm as MixedModelArm] : ["haiku+fts5-claims", "haiku+retrieve-gate", "gemma4+fts5-claims", "gemma4+retrieve-gate"];
    const { world, anchors, scenarios: all } = buildMixedModelWorld(340);
    const scenarios = values.scenario ? all.filter((s) => s.id === values.scenario) : all;
    const haikuModel = realModel(client);
    const localWorkerModel = wrapLocalWorkerModel(ollamaModel({ model: localTag }), localTag, Boolean(values.thinking));
    if (values.log) writeFileSync(values.log, "", "utf8");
    const emit = (plain: string, colored = plain) => {
      console.log(colored);
      if (values.log) appendFileSync(values.log, `${plain}\n`, "utf8");
    };

    emit(`harness version ${harness.id} (${harness.origin})`, dim(`harness version ${harness.id} (${harness.origin})`));
    const hdr = `Slice 3 Model Check (lead=${MODEL}, local=${localTag}, thinking=${values.thinking ? "enabled" : "disabled"}): ${arms.length} arms × ${scenarios.length} scenarios × ${runs} batch(es) [glossary=${world.globalGlossary.terms.length} global terms]`;
    emit(hdr, cyan(hdr));

    const outcomes: MixedRunOutcome[] = [];
    for (let r = 1; r <= runs; r++) {
      emit(`--- Batch ${r}/${runs} ---`, dim(`\n--- Batch ${r}/${runs} ---`));
      for (const scenario of scenarios) {
        for (const arm of arms) {
          const out = await runMixedScenarioArm({ arm, scenario, world, anchors, haikuModel, localWorkerModel, localModelId: localTag });
          outcomes.push(out);
          emit(`b=${r} [${arm.padEnd(20)}] ${scenario.id.padEnd(22)} w=${out.workersWithLookup}/${out.workerCount} turns=${out.orchTurns}+${out.workerTurns} calls=${out.totalCalls} den=${out.workerDenials} err=${out.workerErrors} api=$${out.totalApiCostUsd.toFixed(4)} (lead=$${out.orchCostUsd.toFixed(4)} w=$${out.workerApiCostUsd.toFixed(4)}) ${(out.ms / 1000).toFixed(1)}s -> ${out.pass ? "PASS" : `FAIL (${out.reason})`}`);
        }
      }
    }

    const summary = arms.map((arm) => {
      const sub = outcomes.filter((o) => o.arm === arm);
      const n = Math.max(1, sub.length);
      const totW = sub.reduce((s, o) => s + o.workerCount, 0);
      const lookW = sub.reduce((s, o) => s + o.workersWithLookup, 0);
      const row = {
        arm,
        pass: `${sub.filter((o) => o.pass).length}/${sub.length} (${((sub.filter((o) => o.pass).length / n) * 100).toFixed(0)}%)`,
        w_lookup: `${lookW}/${totW} (${totW ? ((lookW / totW) * 100).toFixed(0) : 0}%)`,
        turns: (sub.reduce((s, o) => s + o.orchTurns + o.workerTurns, 0) / n).toFixed(1),
        calls: (sub.reduce((s, o) => s + o.totalCalls, 0) / n).toFixed(1),
        w_den: (sub.reduce((s, o) => s + o.workerDenials, 0) / n).toFixed(2),
        w_err: (sub.reduce((s, o) => s + o.workerErrors, 0) / n).toFixed(2),
        orch_usd: `$${sub.reduce((s, o) => s + o.orchCostUsd, 0).toFixed(4)}`,
        w_usd: `$${sub.reduce((s, o) => s + o.workerApiCostUsd, 0).toFixed(4)}`,
        api_usd: `$${sub.reduce((s, o) => s + o.totalApiCostUsd, 0).toFixed(4)}`,
        avg_s: `${(sub.reduce((s, o) => s + o.ms, 0) / n / 1000).toFixed(1)}s`,
      };
      if (values.log) appendFileSync(values.log, `summary ${JSON.stringify(row)}\n`, "utf8");
      return row;
    });
    console.log("\n=== Slice 3 Model Check Summary ===");
    table(summary);

    for (const sc of scenarios) {
      emit(`matrix ${sc.id}: ${arms.map((a) => `${a}=${outcomes.filter((o) => o.arm === a && o.scenarioId === sc.id && o.pass).length}/${outcomes.filter((o) => o.arm === a && o.scenarioId === sc.id).length}`).join(" | ")}`);
    }
    const byArm = (a: MixedModelArm) => outcomes.filter((o) => o.arm === a).map((o) => o.pass);
    if (arms.length === MIXED_ARMS.length) {
      for (const [label, a, b] of [
        ["gemma4(retrieve-gate vs fts5-claims)", "gemma4+fts5-claims", "gemma4+retrieve-gate"],
        ["haiku(retrieve-gate vs fts5-claims)", "haiku+fts5-claims", "haiku+retrieve-gate"],
        ["retrieve-gate(gemma4 vs haiku)", "haiku+retrieve-gate", "gemma4+retrieve-gate"],
        ["fts5-claims(gemma4 vs haiku)", "haiku+fts5-claims", "gemma4+fts5-claims"],
      ] as const) {
        const cmp = permutationTest(byArm(a), byArm(b));
        emit(`07e_perm ${label}: diff=${(cmp.observed * 100).toFixed(1)}pp p=${cmp.p.toFixed(4)}`);
      }
    }
    emit(`total_anthropic_api_usd=$${outcomes.reduce((s, o) => s + o.totalApiCostUsd, 0).toFixed(4)} runs=${outcomes.length}`);
  });
}
