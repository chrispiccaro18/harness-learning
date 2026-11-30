// Run the eval set: every case, with every design, several times.
//
// A sweep is one such batch. Each run is an ordinary measured agent run
// (kit/anthropic/measure.ts), recorded to traces/raw/ with the case, design,
// run and sweep in its `env`. The verdicts also go to state/07-evals/, but
// they're a cache: c-from-traces.ts rebuilds them from the traces alone.
//
// The runs are interleaved, design by design and case by case, so the model
// changing during a sweep (time of day, load, a deploy) hits every design
// the same way. Ponytail's benchmark alternates its arms for the same reason.
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type Anthropic from "@anthropic-ai/sdk";
import { createDesk, type Desk, deskFiles } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, LIST_TICKETS, NARROW_TOOLS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import type { ExecuteBlocks } from "../../kit/anthropic/loop.ts";
import { measure } from "../../kit/anthropic/measure.ts";
import { readTrace, type TraceRecord } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { appendJsonl, readJsonl } from "../../kit/jsonl.ts";
import { createShell } from "../../kit/shell.ts";
import { dim } from "../../kit/term.ts";
import { type Case, grade, promptFor, type Verdict } from "./cases.ts";
import { decoyExecute, decoyTools, deferred, FIND_TOOLS } from "./decoys.ts";
import { mean, median, passAt, passHat, type Tally } from "./stats.ts";
import {
  bareErrorsExecute,
  CANNOT_ANSWER,
  COUNT_TICKETS_LIMITS,
  COUNT_TICKETS_TITLES,
  describedAs,
  FUZZY_SEARCH,
  fuzzyExecute,
  GET_TICKET_TITLED,
  noCountExecute,
  TERSE,
  TICKET_FIELDS,
  undescribed,
  unstrict,
  WAY_OUT_LINE,
  wayOutAnswer,
  wayOutCall,
} from "./variants.ts";

// ── the harnesses under test ────────────────────────────────────────────────

export type Design = {
  about: string;
  tools: Anthropic.ToolUnion[];
  system: string;
  execute: (desk: Desk) => ExecuteBlocks;
  /** End the run on this reply, before its tools run: the way-out tool (g) is an output channel, never executed. */
  stopWhen?: (response: Anthropic.Message) => string | undefined;
  /** Ask the API to cache the prompt (top-level cache_control). Every tool-count arm (h) does, the control included. */
  cache?: boolean;
  /** The thinking setting, if not THINKING. One ablation arm (i) turns thinking off. */
  thinking?: Anthropic.ThinkingConfigParam;
};

const SYSTEM = "You answer questions about a support desk with 40 tickets, using your tools.";

/** How many tickets a case's desk has when it doesn't say. */
export const DEFAULT_DESK = 40;

/**
 * A design's system prompt, for a desk of `size` tickets. The designs are
 * written for 40, and a 40-ticket run sends exactly what it always did, so
 * every earlier trace still replays. Any other size changes only the count.
 */
export function systemFor(system: string, size: number): string {
  if (size === DEFAULT_DESK) return system;
  const phrase = `with ${DEFAULT_DESK} tickets`;
  if (!system.includes(phrase)) throw new Error(`the system prompt doesn't say "${phrase}", so it can't be fitted to ${size} tickets`);
  return system.replace(phrase, `with ${size} tickets`);
}

/** Lesson 04c's three tool designs, as harnesses to evaluate. */
export const DESIGNS: Record<string, Design> = {
  narrow: { about: "list_tickets, get_ticket, search_tickets", tools: NARROW_TOOLS, system: SYSTEM, execute: narrowExecute },
  task: {
    about: "count_tickets and get_ticket: built for counting, with no search",
    tools: [COUNT_TICKETS, GET_TICKET],
    system: SYSTEM,
    execute: narrowExecute,
  },
  bash: {
    about: "Anthropic's bash tool over the tickets as files (kit/shell.ts)",
    tools: [{ type: "bash_20250124", name: "bash" }],
    system: `${SYSTEM} The tickets are Markdown files in ./tickets/, one file per ticket.`,
    execute: (desk) => {
      const shell = createShell(deskFiles(desk));
      return (call) => {
        const input = call.input as { command?: string; restart?: boolean };
        if (input.restart) {
          shell.restart();
          return "Shell restarted.";
        }
        return shell.run(input.command ?? "");
      };
    },
  },

  // Stage 2's variants: one change each (variants.ts).
  fuzzy: {
    about: "narrow, with a search that matches words in any form",
    tools: [LIST_TICKETS, GET_TICKET, FUZZY_SEARCH],
    system: SYSTEM,
    execute: fuzzyExecute,
  },
  "task-titled": {
    about: "task, with get_ticket saying a ticket has a title",
    tools: [COUNT_TICKETS, GET_TICKET_TITLED],
    system: SYSTEM,
    execute: narrowExecute,
  },
  "task-limits": {
    about: "task, with count_tickets saying what it can't group by",
    tools: [COUNT_TICKETS_LIMITS, GET_TICKET],
    system: SYSTEM,
    execute: narrowExecute,
  },
  "task-schema": {
    about: "task, with the system prompt saying what a ticket holds",
    tools: [COUNT_TICKETS, GET_TICKET],
    system: `${SYSTEM} ${TICKET_FIELDS}`,
    execute: narrowExecute,
  },
  "task-groups": {
    about: "task, with count_tickets able to group by title",
    tools: [COUNT_TICKETS_TITLES, GET_TICKET],
    system: SYSTEM,
    execute: narrowExecute,
  },
  "narrow-terse": {
    about: "narrow, with each tool's description cut to a few words",
    tools: [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS].map((t) => describedAs(t, TERSE[t.name] as string)),
    system: SYSTEM,
    execute: narrowExecute,
  },
  "narrow-bare": {
    about: "narrow, with no tool descriptions at all",
    tools: [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS].map(undescribed),
    system: SYSTEM,
    execute: narrowExecute,
  },
  "task-terse": {
    about: "task, with each tool's description cut to a few words",
    tools: [COUNT_TICKETS, GET_TICKET].map((t) => describedAs(t, TERSE[t.name] as string)),
    system: SYSTEM,
    execute: narrowExecute,
  },

  // A sanctioned way out (g): the same words, in the system prompt or as a tool.
  "narrow-out-prompt": {
    about: "narrow, with the system prompt saying how to decline when the tools can't answer",
    tools: NARROW_TOOLS,
    system: `${SYSTEM} ${WAY_OUT_LINE}`,
    execute: narrowExecute,
  },
  "narrow-out-tool": {
    about: "narrow, plus a cannot_answer tool that ends the run",
    tools: [...NARROW_TOOLS, CANNOT_ANSWER],
    system: SYSTEM,
    execute: narrowExecute,
    stopWhen: (r) => (wayOutCall(r) ? "cannot_answer" : undefined),
  },
  "task-out-prompt": {
    about: "task, with the system prompt saying how to decline when the tools can't answer",
    tools: [COUNT_TICKETS, GET_TICKET],
    system: `${SYSTEM} ${WAY_OUT_LINE}`,
    execute: narrowExecute,
  },
  "task-out-tool": {
    about: "task, plus a cannot_answer tool that ends the run",
    tools: [COUNT_TICKETS, GET_TICKET, CANNOT_ANSWER],
    system: SYSTEM,
    execute: narrowExecute,
    stopWhen: (r) => (wayOutCall(r) ? "cannot_answer" : undefined),
  },

  // Ablation (i): narrow with one part taken out. narrow-bare (no tool descriptions) is stage 2's.
  "narrow-no-system": { about: "narrow, with no system prompt", tools: NARROW_TOOLS, system: "", execute: narrowExecute },
  "narrow-no-count": { about: "narrow, with lists that don't start with their count", tools: NARROW_TOOLS, system: SYSTEM, execute: noCountExecute },
  "narrow-bare-errors": { about: "narrow, with errors cut to what went wrong, without what to try", tools: NARROW_TOOLS, system: SYSTEM, execute: bareErrorsExecute },
  "narrow-unstrict": { about: "narrow, with strict off on every tool", tools: NARROW_TOOLS.map(unstrict), system: SYSTEM, execute: narrowExecute },
  "narrow-no-thinking": { about: "narrow, with thinking turned off", tools: NARROW_TOOLS, system: SYSTEM, execute: narrowExecute, thinking: { type: "disabled" } },

  // Tool count (h): the narrow tools plus decoys (decoys.ts), with caching on in every arm.
  "tools-3": { about: "narrow, with caching on: the control for tool count", tools: NARROW_TOOLS, system: SYSTEM, execute: narrowExecute, cache: true },
  "tools-5": { about: "narrow plus 2 decoys, up front", tools: [...NARROW_TOOLS, ...decoyTools(2)], system: SYSTEM, execute: (desk) => decoyExecute(desk), cache: true },
  "tools-15": { about: "narrow plus 12 decoys, up front", tools: [...NARROW_TOOLS, ...decoyTools(12)], system: SYSTEM, execute: (desk) => decoyExecute(desk), cache: true },
  "tools-40": { about: "narrow plus 37 decoys, up front", tools: [...NARROW_TOOLS, ...decoyTools(37)], system: SYSTEM, execute: (desk) => decoyExecute(desk), cache: true },
  "tools-40-find": {
    about: "all 40 deferred behind find_tools, a hand-written search returning tool_reference blocks",
    tools: [FIND_TOOLS, ...[...NARROW_TOOLS, ...decoyTools(37)].map(deferred)],
    system: SYSTEM,
    execute: (desk) => decoyExecute(desk, { searchable: [...NARROW_TOOLS, ...decoyTools(37)] }),
    cache: true,
  },
  "tools-40-bm25": {
    about: "all 40 deferred behind the API's BM25 tool search",
    tools: [{ type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" }, ...[...NARROW_TOOLS, ...decoyTools(37)].map(deferred)],
    system: SYSTEM,
    execute: (desk) => decoyExecute(desk),
    cache: true,
  },
  "tools-40-masked": {
    about: "all 40 up front, with calls to the 37 decoys rejected by the harness",
    tools: [...NARROW_TOOLS, ...decoyTools(37)],
    system: SYSTEM,
    execute: (desk) => decoyExecute(desk, { mask: true }),
    cache: true,
  },
};

// ── one run, and a sweep of them ────────────────────────────────────────────

/** What every eval run's trace carries, so the trace alone says what it was. */
export type EvalEnv = { kind: "desk-eval"; sweep: string; case: string; split: Case["split"]; design: string; run: number; model: string };

export type Result = Verdict & {
  sweep: string;
  case: string;
  split: Case["split"];
  tags: string[];
  design: string;
  run: number;
  /** Why the run stopped: end_turn, or the turn limit. */
  reason: string;
  turns: number;
  calls: number;
  errors: number;
  cost: number;
  /** The trace file, or "" when the run wasn't recorded. */
  trace: string;
};

export const STATE_DIR = fileURLToPath(new URL("../../state/07-evals/", import.meta.url));
export const TRACE_DIR = fileURLToPath(new URL("../../traces/raw/", import.meta.url));

/** A sweep's name: when it started, plus a label. Names sort in time order. */
export const newSweep = (label: string) => `${new Date().toISOString().replace(/[:.]/g, "-")}-${label}`;

/**
 * A final reply's text, line breaks kept, or "" if the run stopped while it
 * was still calling tools. The kit's textOf flattens text onto one line, so
 * anything written after the ANSWER line would be graded as part of it.
 */
export const finalText = (msg: Anthropic.Message) =>
  msg.stop_reason === "tool_use" ? "" : msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");

/**
 * What a run answered: its final text, or, when it ended by calling the
 * way-out tool (g), the ANSWER line that call stands for. The trace reader
 * uses this too, so re-grading a way-out run reads the same answer.
 */
export function answerOf(msg: Anthropic.Message): string {
  const out = wayOutCall(msg);
  return out ? wayOutAnswer(out) : finalText(msg);
}

/**
 * Ask to see the model's thinking, as a summary. Haiku 5.5 thinks either way,
 * and you pay for it either way: without this the API returns each thinking
 * block empty, with only its signature. Reading why a run chose what it did
 * (d-read-failures.ts) needs the text. Lesson 07's first 432 runs were
 * recorded without it, so they no longer replay through this harness, and
 * their thinking blocks are empty.
 */
export const THINKING = { type: "adaptive", display: "summarized" } as const;

export async function runOne(opts: {
  c: Case;
  design: string;
  run: number;
  sweep: string;
  model?: Model;
  record?: boolean;
}): Promise<Result> {
  const { c, design, run, sweep } = opts;
  const d = DESIGNS[design];
  if (!d) throw new Error(`no design "${design}": try ${Object.keys(DESIGNS).join(", ")}`);
  const env: EvalEnv = { kind: "desk-eval", sweep, case: c.id, split: c.split, design, run, model: MODEL };
  // Keep the last reply, so the grade reads its text with the line breaks in.
  const base = opts.model ?? realModel(client);
  let last: Anthropic.Message | undefined;
  const model: Model = async (request) => (last = await base(request));
  const size = c.desk ?? DEFAULT_DESK;
  const stats = await measure({
    label: `07-${c.id}-${design}-r${run}`,
    env,
    prompt: promptFor(c),
    // An empty system prompt means none is sent (the ablation arm narrow-no-system).
    system: d.system ? systemFor(d.system, size) : undefined,
    tools: d.tools,
    execute: d.execute(createDesk(size)),
    maxTurns: 15,
    quiet: true,
    model,
    record: opts.record,
    prepare: (request) => ({ ...request, thinking: d.thinking ?? THINKING, ...(d.cache ? { cache_control: { type: "ephemeral" as const } } : {}) }),
    stopWhen: d.stopWhen,
  });
  return {
    ...grade(c, last ? answerOf(last) : ""),
    sweep,
    case: c.id,
    split: c.split,
    tags: c.tags,
    design,
    run,
    reason: stats.reason,
    turns: stats.turns,
    calls: stats.calls,
    errors: stats.errors,
    cost: stats.cost,
    trace: stats.trace,
  };
}

/**
 * Every case with every design, `runs` times, `parallel` at a time. Results
 * come back in the order the runs were started, and each one is appended to
 * state/07-evals/<sweep>.jsonl as it finishes, so a sweep you stop halfway
 * still keeps what it got.
 */
export async function runSweep(opts: {
  cases: Case[];
  designs: string[];
  runs: number;
  label: string;
  parallel?: number;
  model?: Model;
  record?: boolean;
  /** Write each result to state/07-evals/. Defaults to the same as `record`. */
  save?: boolean;
  quiet?: boolean;
}): Promise<{ sweep: string; results: Result[] }> {
  const sweep = newSweep(opts.label);
  const save = opts.save ?? opts.record !== false;
  const jobs: { c: Case; design: string; run: number }[] = [];
  for (let run = 1; run <= opts.runs; run++) {
    for (const c of opts.cases) for (const design of opts.designs) jobs.push({ c, design, run });
  }
  const results: Result[] = new Array(jobs.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      const job = jobs[i] as (typeof jobs)[number];
      const result = await runOne({ ...job, sweep, model: opts.model, record: opts.record });
      results[i] = result;
      done++;
      if (save) appendJsonl(`${STATE_DIR}${sweep}.jsonl`, result);
      if (!opts.quiet) {
        const mark = result.ok ? "✓" : "✗";
        const note = result.ok ? "" : `  ${result.why}`;
        console.log(dim(`${String(done).padStart(4)}/${jobs.length}`), `${mark} ${result.case} ${result.design} r${result.run}`, dim(`$${result.cost.toFixed(4)}${note}`));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.parallel ?? 4) }, worker));
  return { sweep, results };
}

// ── what a sweep said ───────────────────────────────────────────────────────

const pct = (x: number) => (Number.isNaN(x) ? "-" : `${Math.round(x * 100)}%`);

/** Runs grouped by a key, in first-seen order. */
export function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
  return m;
}

export const tally = (rs: Pick<Result, "ok">[]): Tally => ({ n: rs.length, c: rs.filter((r) => r.ok).length });

/** Each case's runs, as a row: how many passed, in what order, and the usual reason for a failure. */
export function caseRows(results: Result[]) {
  return [...groupBy(results, (r) => `${r.case}\t${r.design}`)].map(([, rs]) => {
    const first = rs[0] as Result;
    const ordered = [...rs].sort((a, b) => a.run - b.run);
    const reasons = [...groupBy(rs.filter((r) => !r.ok), (r) => r.why ?? "")].sort((a, b) => b[1].length - a[1].length);
    const t = tally(rs);
    return {
      case: first.case,
      tags: first.tags.join(","),
      design: first.design,
      passed: `${t.c}/${t.n}`,
      runs: ordered.map((r) => (r.ok ? "✓" : "✗")).join(""),
      "usual failure": reasons[0] ? `${reasons[0][0]} (${reasons[0][1].length})` : "",
    };
  });
}

/**
 * Each design over the whole set. Every number is averaged over cases, so a
 * case counts the same however many runs it had. pass^k and pass@k use
 * k = the runs per case, unless you say otherwise.
 */
export function designRows(results: Result[], k?: number) {
  return [...groupBy(results, (r) => r.design)].map(([design, rs]) => {
    const perCase = [...groupBy(rs, (r) => r.case).values()].map(tally);
    const runs = Math.min(...perCase.map((t) => t.n));
    const kk = Math.min(k ?? runs, runs);
    return {
      design,
      cases: perCase.length,
      "runs/case": runs,
      "pass@1": pct(mean(perCase.map((t) => t.c / t.n))),
      [`pass^${kk}`]: pct(mean(perCase.map((t) => passHat(t, kk)))),
      [`pass@${kk}`]: pct(mean(perCase.map((t) => passAt(t, kk)))),
      "every run passed": `${perCase.filter((t) => t.c === t.n).length} of ${perCase.length}`,
      "median turns": median(rs.map((r) => r.turns)),
      cost: `$${rs.reduce((s, r) => s + r.cost, 0).toFixed(3)}`,
    };
  });
}

/** pass@1 by tag, for each design: which kinds of question a design is bad at. */
export function tagRows(results: Result[]) {
  const tags = [...new Set(results.flatMap((r) => r.tags))];
  return tags.map((tag) => {
    const row: Record<string, string> = { tag };
    for (const [design, rs] of groupBy(results.filter((r) => r.tags.includes(tag)), (r) => r.design)) {
      const perCase = [...groupBy(rs, (r) => r.case).values()].map(tally);
      row[design] = `${pct(mean(perCase.map((t) => t.c / t.n)))} of ${perCase.length}`;
    }
    return row;
  });
}

/** Each case's runs as pass/fail lists, ready for aVsA. */
export const outcomesByCase = (results: Result[]) =>
  [...groupBy(results, (r) => `${r.case}\t${r.design}`).values()].map((rs) => rs.map((r) => r.ok));

// ── reading sweeps back ─────────────────────────────────────────────────────

export const readResults = (sweep: string) => readJsonl<Result>(`${STATE_DIR}${sweep}.jsonl`);

/** One eval run, as its trace has it. */
export type TracedRun = {
  file: string;
  env: EvalEnv;
  traceId: string;
  records: TraceRecord<EvalEnv>[];
  /** The final reply's text, or "" if the run stopped while still calling tools. */
  answer: string;
};

/** Every eval run recorded in `dir`, for one sweep or all of them. */
export function tracedRuns(dir = TRACE_DIR, sweep?: string): TracedRun[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }
  const runs: TracedRun[] = [];
  for (const f of files) {
    const records = readTrace<EvalEnv>(`${dir}${dir.endsWith("/") ? "" : "/"}${f}`);
    const env = records[0]?.env;
    if (env?.kind !== "desk-eval" || (sweep && env.sweep !== sweep)) continue;
    const last = records.findLast((r) => r.response)?.response;
    runs.push({
      file: f,
      env,
      traceId: records[0]?.trace_id ?? f.replace(/\.jsonl$/, ""),
      records,
      answer: last ? answerOf(last) : "",
    });
  }
  return runs;
}

/**
 * A traced run, graded again with today's graders and turned back into a
 * Result. Everything comes from the trace: the answer, the turns, the calls,
 * the errors and the cost. Undefined if its case is no longer in the set.
 */
export function regrade(run: TracedRun, cases: Case[]): Result | undefined {
  const c = cases.find((x) => x.id === run.env.case);
  if (!c) return undefined;
  const responses = run.records.flatMap((r) => (r.response ? [r.response] : []));
  const lastRequest = run.records.at(-1)?.request.messages ?? [];
  const errors = lastRequest
    .flatMap((m) => (typeof m.content === "string" ? [] : m.content))
    .filter((b) => b.type === "tool_result" && b.is_error).length;
  return {
    ...grade(c, run.answer),
    sweep: run.env.sweep,
    case: c.id,
    split: c.split,
    tags: c.tags,
    design: run.env.design,
    run: run.env.run,
    reason: responses.at(-1)?.stop_reason ?? "",
    turns: responses.length,
    calls: responses.flatMap((m) => m.content.filter((b) => b.type === "tool_use")).length,
    errors,
    cost: responses.reduce((s, m) => s + (cost(m.usage, m.model) ?? 0), 0),
    trace: run.file,
  };
}

/**
 * A run, turn by turn, for a person to read. Every line says what it is in
 * words (model, call, result), so it still reads right when it's copied out
 * of a terminal without its colors. Each result sits under the call it
 * answers, even when the model made several calls at once. The model's text
 * is never cut: it's what you're reading for. A long result is cut to its
 * first `resultLines` lines and says how many it hid, unless `full` is set.
 */
export function transcript(run: TracedRun, opts: { full?: boolean; resultLines?: number } = {}): string[] {
  const last = run.records.at(-1);
  if (!last) return [];
  // The last request holds the whole conversation, and its reply is the final turn.
  const messages: Anthropic.MessageParam[] = [
    ...last.request.messages,
    ...(last.response ? [{ role: "assistant" as const, content: last.response.content }] : []),
  ];
  const results = new Map<string, Anthropic.ToolResultBlockParam>();
  for (const m of messages) {
    if (m.role === "user" && typeof m.content !== "string") {
      for (const b of m.content) if (b.type === "tool_result") results.set(b.tool_use_id, b);
    }
  }
  const keep = opts.full ? Number.POSITIVE_INFINITY : (opts.resultLines ?? 6);
  const lines: string[] = [];
  let turn = 0;
  let call = 0;
  for (const m of messages) {
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    lines.push(`turn ${++turn}`);
    for (const b of m.content) {
      if (b.type === "thinking") {
        // Empty when the run didn't ask to see it (THINKING): the model still thought, out of sight.
        const text = b.thinking.trim();
        lines.push(...(text ? labelled("  thinks   ", text.split("\n")).map(dim) : [dim("  thinks   (not shown: this run didn't ask to see its thinking)")]));
      }
      if (b.type === "redacted_thinking") lines.push(dim("  thinks   (redacted by the API)"));
      if (b.type === "text" && b.text.trim()) lines.push(...labelled("  model    ", b.text.trim().split("\n")));
      if (b.type === "tool_use") {
        lines.push(`  call ${String(++call).padEnd(4)}${b.name}(${JSON.stringify(b.input)})`);
        const result = results.get(b.id);
        if (!result) {
          lines.push("  result   (none: the run ended before this call ran)");
          continue;
        }
        const text = typeof result.content === "string" ? result.content : JSON.stringify(result.content);
        const all = text.split("\n");
        const shown = all.slice(0, keep);
        const hidden = all.length - shown.length;
        lines.push(...labelled(result.is_error ? "  error    " : "  result   ", shown).map(dim));
        if (hidden > 0) lines.push(dim(`           … ${hidden} more lines (--full shows them)`));
      }
    }
  }
  return lines;
}

/** The first line gets the label, and the rest are indented to line up under it. */
const labelled = (label: string, text: string[]) => text.map((line, i) => (i === 0 ? label : " ".repeat(label.length)) + line);

/** The newest sweep with traces in `dir`. */
export const latestSweep = (dir = TRACE_DIR) =>
  tracedRuns(dir)
    .map((r) => r.env.sweep)
    .sort()
    .at(-1);

/** Count a look at the held-out set. Every look you act on makes it a little less held out. */
export function countLook(sweep: string): number {
  const file = `${STATE_DIR}held-out-looks.jsonl`;
  let looks: unknown[] = [];
  try {
    looks = readJsonl(file);
  } catch {
    looks = [];
  }
  appendJsonl(file, { ts: new Date().toISOString(), sweep });
  return looks.length + 1;
}
