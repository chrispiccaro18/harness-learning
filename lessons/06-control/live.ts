// One gated run against the real model. It's recorded to traces/raw/,
// priced, and printed call by call, with what the gate decided. It's the
// kit's measure() for the gated loop. measure() drives the kit's loop, which
// has no hooks.
import type Anthropic from "@anthropic-ai/sdk";
import { describeCall, isToolUse, textOf } from "../../kit/anthropic/blocks.ts";
import { client } from "../../kit/anthropic/client.ts";
import { type Model, realModel, recording } from "../../kit/anthropic/fakes.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { newTraceFile, readTrace, type TraceEnv } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { cyan, dim } from "../../kit/term.ts";
import { type After, type Before, type Check, runGated } from "./gated.ts";

export type LiveRun = {
  reason: string;
  turns: number;
  cost: number;
  /** Calls the gate denied. */
  denied: number;
  /** Calls skipped: an earlier call in their turn was denied, or the run was stopped. */
  skipped: number;
  /** Times the check sent the model back. */
  checks: number;
  /** The model's last words. */
  answer: string;
  trace: string;
};

export async function live(opts: {
  label: string;
  env: TraceEnv;
  system: string;
  prompt: string | Anthropic.MessageParam;
  history?: Anthropic.MessageParam[];
  tools: Anthropic.ToolUnion[];
  execute: Execute;
  before?: Before;
  after?: After;
  check?: Check;
  maxTurns?: number;
  afterDeny?: "run" | "skip";
  signal?: AbortSignal;
  remind?: (turn: number) => string | undefined;
  /** The model to record. Defaults to the real API. */
  model?: Model;
  /** Where to record. Defaults to a new file in traces/raw/. Pass one to find it after a crash. */
  trace?: string;
  quiet?: boolean;
}): Promise<LiveRun> {
  const trace = opts.trace ?? newTraceFile(opts.label);
  const model = recording(opts.model ?? realModel(client), trace, { env: opts.env });
  const run: LiveRun = { reason: "", turns: 0, cost: 0, denied: 0, skipped: 0, checks: 0, answer: "", trace };
  const say = (line: string) => opts.quiet || console.log(line);
  const check = opts.check;
  const remind = opts.remind;

  const outcome = await runGated({
    model,
    prompt: opts.prompt,
    history: opts.history,
    system: opts.system,
    tools: opts.tools,
    execute: opts.execute,
    maxTurns: opts.maxTurns ?? 20,
    before: opts.before,
    after: opts.after,
    afterDeny: opts.afterDeny,
    signal: opts.signal,
    remind:
      remind &&
      ((turn) => {
        const note = remind(turn);
        if (note) say(`   ⟲ system: ${note}`);
        return note;
      }),
    check:
      check &&
      (() => {
        const feedback = check();
        if (feedback) say(`   ⟲ ${feedback}`);
        return feedback;
      }),
    onTurn: ({ turn, response, results, decisions }) => {
      run.cost += cost(response.usage, response.model) ?? 0;
      response.content.filter(isToolUse).forEach((call, i) => {
        const decision = decisions[i];
        const result = results[i];
        say(`${dim(`${turn}`.padStart(2))} ${describeCall(call)}`);
        if (decision && !decision.allow && decision.skipped) {
          run.skipped++;
          say(`   ✗ skipped: ${preview(decision.reason)}`);
        } else if (decision && !decision.allow) {
          run.denied++;
          say(`   ✗ denied: ${preview(decision.reason)}`);
        } else {
          say(dim(`   ${result?.is_error ? "✗ " : "→ "}${preview(typeof result?.content === "string" ? result.content : "")}`));
        }
      });
      if (!results.length) {
        run.answer = textOf(response);
        say(cyan(run.answer || `(no answer: stopped with ${response.stop_reason})`));
      }
    },
  });
  run.reason = outcome.reason;
  run.turns = outcome.turns;
  run.checks = outcome.checks;
  return run;
}

/** What a trace cost: every recorded call, including one whose turn a crash cut short. */
export const traceCost = (file: string) =>
  readTrace(file).reduce((sum, r) => sum + (r.response ? (cost(r.response.usage, r.response.model) ?? 0) : 0), 0);

const preview = (text: string, max = 130) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};
