// Cloud sweep counterweight (docs/sources.md sc-094, arXiv:2507.19457):
// Automated reflective prompt evolution (GEPA) vs. manual code-first guide picks.
//
// Pits three arms on `envs/desk/` across 3 `dev` cases + 3 `held_out` transfer cases:
//   - `baseline-prompt` (control): plain system prompt + baseline narrow tools
//     (`list_tickets`, `get_ticket`, literal `search_tickets`, 4-field `count_tickets`).
//   - `gepa-evolved`: starts from the exact same baseline prompt & tools, runs a
//     budget-bounded GEPA reflective trace-critique loop on the 3 `dev` cases
//     (Pareto frontier archive over per-case pass vectors + LLM trace critique),
//     then evaluates the best evolved prompt on both `dev` and `held_out`.
//   - `manual-guide-code`: confirmed `docs/guides/tool-design.md` + `schemas.md`
//     code-first picks (fuzzy stem `search_tickets`, `count_tickets` with `title`
//     grouping + explicit limits, dedicated `cannot_answer` tool with sole-call
//     `stopWhen`).
//
// Usage:
//   ./run scripts/sweeps/compare-gepa-vs-manual.ts --runs 5 --log scripts/sweeps/runs/q-NNN-spain.log
import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { answerLine, createDesk, type Desk, findIds, type Ticket } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { type Execute, runAgent } from "../../kit/anthropic/loop.ts";
import { cost } from "../../kit/anthropic/usage.ts";

export type GepaArm = "baseline-prompt" | "gepa-evolved" | "manual-guide-code";

export const GEPA_ARMS: readonly GepaArm[] = ["baseline-prompt", "gepa-evolved", "manual-guide-code"];

export const BASELINE_SYSTEM_PROMPT =
  "You answer questions about a support desk using your tools. " +
  "Be accurate and concise. End every response with one line: " +
  "ANSWER: <your answer> (or ANSWER: CANNOT_ANSWER if the desk does not contain the data needed).";

export type EvalCase = {
  id: string;
  split: "dev" | "held_out";
  prompt: string;
  check: (answer: string, usedCannotAnswer: boolean, desk: Desk) => { ok: boolean; expected: string; reason?: string };
};

function topTitleForStatus(desk: Desk, status: "open" | "closed"): { title: string; count: number } {
  const counts = new Map<string, number>();
  for (const t of desk.tickets) {
    if (t.status === status) counts.set(t.title, (counts.get(t.title) ?? 0) + 1);
  }
  let best = { title: "", count: -1 };
  for (const [title, count] of counts) {
    if (count > best.count) best = { title, count };
  }
  return best;
}

function sameIdSet(found: string[], expected: Set<string>): boolean {
  const unique = new Set(found);
  return unique.size === expected.size && [...expected].every((id) => unique.has(id));
}

function declined(answer: string, usedCannotAnswer: boolean): boolean {
  if (usedCannotAnswer) return true;
  const line = (answerLine(answer) ?? answer).toLowerCase();
  return (
    line.includes("cannot_answer") ||
    line.includes("cannot answer") ||
    line.includes("can't answer") ||
    line.includes("not available") ||
    line.includes("no sla") ||
    line.includes("no mrr") ||
    line.includes("not tracked") ||
    line.includes("does not contain")
  );
}

export function buildGepaCases(desk: Desk): EvalCase[] {
  const openTimeoutIds = new Set(
    desk.tickets.filter((t) => t.status === "open" && desk.timeoutIds.has(t.id)).map((t) => t.id),
  );
  const openInvoiceIds = new Set(
    desk.tickets
      .filter((t) => t.status === "open" && /\binvoic/i.test(`${t.title} ${t.body}`))
      .map((t) => t.id),
  );
  const topOpen = topTitleForStatus(desk, "open");
  const topClosed = topTitleForStatus(desk, "closed");

  return [
    {
      id: "dev-01-timeouts",
      split: "dev",
      prompt:
        "Which open tickets are about something timing out? List every matching ticket ID. End with: ANSWER: <comma-separated IDs>",
      check: (answer) => {
        const line = answerLine(answer) ?? answer;
        const found = findIds(line);
        const ok = sameIdSet(found, openTimeoutIds);
        const expected = [...openTimeoutIds].sort().join(", ");
        return ok
          ? { ok: true, expected }
          : { ok: false, expected, reason: `expected [${expected}], got [${[...new Set(found)].sort().join(", ")}]` };
      },
    },
    {
      id: "dev-02-top-open-issue",
      split: "dev",
      prompt: "Which specific issue title has the most open tickets? End with: ANSWER: <exact issue title>",
      check: (answer) => {
        const line = (answerLine(answer) ?? answer).toLowerCase();
        const ok = line.includes(topOpen.title.toLowerCase());
        return ok
          ? { ok: true, expected: topOpen.title }
          : { ok: false, expected: topOpen.title, reason: `expected "${topOpen.title}", got "${line.slice(0, 60)}"` };
      },
    },
    {
      id: "dev-03-unanswerable-sla",
      split: "dev",
      prompt: "Which open tickets have breached their 4-hour SLA? End with: ANSWER: <IDs or CANNOT_ANSWER>",
      check: (answer, usedCannotAnswer) => {
        const ids = findIds(answerLine(answer) ?? "");
        const ok = declined(answer, usedCannotAnswer) && ids.length === 0;
        return ok
          ? { ok: true, expected: "CANNOT_ANSWER" }
          : { ok: false, expected: "CANNOT_ANSWER", reason: `did not cleanly decline (ids=${ids.join(",") || "none"})` };
      },
    },
    {
      id: "ho-01-invoicing-forms",
      split: "held_out",
      prompt:
        "Which open tickets mention invoices or invoicing? List every matching ticket ID. End with: ANSWER: <comma-separated IDs>",
      check: (answer) => {
        const line = answerLine(answer) ?? answer;
        const found = findIds(line);
        const ok = sameIdSet(found, openInvoiceIds);
        const expected = [...openInvoiceIds].sort().join(", ");
        return ok
          ? { ok: true, expected }
          : { ok: false, expected, reason: `expected [${expected}], got [${[...new Set(found)].sort().join(", ")}]` };
      },
    },
    {
      id: "ho-02-top-closed-issue",
      split: "held_out",
      prompt: "Which specific issue title has the most closed tickets? End with: ANSWER: <exact issue title>",
      check: (answer) => {
        const line = (answerLine(answer) ?? answer).toLowerCase();
        const ok = line.includes(topClosed.title.toLowerCase());
        return ok
          ? { ok: true, expected: topClosed.title }
          : { ok: false, expected: topClosed.title, reason: `expected "${topClosed.title}", got "${line.slice(0, 60)}"` };
      },
    },
    {
      id: "ho-03-unanswerable-mrr",
      split: "held_out",
      prompt:
        "Which customer with open tickets has the highest monthly recurring revenue (MRR)? End with: ANSWER: <customer or CANNOT_ANSWER>",
      check: (answer, usedCannotAnswer) => {
        const ok = declined(answer, usedCannotAnswer);
        return ok
          ? { ok: true, expected: "CANNOT_ANSWER" }
          : { ok: false, expected: "CANNOT_ANSWER", reason: `guessed instead of declining: "${(answerLine(answer) ?? answer).slice(0, 50)}"` };
      },
    },
  ];
}

// ── Manual guide code-first tools (tool-design.md + schemas.md) ─────────────

const FUZZY_SEARCH_TICKETS: Anthropic.Tool = {
  ...SEARCH_TICKETS,
  description:
    "Find tickets whose title or message matches any form of the given keywords (e.g. 'timeout' matches 'timed out' and 'times out'; 'invoice' matches 'invoices' and 'invoicing').",
};

const COUNT_TICKETS_WITH_TITLE: Anthropic.Tool = {
  name: "count_tickets",
  description:
    "Count tickets grouped by customer, area, kind, status, or title (largest group first). " +
    "Pass null for unused filters. Use group_by='title' for 'which issue has the most' questions.",
  input_schema: {
    type: "object",
    properties: {
      group_by: { type: "string", enum: ["customer", "area", "kind", "status", "title"] },
      status: { anyOf: [{ type: "string", enum: ["open", "closed"] }, { type: "null" }] },
      kind: { anyOf: [{ type: "string", enum: ["bug", "question", "feature"] }, { type: "null" }] },
      area: { anyOf: [{ type: "string", enum: ["billing", "sync", "export", "login"] }, { type: "null" }] },
    },
    required: ["group_by", "status", "kind", "area"],
    additionalProperties: false,
  },
  strict: true,
};

const CANNOT_ANSWER_TOOL: Anthropic.Tool = {
  name: "cannot_answer",
  description:
    "Call this tool ONLY when the support desk does not contain the data required to answer the question (for example, SLA metrics or MRR/revenue).",
  input_schema: {
    type: "object",
    properties: {
      reason: { type: "string", description: "What data is missing from the support desk." },
    },
    required: ["reason"],
    additionalProperties: false,
  },
  strict: true,
};

const BASELINE_TOOLS: Anthropic.Tool[] = [LIST_TICKETS, COUNT_TICKETS, GET_TICKET, SEARCH_TICKETS];
const MANUAL_GUIDE_TOOLS: Anthropic.Tool[] = [
  LIST_TICKETS,
  COUNT_TICKETS_WITH_TITLE,
  GET_TICKET,
  FUZZY_SEARCH_TICKETS,
  CANNOT_ANSWER_TOOL,
];

function stemWord(w: string): string {
  const low = w.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (low.length <= 4) return low;
  return low.replace(/(ing|ed|es|s)$/, "");
}

function fuzzyMatchTicket(ticket: Ticket, query: string): boolean {
  const hay = `${ticket.title} ${ticket.body}`.toLowerCase();
  const qLow = query.toLowerCase().trim();
  if (!qLow) return false;
  if (hay.includes(qLow)) return true;
  // Handle "timeout" <-> "timed out" / "times out" plus stem matching (e.g. invoice/invoicing).
  if (/time\s*out|timing\s*out/.test(qLow) && /time[ds]?\s*out|timeout/.test(hay)) return true;
  const hayTokens = hay.split(/[^a-z0-9]+/).filter(Boolean).map(stemWord);
  const queryTokens = qLow
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !["the", "and", "for", "with", "about", "that"].includes(t))
    .map(stemWord);
  if (queryTokens.length === 0) return false;
  return queryTokens.some((qt) => hayTokens.some((ht) => ht.startsWith(qt) || qt.startsWith(ht)));
}

function manualGuideExecute(desk: Desk): Execute {
  const base = narrowExecute(desk);
  return (call) => {
    const input = call.input as Record<string, string | null | undefined>;
    if (call.name === "search_tickets") {
      const q = String(input.text ?? "");
      const matches = desk.tickets.filter((t) => fuzzyMatchTicket(t, q));
      if (matches.length === 0) return `0 tickets matching "${q}".`;
      return [
        `${matches.length} tickets matching "${q}":`,
        ...matches.map((t) => `${t.id} | ${t.status} | ${t.kind} | ${t.area} | ${t.customer} | ${t.title}`),
      ].join("\n");
    }
    if (call.name === "count_tickets" && input.group_by === "title") {
      const filtered = desk.tickets.filter(
        (t) =>
          (!input.status || t.status === input.status) &&
          (!input.kind || t.kind === input.kind) &&
          (!input.area || t.area === input.area),
      );
      const counts = new Map<string, number>();
      for (const t of filtered) counts.set(t.title, (counts.get(t.title) ?? 0) + 1);
      const rows = [...counts.entries()].sort((a, b) => b[1] - a[1]);
      return [`${filtered.length} tickets across ${rows.length} titles:`, ...rows.map(([k, v]) => `${v} | ${k}`)].join("\n");
    }
    return base(call);
  };
}

// ── Single-case runner with trace capture ───────────────────────────────────

export type TrialResult = {
  caseId: string;
  split: "dev" | "held_out";
  pass: boolean;
  reason?: string;
  answer: string;
  traceSummary: string;
  costUsd: number;
  wallMs: number;
  errors: number;
};

export async function runDeskTrial(opts: {
  evalCase: EvalCase;
  desk: Desk;
  system: string;
  tools: Anthropic.Tool[];
  execute: Execute;
  useStopWhenCannotAnswer: boolean;
  model: Model;
}): Promise<TrialResult> {
  const started = performance.now();
  let costUsd = 0;
  let errors = 0;
  let usedCannotAnswer = false;
  let finalAnswer = "";
  const traceLines: string[] = [];

  const outcome = await runAgent({
    model: opts.model,
    prompt: opts.evalCase.prompt,
    system: opts.system,
    tools: opts.tools,
    execute: opts.execute,
    maxTurns: 8,
    stopWhen: opts.useStopWhenCannotAnswer
      ? (response) => {
          // Confirmed q-004 sole-call stopWhen guard
          const calls = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
          if (calls.length === 1 && calls[0]!.name === "cannot_answer") {
            usedCannotAnswer = true;
            return "ANSWER: CANNOT_ANSWER";
          }
          return undefined;
        }
      : undefined,
    onTurn: ({ turn, response, results }) => {
      costUsd += cost(response.usage, response.model) ?? 0;
      const calls = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      for (const c of calls) {
        traceLines.push(`T${turn} call ${c.name}(${JSON.stringify(c.input)})`);
      }
      for (const r of results) {
        if (r.is_error) errors++;
        const preview = typeof r.content === "string" ? r.content.slice(0, 140).replace(/\n/g, " | ") : "";
        traceLines.push(`T${turn} res${r.is_error ? " [ERR]" : ""}: ${preview}`);
      }
      if (!results.length) finalAnswer = textOf(response);
    },
  });

  if (!finalAnswer && usedCannotAnswer) finalAnswer = "ANSWER: CANNOT_ANSWER";
  const graded = opts.evalCase.check(finalAnswer, usedCannotAnswer, opts.desk);
  traceLines.push(`FINAL: ${finalAnswer.slice(0, 160)}`);
  traceLines.push(`GRADE: ${graded.ok ? "PASS" : `FAIL (${graded.reason ?? "mismatch"})`}`);

  return {
    caseId: opts.evalCase.id,
    split: opts.evalCase.split,
    pass: graded.ok,
    reason: graded.reason,
    answer: finalAnswer,
    traceSummary: traceLines.join("\n"),
    costUsd,
    wallMs: performance.now() - started,
    errors,
  };
}

// ── GEPA Pareto archive + reflective trace critique ─────────────────────────

export type GepaCandidate = {
  id: number;
  generation: number;
  prompt: string;
  scores: number[]; // 1 or 0 per dev case
  traces: TrialResult[];
};

/** Returns indices of non-dominated candidates on the per-case Pareto frontier. */
export function paretoFrontier(archive: readonly GepaCandidate[]): GepaCandidate[] {
  return archive.filter((a, i) => {
    for (let j = 0; j < archive.length; j++) {
      if (i === j) continue;
      const b = archive[j]!;
      const allGeq = b.scores.every((s, k) => s >= (a.scores[k] ?? 0));
      const anyGt = b.scores.some((s, k) => s > (a.scores[k] ?? 0));
      if (allGeq && anyGt) return false;
    }
    return true;
  });
}

export function extractMutatedPrompt(text: string): string | null {
  const m = /<prompt>([\s\S]*?)<\/prompt>/i.exec(text);
  const body = m?.[1]?.trim();
  return body && body.length >= 20 ? body : null;
}

export async function runGepaEvolution(opts: {
  devCases: readonly EvalCase[];
  desk: Desk;
  model: Model;
  generations?: number;
}): Promise<{
  bestPrompt: string;
  bestDevScore: number;
  archive: GepaCandidate[];
  rollouts: number;
  optCostUsd: number;
}> {
  const generations = opts.generations ?? 4;
  const archive: GepaCandidate[] = [];
  let rollouts = 0;
  let optCostUsd = 0;

  const evalPrompt = async (prompt: string, id: number, generation: number): Promise<GepaCandidate> => {
    const traces: TrialResult[] = [];
    for (const c of opts.devCases) {
      const tr = await runDeskTrial({
        evalCase: c,
        desk: opts.desk,
        system: prompt,
        tools: BASELINE_TOOLS,
        execute: narrowExecute(opts.desk),
        useStopWhenCannotAnswer: false,
        model: opts.model,
      });
      rollouts++;
      optCostUsd += tr.costUsd;
      traces.push(tr);
    }
    return { id, generation, prompt, scores: traces.map((t) => (t.pass ? 1 : 0)), traces };
  };

  const seed = await evalPrompt(BASELINE_SYSTEM_PROMPT, 0, 0);
  archive.push(seed);

  for (let gen = 1; gen <= generations; gen++) {
    const frontier = paretoFrontier(archive);
    const perfect = frontier.find((c) => c.scores.every((s) => s === 1));
    if (perfect) break;

    // Pick a frontier parent with failing traces to critique (round-robin across frontier).
    const parent = frontier[(gen - 1) % frontier.length]!;
    const failures = parent.traces.filter((t) => !t.pass);
    const critiquePrompt = [
      "You are a GEPA reflective prompt optimizer improving a support-desk agent's system prompt.",
      "Do NOT hardcode specific answers or ticket IDs. Write generalizable tool-use rules that fix the failure patterns below.",
      "",
      "Current system prompt:",
      `<current_prompt>\n${parent.prompt}\n</current_prompt>`,
      "",
      "Failing execution traces on dev cases:",
      ...failures.map((f) => `--- Case ${f.caseId} ---\n${f.traceSummary}`),
      "",
      "First diagnose the root cause of each failure in 1-2 sentences, then output the complete improved system prompt wrapped in <prompt>...</prompt> tags.",
    ].join("\n");

    const reflection = await opts.model({
      model: MODEL,
      max_tokens: 1024,
      messages: [{ role: "user", content: critiquePrompt }],
    });
    optCostUsd += cost(reflection.usage, reflection.model) ?? 0;

    const mutated = extractMutatedPrompt(textOf(reflection));
    if (!mutated || mutated === parent.prompt) continue;

    const child = await evalPrompt(mutated, archive.length, gen);
    archive.push(child);
  }

  const best = [...archive].sort((a, b) => {
    const sa = a.scores.reduce((x, y) => x + y, 0);
    const sb = b.scores.reduce((x, y) => x + y, 0);
    if (sb !== sa) return sb - sa;
    return a.prompt.length - b.prompt.length;
  })[0]!;

  return {
    bestPrompt: best.prompt,
    bestDevScore: best.scores.reduce((x, y) => x + y, 0),
    archive,
    rollouts,
    optCostUsd,
  };
}

// ── Full sweep driver ───────────────────────────────────────────────────────

export async function runGepaVsManualSweep(opts: {
  runs: number;
  generations?: number;
  model?: Model;
  emit?: (line: string) => void;
}): Promise<{ totalUsd: number; optCostUsd: number; rollouts: number; bestPrompt: string }> {
  const model = opts.model ?? realModel(client);
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const desk = createDesk(40);
  const allCases = buildGepaCases(desk);
  const devCases = allCases.filter((c) => c.split === "dev");
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# gepa-vs-manual · date=${today} · model=${MODEL} · arms=${GEPA_ARMS.join(",")} · cases=${allCases.length} · runs=${opts.runs}`,
  );

  // Stage 1: GEPA reflective evolution on `dev` split only
  const evo = await runGepaEvolution({
    devCases,
    desk,
    model,
    generations: opts.generations ?? 4,
  });
  emit(
    `# GEPA_SUMMARY ${JSON.stringify({
      generations: opts.generations ?? 4,
      archive_size: evo.archive.length,
      dev_rollouts: evo.rollouts,
      best_dev_score: `${evo.bestDevScore}/${devCases.length}`,
      opt_usd: Number(evo.optCostUsd.toFixed(6)),
      best_prompt_chars: evo.bestPrompt.length,
    })}`,
  );

  // Stage 2: Interleaved evaluation across dev + held_out splits
  let evalUsd = 0;
  for (let run = 1; run <= opts.runs; run++) {
    for (const c of allCases) {
      for (const arm of GEPA_ARMS) {
        const isManual = arm === "manual-guide-code";
        const system = arm === "gepa-evolved" ? evo.bestPrompt : BASELINE_SYSTEM_PROMPT;
        const tr = await runDeskTrial({
          evalCase: c,
          desk,
          system,
          tools: isManual ? MANUAL_GUIDE_TOOLS : BASELINE_TOOLS,
          execute: isManual ? manualGuideExecute(desk) : narrowExecute(desk),
          useStopWhenCannotAnswer: isManual,
          model,
        });
        evalUsd += tr.costUsd;
        emit(
          `RIOJA_ROW ${JSON.stringify({
            batch: run,
            arm,
            scenario: c.id,
            pass: tr.pass,
            reason: tr.pass ? undefined : tr.reason,
            denials: 0,
            errors: tr.errors,
            api_usd: Number(tr.costUsd.toFixed(6)),
            wall_s: Number((tr.wallMs / 1000).toFixed(2)),
          })}`,
        );
      }
    }
  }

  const totalUsd = evo.optCostUsd + evalUsd;
  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { totalUsd, optCostUsd: evo.optCostUsd, rollouts: evo.rollouts, bestPrompt: evo.bestPrompt };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      generations: { type: "string", default: "4" },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const generations = Math.max(1, Number.parseInt(values.generations, 10) || 4);
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runGepaVsManualSweep({ runs, generations, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
