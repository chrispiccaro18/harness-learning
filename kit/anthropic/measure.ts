// origin: lessons/04-tool-design/measure.ts@a939a7e
// users: field/customer-ops/orchestrator.ts, lessons/04-tool-design/b-errors.ts, lessons/04-tool-design/c-one-vs-many.ts
//
// Run the agent once and count what it cost. Lesson 04 compared tool designs
// with these numbers. Each run is also recorded to traces/raw/ for a closer
// look (or a replay, lesson 03). It runs the real model unless you pass
// another: lesson 07's tests run its eval runner on scripted and replayed ones.
import type Anthropic from "@anthropic-ai/sdk";
import { describeCall, textOf } from "./blocks.ts";
import { client } from "./client.ts";
import { type Model, realModel, recording, type Request } from "./fakes.ts";
import { type ExecuteBlocks, runAgent } from "./loop.ts";
import { newTraceFile, type TraceEnv } from "./trace.ts";
import { cost } from "./usage.ts";
import { cyan, dim } from "../term.ts";

export type Stats = {
  reason: string;
  turns: number;
  calls: number;
  errors: number;
  /**
   * Prompt tokens on the first request: the system prompt, every tool
   * definition and the question. Prompt tokens count cached ones too.
   */
  first: number;
  /** Prompt tokens over every request. */
  input: number;
  /** Prompt tokens written to the cache (billed at 1.25x) and read from it (0.1x). */
  cacheWrite: number;
  cacheRead: number;
  output: number;
  cost: number;
  answer: string;
  /** The trace file this run was recorded to, or "" when it wasn't. Read it when a run goes wrong. */
  trace: string;
  /** Each request's usage, in order. */
  usage: Anthropic.Usage[];
};

/** Every prompt token in a request. `input_tokens` alone is only the part that wasn't cached. */
export const promptTokens = (u: Anthropic.Usage) =>
  u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);

export async function measure(opts: {
  label: string;
  env: TraceEnv;
  prompt: string;
  system?: string;
  tools: Anthropic.ToolUnion[];
  execute: ExecuteBlocks;
  maxTurns?: number;
  quiet?: boolean;
  /** Change each request just before it's sent (and recorded): add cache markers, say. */
  prepare?: (request: Request) => Request;
  /** End the run early: see runAgent's `stopWhen`. */
  stopWhen?: (response: Anthropic.Message) => string | undefined;
  /** The model to run. Defaults to the API. */
  model?: Model;
  /** Record the run to traces/raw/. Defaults to true. A test with a fake model has nothing worth keeping. */
  record?: boolean;
}): Promise<Stats> {
  const base = opts.model ?? realModel(client);
  const trace = opts.record === false ? "" : newTraceFile(opts.label);
  const recorded = trace ? recording(base, trace, { env: opts.env }) : base;
  const prepare = opts.prepare;
  const model: Model = prepare ? (request) => recorded(prepare(request)) : recorded;
  const stats: Stats = {
    reason: "",
    turns: 0,
    calls: 0,
    errors: 0,
    first: 0,
    input: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output: 0,
    cost: 0,
    answer: "",
    trace,
    usage: [],
  };
  const say = (line: string) => opts.quiet || console.log(line);

  const outcome = await runAgent({
    model,
    prompt: opts.prompt,
    system: opts.system,
    tools: opts.tools,
    execute: opts.execute,
    maxTurns: opts.maxTurns ?? 15,
    stopWhen: opts.stopWhen,
    onTurn: ({ turn, response, results }) => {
      const u = response.usage;
      stats.usage.push(u);
      if (turn === 1) stats.first = promptTokens(u);
      stats.input += promptTokens(u);
      stats.cacheWrite += u.cache_creation_input_tokens ?? 0;
      stats.cacheRead += u.cache_read_input_tokens ?? 0;
      stats.output += u.output_tokens;
      stats.cost += cost(response.usage, response.model) ?? 0;
      const calls = response.content.filter((b) => b.type === "tool_use");
      stats.calls += calls.length;
      calls.forEach((call, i) => {
        const result = results[i];
        if (result?.is_error) stats.errors++;
        const text = typeof result?.content === "string" ? result.content : "";
        say(`${dim(`${turn}`.padStart(2))} ${describeCall(call)}`);
        say(dim(`   ${result?.is_error ? "✗ " : "→ "}${preview(text)}`));
      });
      if (!results.length) stats.answer = textOf(response);
    },
  });
  stats.reason = outcome.reason;
  stats.turns = outcome.turns;
  say(cyan(stats.answer || `(no answer: stopped with ${outcome.reason})`));
  return stats;
}

const preview = (text: string, max = 110) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** The columns every comparison prints. */
export const row = (s: Stats, ok: boolean) => ({
  ok: ok ? "yes" : "NO",
  turns: s.turns,
  calls: s.calls,
  errors: s.errors,
  "first in": s.first,
  "total in": s.input,
  out: s.output,
  cost: `$${s.cost.toFixed(4)}`,
});
