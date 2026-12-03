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
//
// The designs it runs are in designs.ts. report.ts turns a sweep's results
// into table rows, and traced.ts reads sweeps back from their traces.
import { fileURLToPath } from "node:url";
import type Anthropic from "@anthropic-ai/sdk";
import { createDesk } from "../../envs/desk/desk.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { measure } from "../../kit/anthropic/measure.ts";
import { appendJsonl } from "../../kit/jsonl.ts";
import { dim } from "../../kit/term.ts";
import { type Case, grade, promptFor, type Verdict } from "./cases.ts";
import { DEFAULT_DESK, DESIGNS, systemFor } from "./designs.ts";
import { wayOutAnswer, wayOutCall } from "./variants.ts";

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
