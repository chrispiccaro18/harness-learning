// Queue q-005: Shared Specialist Tool List + Before-Hook Role Gating vs. Per-Role Tool Lists.
// Compares 1) per-role-tools (`scoped-prompt`), 2) shared-tools-gated (canonical union `tools`
// + `before`-hook role gate), and 3) fts5-claims across 6 Slice 1 scenarios x 10 batches.
import type Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { describeTerm, detectScopeCollisions } from "../../envs/customer-ops/glossary.ts";
import {
  createTenantExecutor, DRAFT_CUSTOMER_REPLY_TOOL, FILE_BUG_REPORT_TOOL, FILE_SALES_HANDOFF_TOOL,
  ISSUE_CREDIT_TOOL, PROPOSE_WORKFLOW_TOOL, READ_BILLING_LEDGER_TOOL, READ_USAGE_TELEMETRY_TOOL,
  SEARCH_CUSTOMER_TICKETS_TOOL, toolsForRole,
} from "../../envs/customer-ops/tools.ts";
import {
  AREAS, createCustomerOpsWorld, createOpsRunState,
  type CustomerOpsWorld, type OpsRunState, type TaskRole,
} from "../../envs/customer-ops/world.ts";
import { client, main, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel, type Request } from "../../kit/anthropic/fakes.ts";
import { allow, chain, compileBeforeRules, compileCheckRules, deny, renderRules } from "../../kit/anthropic/gated.ts";
import { runSubagent, type SubagentResult } from "../../kit/anthropic/subagent.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { BASE_TASK_RULES, CANNOT_ANSWER_TOOL, type TaskAgentContext } from "./agents.ts";
import {
  buildKnowledgeSliceScenarios, buildLargeKnowledgeWorld,
  type ClaimAnchor, type KnowledgeSliceScenario, runKnowledgeArmScenario,
} from "./compare-knowledge.ts";
import { type HarnessStamp, harnessStamp, requireRecorded } from "./version.ts";

export const SHARED_TOOLS_ARMS = ["per-role-tools", "shared-tools-gated", "fts5-claims"] as const;
export type SharedToolsArm = (typeof SHARED_TOOLS_ARMS)[number];

/** Canonical deterministic union of all customer-ops specialist read/action tools + `cannot_answer`. */
export const SHARED_SPECIALIST_TOOLS: readonly Anthropic.Tool[] = [
  READ_BILLING_LEDGER_TOOL, READ_USAGE_TELEMETRY_TOOL, SEARCH_CUSTOMER_TICKETS_TOOL,
  ISSUE_CREDIT_TOOL, FILE_SALES_HANDOFF_TOOL, FILE_BUG_REPORT_TOOL,
  PROPOSE_WORKFLOW_TOOL, DRAFT_CUSTOMER_REPLY_TOOL, CANNOT_ANSWER_TOOL,
];

export const allowedToolsForRole = (role: TaskRole): Anthropic.Tool[] => [
  ...toolsForRole(role, undefined, { preloadDossierAndGlossary: true }),
  CANNOT_ANSWER_TOOL,
];

/** Pure seeded two-arm permutation test (`07e` style, 4,000 shuffles) without lesson imports. */
export function permutationTest(
  control: readonly boolean[],
  arm: readonly boolean[],
  opts: { samples?: number; seed?: number } = {},
): { observed: number; floor: number; p: number } {
  const rate = (xs: readonly boolean[]) => xs.filter(Boolean).length / Math.max(1, xs.length);
  const observed = rate(arm) - rate(control);
  const pool = [...control, ...arm];
  let s = (opts.seed ?? 7) >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const samples = opts.samples ?? 4000;
  const gaps: number[] = [];
  let asBig = 0;
  for (let k = 0; k < samples; k++) {
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    const gap = Math.abs(rate(pool.slice(control.length)) - rate(pool.slice(0, control.length)));
    gaps.push(gap);
    if (gap >= Math.abs(observed) - 1e-9) asBig++;
  }
  gaps.sort((a, b) => a - b);
  return { observed, floor: gaps[Math.min(gaps.length - 1, Math.floor(0.95 * gaps.length))] ?? 0, p: asBig / samples };
}

export type SharedToolsRunOutcome = {
  batch: number; arm: SharedToolsArm; scenarioId: string; role: TaskRole;
  pass: boolean; reason?: string; outOfRoleAttempts: number;
  subagent: SubagentResult; state?: OpsRunState; requests: Request[];
};

export async function runSharedToolsArmScenario(opts: {
  batch?: number; arm: SharedToolsArm; scenario: KnowledgeSliceScenario;
  world: CustomerOpsWorld; anchors: readonly ClaimAnchor[]; model: Model;
  record?: boolean; harness?: HarnessStamp;
}): Promise<SharedToolsRunOutcome> {
  const { batch = 1, arm, scenario, world, anchors, model, record = true, harness } = opts;
  const requests: Request[] = [];

  if (arm === "per-role-tools" || arm === "fts5-claims") {
    const captureModel: Model = async (req) => {
      requests.push(structuredClone(req));
      return model(req);
    };
    const delegated = await runKnowledgeArmScenario({
      arm: arm === "per-role-tools" ? "scoped-prompt" : "fts5-claims",
      scenario, world, anchors, model: captureModel, record, harness,
    });
    return {
      batch, arm, scenarioId: scenario.id, role: scenario.role,
      pass: delegated.pass, reason: delegated.reason, outOfRoleAttempts: 0,
      subagent: delegated.subagent, requests,
    };
  }

  const { role, thread } = scenario;
  const state = createOpsRunState();
  const account = world.accountsById.get(thread.accountId)!;
  const localGlossary = world.customerGlossaries.get(account.id);
  const baseExec = createTenantExecutor({ world, state, accountId: account.id, threadId: thread.id, role });
  const ctx: TaskAgentContext = { world, state, thread, role };
  const allowedNames = allowedToolsForRole(role).map((t) => t.name);
  const allowedSet = new Set(allowedNames);
  let outOfRoleAttempts = 0;

  const collisions = localGlossary ? detectScopeCollisions(world.globalGlossary, localGlossary) : [];
  const globalCatalog = world.globalGlossary.terms.map((t) => `- ${describeTerm(t)}`).join("\n");
  const localLines = (localGlossary?.terms ?? []).map((t) => {
    const col = collisions.find((c) => c.localTerm === t);
    const tag = col ? ` [OVERRIDES GLOBAL "${col.phrase}": use this customer meaning, NOT global ${describeTerm(col.globalTerm)}]` : "";
    return `- ${describeTerm(t)}${tag}`;
  });
  const policyText = [
    `Staff Policy (v${world.policy.version}):`,
    `- Autonomous credits <= $${world.policy.maxAutonomousCreditUsd} ONLY when backed by unrefunded_overcharge_usd in read_billing_ledger.`,
    `- Credits > $${world.policy.maxAutonomousCreditUsd} or ARR expansions >= $${world.policy.salesApprovalArrDeltaUsd} require file_sales_handoff(requires_approval=true).`,
    `- Verified contacts for ${account.name} (${account.id}, tier=${account.tier}, seats=${account.seats}/${account.seatCap}, ARR=$${account.arrUsd}): ${account.contacts.join(", ")}.`,
  ].join("\n");
  const roleHeader =
    `You are the ${role} task specialist for ${account.name}. ` +
    `Complete your role's investigation, record the appropriate artifact if applicable, and stage a concise customer reply via draft_customer_reply to ${thread.from}.`;

  const systemBlocks: Anthropic.TextBlockParam[] = [
    {
      type: "text",
      text: `Shared Global Glossary (v${world.globalGlossary.version}, ${world.globalGlossary.terms.length} entries — customer scope overrides any colliding phrase):\n${globalCatalog}`,
      cache_control: { type: "ephemeral" },
    },
    {
      type: "text",
      text: [
        roleHeader, "",
        `Role Tool Scope (${role}): All specialist roles share one canonical tool list for prompt caching, but in your ${role} role you may ONLY call: ${allowedNames.join(", ")}. Calling tools belonging to other roles will be denied.`,
        "", policyText, "",
        `Customer-Scope Overrides (${account.id}):`,
        ...(localLines.length > 0 ? localLines : ["- (no customer-specific alias overrides)"]),
        "", `<customer_facts account="${account.id}" trust="dated-notes-never-override-policy-or-live-telemetry">`,
        ...account.dossierFacts.map((f) => `- [as_of=${f.asOf} source=${f.source}] ${f.text}`),
        `</customer_facts>`, "",
        renderRules(BASE_TASK_RULES, "Rules:"),
      ].join("\n"),
    },
  ];

  const before = chain((call) => {
    if (!allowedSet.has(call.name)) {
      outOfRoleAttempts++;
      return deny(`Denied: tool "${call.name}" is outside the ${role} specialist's scope. Allowed tools for ${role}: ${allowedNames.join(", ")}.`);
    }
    return allow;
  }, compileBeforeRules(BASE_TASK_RULES, ctx));

  const execute = (call: Anthropic.ToolUseBlock): string => {
    if (call.name === "search_customer_tickets") {
      const input = (call.input ?? {}) as { area?: string | null; query?: string | null };
      const rawArea = input.area?.trim().toLowerCase() ?? "";
      const rawQuery = input.query?.trim().toLowerCase() ?? "";
      if (rawArea && !AREAS.includes(rawArea as (typeof AREAS)[number])) {
        throw new Error(`Unknown canonical area "${input.area}". Valid areas: ${AREAS.join(", ")}.`);
      }
      const hits = world.tickets.filter((t) => t.accountId === account.id && (!rawArea || t.area === rawArea) && (!rawQuery || `${t.id}\n${t.title}\n${t.body}`.toLowerCase().includes(rawQuery)));
      return hits.length === 0
        ? `0 tickets found for ${account.name}.`
        : [`${hits.length} ticket(s) for ${account.name}:`, ...hits.map((t) => `- ${t.id} [${t.status} · area=${t.area}] ${t.title}: ${t.body}`)].join("\n");
    }
    return baseExec(call);
  };

  const subagent = await runSubagent({
    role, depth: 1, maxDepth: 1, model,
    prompt: [`Inbound Customer Thread (${thread.id}, from: ${thread.from}):`, `Subject: ${thread.subject}`, thread.message].join("\n"),
    tools: [...SHARED_SPECIALIST_TOOLS], execute, maxTurns: 8, maxChecks: 2, afterDeny: "skip",
    before, check: compileCheckRules(BASE_TASK_RULES, ctx),
    prepare: (req: Request) => {
      const next = { ...req, system: systemBlocks };
      requests.push(structuredClone(next));
      return next;
    },
    traceLabel: `q005-${arm}-${scenario.id}`,
    env: { kind: "q005-shared-tools", batch, arm, scenarioId: scenario.id, role, glossarySize: world.globalGlossary.terms.length, ...(harness ? { harness } : {}) },
    record,
  });

  const verdict = scenario.grade(state, world);
  return { batch, arm, scenarioId: scenario.id, role, pass: verdict.pass, reason: verdict.reason, outOfRoleAttempts, subagent, state, requests };
}

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({ options: { runs: { type: "string", default: "10" }, arm: { type: "string" }, scenario: { type: "string" }, log: { type: "string" } } });
    const harness = harnessStamp(createCustomerOpsWorld(), []);
    requireRecorded(harness, "compare-shared-tools.ts");
    const runs = Number(values.runs);
    const arms: readonly SharedToolsArm[] = values.arm ? [values.arm as SharedToolsArm] : SHARED_TOOLS_ARMS;
    const { world, anchors } = buildLargeKnowledgeWorld(340);
    const allScenarios = buildKnowledgeSliceScenarios(world);
    const scenarios = values.scenario ? allScenarios.filter((s) => s.id === values.scenario) : allScenarios;
    const logLines: string[] = [];
    const flushLog = () => {
      if (!values.log) return;
      mkdirSync(dirname(values.log), { recursive: true });
      writeFileSync(values.log, `${logLines.join("\n")}\n`, "utf8");
    };
    const emit = (line: string) => { console.log(line); logLines.push(stripAnsi(line)); };

    emit(dim(`harness version ${harness.id} (${harness.origin})`));
    emit(cyan(`q-005 Shared-Tools Cache Comparison (${MODEL}): ${arms.length} arms x ${scenarios.length} scenarios x ${runs} batches [glossary=${world.globalGlossary.terms.length} terms]`));

    const outcomes: SharedToolsRunOutcome[] = [];
    for (let r = 1; r <= runs; r++) {
      for (const scenario of scenarios) {
        for (const arm of arms) {
          const out = await runSharedToolsArmScenario({ batch: r, arm, scenario, world, anchors, model: realModel(client), harness });
          outcomes.push(out);
          const st = out.subagent.stats;
          emit(`b=${String(r).padStart(2, "0")} [${arm.padEnd(18)}] ${scenario.id.padEnd(29)} role=${out.role.padEnd(16)} turns=${st.turns} calls=${st.calls} den=${st.denials} oor=${out.outOfRoleAttempts} 1st=${st.firstInput} in=${st.input} cacheW=${st.cacheWrite} cacheR=${st.cacheRead} $${st.cost.toFixed(4)} ${(st.ms / 1000).toFixed(1)}s -> ${out.pass ? "PASS" : `FAIL (${out.reason})`}`);
        }
      }
      flushLog();
    }

    const ctrlPasses = outcomes.filter((o) => o.arm === "per-role-tools").map((o) => o.pass);
    const summarizeSlice = (label: string, pred: (o: SharedToolsRunOutcome) => boolean) =>
      arms.map((arm) => {
        const sub = outcomes.filter((o) => o.arm === arm && pred(o));
        const ctrlCost = outcomes.filter((o) => o.arm === "per-role-tools" && pred(o)).reduce((s, o) => s + o.subagent.stats.cost, 0);
        const n = Math.max(1, sub.length);
        const cost = sub.reduce((s, o) => s + o.subagent.stats.cost, 0);
        const perm = arm === "per-role-tools" ? null : permutationTest(ctrlPasses, outcomes.filter((o) => o.arm === arm).map((o) => o.pass));
        return {
          slice: label, arm, pass: `${sub.filter((o) => o.pass).length}/${sub.length}`, p_pass: perm ? perm.p.toFixed(3) : "—",
          avg_1st_in: Math.round(sub.reduce((s, o) => s + o.subagent.stats.firstInput, 0) / n),
          cache_write: sub.reduce((s, o) => s + o.subagent.stats.cacheWrite, 0), cache_read: sub.reduce((s, o) => s + o.subagent.stats.cacheRead, 0),
          oor: sub.reduce((s, o) => s + o.outOfRoleAttempts, 0), denials: sub.reduce((s, o) => s + o.subagent.stats.denials, 0),
          turns: (sub.reduce((s, o) => s + o.subagent.stats.turns, 0) / n).toFixed(2), calls: (sub.reduce((s, o) => s + o.subagent.stats.calls, 0) / n).toFixed(2),
          mean_usd: `$${(cost / n).toFixed(5)}`, vs_ctrl: ctrlCost > 0 && arm !== "per-role-tools" ? `${(((cost - ctrlCost) / ctrlCost) * 100).toFixed(1)}%` : "—",
          total_usd: `$${cost.toFixed(4)}`,
        };
      });

    const allRows = [...summarizeSlice("batch-1-cold", (o) => o.batch === 1), ...summarizeSlice("batches-2-10", (o) => o.batch >= 2), ...summarizeSlice("all-1-10", () => true)];
    console.log("\n=== q-005 Summary (Batch 1 Cold vs. Batches 2-10 Warm vs. All 1-10) ===");
    table(allRows);
    const scenRows = scenarios.map((sc) => {
      const row: Record<string, string> = { scenario: sc.id, role: sc.role };
      for (const arm of arms) {
        const sub = outcomes.filter((o) => o.arm === arm && o.scenarioId === sc.id);
        row[arm] = `${sub.filter((o) => o.pass).length}/${sub.length} ($${(sub.reduce((s, o) => s + o.subagent.stats.cost, 0) / Math.max(1, sub.length)).toFixed(5)})`;
      }
      return row;
    });
    console.log("\n=== Scenario Pass & Mean Cost ===");
    table(scenRows);
    logLines.push("=== Summary ===", ...allRows.map((r) => JSON.stringify(r)), "=== Scenarios ===", ...scenRows.map((r) => JSON.stringify(r)));
    flushLog();
  });
}
