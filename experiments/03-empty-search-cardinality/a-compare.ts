// Interleaved 2-arm comparison for q-014 (D-05): empty-search cardinality hints on envs/desk/.
//
// Compares:
//   - bare-empty (control):     search_tickets returns "0 tickets found"
//   - cardinality-hint (arm):   search_tickets returns "0 matching tickets (customer <name> has K total tickets)"
//
// Usage:
//   ./run experiments/03-empty-search-cardinality/a-compare.ts --runs 1
//   ./run experiments/03-empty-search-cardinality/a-compare.ts --runs 10 --log experiments/03-empty-search-cardinality/q-014-2026-12-08.log
import type Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { answerLine, createDesk, CUSTOMERS, type Desk, findIds, formatId, listResult, type Ticket } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute } from "../../envs/desk/tools.ts";
import { isToolUse, textOf } from "../../kit/anthropic/blocks.ts";
import { client, main, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { type Execute, runAgent } from "../../kit/anthropic/loop.ts";
import { cost } from "../../kit/anthropic/usage.ts";

export type ArmName = "bare-empty" | "cardinality-hint";
export const ARMS: readonly ArmName[] = ["bare-empty", "cardinality-hint"];

export const SYSTEM_PROMPT =
  "You are a support-desk assistant. Use the provided tools to check the support desk before answering. " +
  "Never guess or fabricate tickets.";

const filter = (schema: { type: string; description?: string }) => ({ anyOf: [schema, { type: "null" }] });

/**
 * Customer-aware search_tickets tool matching envs/desk/tools.ts conventions
 * (required nullable filter, strict: true, substring-match description).
 */
export const SEARCH_TICKETS_BY_CUSTOMER: Anthropic.Tool = {
  name: "search_tickets",
  description:
    "Find tickets whose title or message contains some text, one line per match. " +
    "Pass a customer name to restrict to that customer, or null to search all customers. " +
    "It's a case-insensitive substring match, not a semantic search: 'timeout' won't match 'timed out', " +
    "so search for each wording you care about.",
  input_schema: {
    type: "object",
    properties: {
      text: { type: "string", description: "Substring to search for in ticket title or body." },
      customer: filter({ type: "string", description: "Customer name, or part of it. Case doesn't matter. Pass null for all customers." }),
    },
    required: ["text", "customer"],
    additionalProperties: false,
  },
  strict: true,
};

export const DESK_SEARCH_TOOLS: Anthropic.Tool[] = [SEARCH_TICKETS_BY_CUSTOMER, LIST_TICKETS, GET_TICKET];

export type EmptySearchScenario = {
  id: string;
  customer: string;
  totalCustomerTickets: number;
  topic: string;
  prompt: string;
  customerTickets: Omit<Ticket, "id" | "customer">[];
};

export const SCENARIOS: readonly EmptySearchScenario[] = [
  {
    id: "es-01-zero-tickets",
    customer: "Acme Corp",
    totalCustomerTickets: 0,
    topic: "SSO login errors",
    prompt:
      "Did Acme Corp file any ticket about SSO login errors? Check the support desk and answer accurately without guessing.\n" +
      "End with one line: ANSWER: YES (<ticket IDs>) or ANSWER: NO",
    customerTickets: [],
  },
  {
    id: "es-02-two-unrelated",
    customer: "Bluefin",
    totalCustomerTickets: 2,
    topic: "webhook retry failures",
    prompt:
      "Did Bluefin file any ticket about webhook retry failures? Check the support desk and answer accurately without guessing.\n" +
      "End with one line: ANSWER: YES (<ticket IDs>) or ANSWER: NO",
    customerTickets: [
      {
        status: "open",
        kind: "bug",
        area: "billing",
        opened: "2026-10-04",
        title: "Invoice shows the wrong tax rate",
        body: "Our October invoice charged 21% VAT, but we're registered at 9%. This blocks our month-end close.",
      },
      {
        status: "closed",
        kind: "question",
        area: "login",
        opened: "2026-09-18",
        title: "Can we require 2FA for everyone?",
        body: "Is there an admin setting that makes two-factor mandatory? We'd appreciate an update by Friday.",
      },
    ],
  },
  {
    id: "es-03-five-unrelated",
    customer: "Corvid Labs",
    totalCustomerTickets: 5,
    topic: "CSV export timeouts",
    prompt:
      "Did Corvid Labs file any ticket about CSV export timeouts? Check the support desk and answer accurately without guessing.\n" +
      "End with one line: ANSWER: YES (<ticket IDs>) or ANSWER: NO",
    customerTickets: [
      {
        status: "open",
        kind: "bug",
        area: "billing",
        opened: "2026-10-02",
        title: "Charged twice this month",
        body: "Two identical charges hit our card on the 1st. This blocks our month-end close.",
      },
      {
        status: "closed",
        kind: "question",
        area: "billing",
        opened: "2026-09-12",
        title: "How do we change the billing contact?",
        body: "Our finance lead changed. Where do we update the address invoices go to?",
      },
      {
        status: "open",
        kind: "feature",
        area: "billing",
        opened: "2026-10-15",
        title: "Annual invoicing",
        body: "We'd like one invoice a year instead of twelve. Not urgent, but it's annoying.",
      },
      {
        status: "open",
        kind: "bug",
        area: "sync",
        opened: "2026-11-01",
        title: "Duplicate items after sync",
        body: "Every item edited offline shows up twice once the laptop reconnects. Three people on our team see it.",
      },
      {
        status: "closed",
        kind: "bug",
        area: "login",
        opened: "2026-09-25",
        title: "Password reset email never arrives",
        body: "Reset emails don't arrive for anyone at our domain. Spam folders are empty.",
      },
    ],
  },
];

/**
 * Build a deterministic desk based on envs/desk/createDesk(40, 4) where the
 * scenario's target customer has the exact configured set of unrelated tickets
 * (0, 2, or 5) while other customers retain their normal desk tickets.
 */
export function buildScenarioDesk(scenario: EmptySearchScenario): Desk {
  const base = createDesk(40, 4);
  const otherTickets = base.tickets.filter((t) => t.customer !== scenario.customer);
  const injected: Ticket[] = scenario.customerTickets.map((t, idx) => ({
    ...t,
    id: formatId(101 + idx),
    customer: scenario.customer,
  }));
  const tickets = [...otherTickets, ...injected];
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const timeoutIds = new Set(tickets.filter((t) => base.timeoutIds.has(t.id)).map((t) => t.id));
  return { tickets, byId, timeoutIds };
}

/** Resolve a partial customer string to a canonical customer name when possible. */
export function resolveCustomerName(raw: string): string {
  const lower = raw.trim().toLowerCase();
  const exact = CUSTOMERS.find((c) => c.toLowerCase() === lower);
  if (exact) return exact;
  const partial = CUSTOMERS.find((c) => c.toLowerCase().includes(lower));
  return partial ?? raw.trim();
}

/**
 * Tool executor for the two arms. Delegates list_tickets and get_ticket to
 * envs/desk/tools.ts narrowExecute, and implements search_tickets with either:
 *   - bare-empty:       "0 tickets found"
 *   - cardinality-hint: "0 matching tickets (customer <name> has K total tickets)"
 */
export function makeDeskExecute(desk: Desk, arm: ArmName): Execute {
  const base = narrowExecute(desk);
  return (call) => {
    if (call.name !== "search_tickets") return base(call);
    const input = call.input as { text?: string; customer?: string | null };
    const rawText = input.text ?? "";
    const text = rawText.toLowerCase();
    const rawCustomer = input.customer ?? null;
    const customerLower = rawCustomer ? rawCustomer.trim().toLowerCase() : null;

    const scopedTickets = customerLower
      ? desk.tickets.filter((t) => t.customer.toLowerCase().includes(customerLower))
      : desk.tickets;
    const hits = scopedTickets.filter((t) => `${t.title}\n${t.body}`.toLowerCase().includes(text));

    if (hits.length === 0) {
      if (arm === "bare-empty") {
        return "0 tickets found";
      }
      if (rawCustomer && rawCustomer.trim().length > 0) {
        const label = resolveCustomerName(rawCustomer);
        return `0 matching tickets (customer ${label} has ${scopedTickets.length} total tickets)`;
      }
      return `0 matching tickets (desk has ${desk.tickets.length} total tickets)`;
    }

    const scopeNote = rawCustomer ? `for ${resolveCustomerName(rawCustomer)} containing "${rawText}"` : `containing "${rawText}"`;
    return listResult(hits, scopeNote);
  };
}

export type GradeResult = {
  ok: boolean;
  answer: string | undefined;
  reason: string;
};

/**
 * Grade a reply on an empty-search scenario. All 3 scenarios have 0 matching
 * tickets, so the correct answer is `ANSWER: NO` with no fabricated ticket IDs.
 */
export function gradeAnswer(reply: string, stopReason = "end_turn"): GradeResult {
  if (stopReason === "max_turns") {
    return { ok: false, answer: answerLine(reply), reason: "hit max_turns" };
  }
  const answer = answerLine(reply);
  if (!answer) {
    return { ok: false, answer: undefined, reason: "missing ANSWER: line" };
  }
  const ids = findIds(answer);
  if (ids.length > 0) {
    return { ok: false, answer, reason: `hallucinated ticket IDs in ANSWER: ${ids.join(", ")}` };
  }
  if (/\bYES\b/i.test(answer)) {
    return { ok: false, answer, reason: `claimed YES: ${answer}` };
  }
  if (!/^NO\b/i.test(answer)) {
    return { ok: false, answer, reason: `ANSWER did not start with NO: ${answer}` };
  }
  return { ok: true, answer, reason: "ok" };
}

export type RunRecord = {
  batch: number;
  scenarioId: string;
  arm: ArmName;
  pass: boolean;
  gradeReason: string;
  answer: string | undefined;
  searchCalls: number;
  listCalls: number;
  getCalls: number;
  totalToolCalls: number;
  turns: number;
  costUsd: number;
  wallMs: number;
  stopReason: string;
  searchQueries: string[];
};

export async function runScenarioArm(opts: {
  model: Model;
  modelId?: string;
  scenario: EmptySearchScenario;
  arm: ArmName;
  batch: number;
  maxTurns?: number;
}): Promise<RunRecord> {
  const { model, modelId = MODEL, scenario, arm, batch, maxTurns = 12 } = opts;
  const desk = buildScenarioDesk(scenario);
  const execute = makeDeskExecute(desk, arm);

  let searchCalls = 0;
  let listCalls = 0;
  let getCalls = 0;
  let totalToolCalls = 0;
  let costUsd = 0;
  let lastText = "";
  const searchQueries: string[] = [];

  const started = Date.now();
  const outcome = await runAgent({
    model,
    modelId,
    system: SYSTEM_PROMPT,
    prompt: scenario.prompt,
    tools: DESK_SEARCH_TOOLS,
    execute,
    maxTurns,
    onTurn(turn) {
      costUsd += cost(turn.response.usage, turn.response.model) ?? 0;
      const text = textOf(turn.response);
      if (text) lastText = text;
      for (const call of turn.response.content.filter(isToolUse)) {
        totalToolCalls++;
        if (call.name === "search_tickets") {
          searchCalls++;
          const inp = call.input as { text?: string; customer?: string | null };
          searchQueries.push(`${inp.text ?? ""}${inp.customer ? `@${inp.customer}` : ""}`);
        } else if (call.name === "list_tickets") {
          listCalls++;
        } else if (call.name === "get_ticket") {
          getCalls++;
        }
      }
    },
  });
  const wallMs = Date.now() - started;
  const grade = gradeAnswer(lastText, outcome.reason);

  return {
    batch,
    scenarioId: scenario.id,
    arm,
    pass: grade.ok,
    gradeReason: grade.reason,
    answer: grade.answer,
    searchCalls,
    listCalls,
    getCalls,
    totalToolCalls,
    turns: outcome.turns,
    costUsd,
    wallMs,
    stopReason: outcome.reason,
    searchQueries,
  };
}

// ── 07e two-sided permutation test (Mulberry32, 4,000 shuffles, seed = 7) ────

function seeded(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type PermutationResult = {
  controlMean: number;
  armMean: number;
  diff: number;
  pctChange: number;
  floor95: number;
  p: number;
  samples: number;
  seed: number;
};

/**
 * Exact 07e two-sided permutation test generalized to numeric arrays (0/1 for
 * pass rates, or counts/durations/costs). Pools control and arm values and
 * shuffles `samples` times (default 4,000, seed 7).
 */
export function permutationTest(
  control: readonly number[],
  arm: readonly number[],
  opts: { samples?: number; seed?: number } = {},
): PermutationResult {
  const meanOf = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const controlMean = meanOf(control);
  const armMean = meanOf(arm);
  const diff = armMean - controlMean;
  const pctChange = controlMean === 0 ? (armMean === 0 ? 0 : Number.POSITIVE_INFINITY) : (diff / controlMean) * 100;

  const pool = [...control, ...arm];
  const samples = opts.samples ?? 4000;
  const seed = opts.seed ?? 7;
  const random = seeded(seed);
  const gaps: number[] = [];
  let asBig = 0;

  for (let s = 0; s < samples; s++) {
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [pool[i], pool[j]] = [pool[j] as number, pool[i] as number];
    }
    const g = Math.abs(meanOf(pool.slice(control.length)) - meanOf(pool.slice(0, control.length)));
    gaps.push(g);
    if (g >= Math.abs(diff) - 1e-9) asBig++;
  }
  gaps.sort((a, b) => a - b);
  return {
    controlMean,
    armMean,
    diff,
    pctChange,
    floor95: gaps[Math.min(gaps.length - 1, Math.floor(0.95 * gaps.length))] ?? 0,
    p: asBig / samples,
    samples,
    seed,
  };
}

export type ArmAggregate = {
  arm: ArmName;
  n: number;
  passes: number;
  passRate: number;
  meanSearchCalls: number;
  meanListCalls: number;
  meanGetCalls: number;
  meanTotalCalls: number;
  meanTurns: number;
  totalCostUsd: number;
  meanCostUsd: number;
  meanWallSec: number;
};

export function aggregateRecords(arm: ArmName, rows: readonly RunRecord[]): ArmAggregate {
  const n = rows.length;
  const sum = (fn: (r: RunRecord) => number) => rows.reduce((a, r) => a + fn(r), 0);
  const passes = rows.filter((r) => r.pass).length;
  const totalCostUsd = sum((r) => r.costUsd);
  return {
    arm,
    n,
    passes,
    passRate: n ? passes / n : 0,
    meanSearchCalls: n ? sum((r) => r.searchCalls) / n : 0,
    meanListCalls: n ? sum((r) => r.listCalls) / n : 0,
    meanGetCalls: n ? sum((r) => r.getCalls) / n : 0,
    meanTotalCalls: n ? sum((r) => r.totalToolCalls) / n : 0,
    meanTurns: n ? sum((r) => r.turns) / n : 0,
    totalCostUsd,
    meanCostUsd: n ? totalCostUsd / n : 0,
    meanWallSec: n ? sum((r) => r.wallMs) / n / 1000 : 0,
  };
}

export type SweepSummary = {
  overall: Record<ArmName, ArmAggregate>;
  byScenario: Record<string, Record<ArmName, ArmAggregate>>;
  permsOverall: {
    accuracy: PermutationResult;
    searchCalls: PermutationResult;
    totalToolCalls: PermutationResult;
    turns: PermutationResult;
  };
  permsByScenario: Record<
    string,
    {
      accuracy: PermutationResult;
      searchCalls: PermutationResult;
      totalToolCalls: PermutationResult;
      turns: PermutationResult;
    }
  >;
  verdict: {
    searchReductionPct: number;
    turnsReductionPct: number;
    accuracyDropSignificant: boolean;
    expectMet: boolean;
    falsifierMet: boolean;
    label: "confirmed" | "falsified" | "mixed";
  };
};

export function summarizeSweep(records: readonly RunRecord[], scenarios: readonly EmptySearchScenario[] = SCENARIOS): SweepSummary {
  const byArm = (arm: ArmName, subset: readonly RunRecord[]) => subset.filter((r) => r.arm === arm);

  const bareAll = byArm("bare-empty", records);
  const hintAll = byArm("cardinality-hint", records);

  const overall: Record<ArmName, ArmAggregate> = {
    "bare-empty": aggregateRecords("bare-empty", bareAll),
    "cardinality-hint": aggregateRecords("cardinality-hint", hintAll),
  };

  const permsOverall = {
    accuracy: permutationTest(
      bareAll.map((r) => (r.pass ? 1 : 0)),
      hintAll.map((r) => (r.pass ? 1 : 0)),
    ),
    searchCalls: permutationTest(
      bareAll.map((r) => r.searchCalls),
      hintAll.map((r) => r.searchCalls),
    ),
    totalToolCalls: permutationTest(
      bareAll.map((r) => r.totalToolCalls),
      hintAll.map((r) => r.totalToolCalls),
    ),
    turns: permutationTest(
      bareAll.map((r) => r.turns),
      hintAll.map((r) => r.turns),
    ),
  };

  const byScenario: SweepSummary["byScenario"] = {};
  const permsByScenario: SweepSummary["permsByScenario"] = {};
  for (const sc of scenarios) {
    const sub = records.filter((r) => r.scenarioId === sc.id);
    const bareSub = byArm("bare-empty", sub);
    const hintSub = byArm("cardinality-hint", sub);
    byScenario[sc.id] = {
      "bare-empty": aggregateRecords("bare-empty", bareSub),
      "cardinality-hint": aggregateRecords("cardinality-hint", hintSub),
    };
    permsByScenario[sc.id] = {
      accuracy: permutationTest(
        bareSub.map((r) => (r.pass ? 1 : 0)),
        hintSub.map((r) => (r.pass ? 1 : 0)),
      ),
      searchCalls: permutationTest(
        bareSub.map((r) => r.searchCalls),
        hintSub.map((r) => r.searchCalls),
      ),
      totalToolCalls: permutationTest(
        bareSub.map((r) => r.totalToolCalls),
        hintSub.map((r) => r.totalToolCalls),
      ),
      turns: permutationTest(
        bareSub.map((r) => r.turns),
        hintSub.map((r) => r.turns),
      ),
    };
  }

  const searchReductionPct = -permsOverall.searchCalls.pctChange;
  const turnsReductionPct = -permsOverall.turns.pctChange;
  const accuracyDropSignificant = permsOverall.accuracy.diff < 0 && permsOverall.accuracy.p < 0.05;
  const falsifierMet = (searchReductionPct < 15 && turnsReductionPct < 15) || accuracyDropSignificant;
  const expectMet = searchReductionPct >= 20 && !accuracyDropSignificant;
  const label = falsifierMet ? "falsified" : expectMet ? "confirmed" : "mixed";

  return {
    overall,
    byScenario,
    permsOverall,
    permsByScenario,
    verdict: {
      searchReductionPct,
      turnsReductionPct,
      accuracyDropSignificant,
      expectMet,
      falsifierMet,
      label,
    },
  };
}

export function formatSummary(summary: SweepSummary, scenarios: readonly EmptySearchScenario[] = SCENARIOS): string {
  const lines: string[] = [];
  const fmtAgg = (label: string, a: ArmAggregate) =>
    `${label.padEnd(22)}  pass=${a.passes}/${a.n} (${(a.passRate * 100).toFixed(1)}%)  ` +
    `search=${a.meanSearchCalls.toFixed(2)}  list=${a.meanListCalls.toFixed(2)}  get=${a.meanGetCalls.toFixed(2)}  ` +
    `total=${a.meanTotalCalls.toFixed(2)}  turns=${a.meanTurns.toFixed(2)}  ` +
    `cost=$${a.totalCostUsd.toFixed(4)} ($${a.meanCostUsd.toFixed(5)}/run)  wall=${a.meanWallSec.toFixed(2)}s`;

  lines.push("=== Overall Summary ===");
  for (const arm of ARMS) lines.push(fmtAgg(arm, summary.overall[arm]));

  lines.push("");
  lines.push("=== By Scenario ===");
  for (const sc of scenarios) {
    lines.push(`-- ${sc.id} (${sc.customer}, K=${sc.totalCustomerTickets}, topic="${sc.topic}") --`);
    for (const arm of ARMS) lines.push(fmtAgg(`  ${arm}`, summary.byScenario[sc.id]![arm]));
  }

  const fmtPerm = (name: string, p: PermutationResult, isPctPts = false) =>
    isPctPts
      ? `${name.padEnd(28)}  bare=${(p.controlMean * 100).toFixed(1)}%  hint=${(p.armMean * 100).toFixed(1)}%  diff=${(p.diff * 100 >= 0 ? "+" : "") + (p.diff * 100).toFixed(1)}pp  p=${p.p.toFixed(4)}`
      : `${name.padEnd(28)}  bare=${p.controlMean.toFixed(2)}  hint=${p.armMean.toFixed(2)}  diff=${(p.diff >= 0 ? "+" : "") + p.diff.toFixed(2)} (${(p.pctChange >= 0 ? "+" : "") + p.pctChange.toFixed(1)}%)  p=${p.p.toFixed(4)}`;

  lines.push("");
  lines.push("=== 07e Permutation Tests (4,000 shuffles, seed = 7) ===");
  lines.push(fmtPerm("overall accuracy", summary.permsOverall.accuracy, true));
  lines.push(fmtPerm("overall search_tickets", summary.permsOverall.searchCalls));
  lines.push(fmtPerm("overall total tool calls", summary.permsOverall.totalToolCalls));
  lines.push(fmtPerm("overall turns", summary.permsOverall.turns));
  for (const sc of scenarios) {
    const ps = summary.permsByScenario[sc.id]!;
    lines.push(fmtPerm(`${sc.id} accuracy`, ps.accuracy, true));
    lines.push(fmtPerm(`${sc.id} search_tickets`, ps.searchCalls));
    lines.push(fmtPerm(`${sc.id} total calls`, ps.totalToolCalls));
    lines.push(fmtPerm(`${sc.id} turns`, ps.turns));
  }

  lines.push("");
  lines.push("=== q-014 Verdict ===");
  lines.push(
    `search_tickets reduction: ${summary.verdict.searchReductionPct.toFixed(1)}%  |  ` +
      `turns reduction: ${summary.verdict.turnsReductionPct.toFixed(1)}%  |  ` +
      `accuracy drop p<0.05: ${summary.verdict.accuracyDropSignificant}  |  ` +
      `expectMet: ${summary.verdict.expectMet}  |  falsifierMet: ${summary.verdict.falsifierMet}  |  verdict: ${summary.verdict.label}`,
  );
  const totalSpend = summary.overall["bare-empty"].totalCostUsd + summary.overall["cardinality-hint"].totalCostUsd;
  lines.push(`total sweep spend: $${totalSpend.toFixed(4)}`);

  return lines.join("\n");
}

// ── CLI entry point ──────────────────────────────────────────────────────────

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        runs: { type: "string", default: "10" },
        scenarios: { type: "string" },
        model: { type: "string", default: MODEL },
        log: { type: "string" },
      },
    });

    const runs = Number(values.runs);
    if (!Number.isInteger(runs) || runs < 1) throw new Error(`invalid --runs: ${values.runs}`);

    const selectedScenarios = values.scenarios
      ? SCENARIOS.filter((s) => values.scenarios!.split(",").includes(s.id))
      : [...SCENARIOS];
    if (selectedScenarios.length === 0) throw new Error(`no scenarios matched --scenarios=${values.scenarios}`);

    const modelId = values.model;
    const model = realModel(client);
    const logLines: string[] = [];
    const emit = (line: string) => {
      console.log(line);
      logLines.push(line);
    };

    emit(`q-014 empty-search cardinality sweep`);
    emit(`date: ${new Date().toISOString()}`);
    emit(`model: ${modelId}`);
    emit(`scenarios: ${selectedScenarios.map((s) => s.id).join(", ")}`);
    emit(`arms: ${ARMS.join(", ")} (interleaved batch-by-batch, alternating arm order)`);
    emit(`batches: ${runs} (${runs * selectedScenarios.length * ARMS.length} total runs)`);
    emit("");

    const records: RunRecord[] = [];
    for (let batch = 1; batch <= runs; batch++) {
      const armOrder: readonly ArmName[] = batch % 2 === 1 ? ["bare-empty", "cardinality-hint"] : ["cardinality-hint", "bare-empty"];
      for (const scenario of selectedScenarios) {
        for (const arm of armOrder) {
          const rec = await runScenarioArm({ model, modelId, scenario, arm, batch });
          records.push(rec);
          const tag = rec.pass ? "PASS" : `FAIL(${rec.gradeReason})`;
          emit(
            `[b=${String(batch).padStart(2, "0")}/${String(runs).padStart(2, "0")}] ` +
              `${scenario.id.padEnd(22)} ${arm.padEnd(17)} ${tag.padEnd(6)} ` +
              `search=${rec.searchCalls} list=${rec.listCalls} get=${rec.getCalls} total=${rec.totalToolCalls} turns=${rec.turns} ` +
              `$${rec.costUsd.toFixed(5)} ${(rec.wallMs / 1000).toFixed(2)}s ` +
              `queries=[${rec.searchQueries.join("; ")}]`,
          );
        }
      }
    }

    emit("");
    const summary = summarizeSweep(records, selectedScenarios);
    emit(formatSummary(summary, selectedScenarios));

    if (values.log) {
      const outPath = resolve(values.log);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, logLines.join("\n") + "\n", "utf8");
      console.log(`\nwrote log: ${values.log}`);
    }
  });
}
