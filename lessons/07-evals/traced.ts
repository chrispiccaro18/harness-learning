// Reading sweeps back. Every eval run's trace carries its case, design, run
// and sweep (eval.ts's EvalEnv), so a sweep can be rebuilt from traces/raw/
// alone: tracedRuns finds the runs, regrade grades them again with today's
// graders, and transcript lays one out for a person to read. The verdicts
// saved to state/07-evals/ are a cache (readResults). countLook keeps the
// count of looks at the held-out set there too.
import { readdirSync } from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import { readTrace, type TraceRecord } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { appendJsonl, readJsonl } from "../../kit/jsonl.ts";
import { dim } from "../../kit/term.ts";
import { type Case, grade } from "./cases.ts";
import { answerOf, type EvalEnv, type Result, STATE_DIR, TRACE_DIR } from "./eval.ts";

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
