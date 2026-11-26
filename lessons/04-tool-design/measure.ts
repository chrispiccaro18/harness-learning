// Run the agent once against the real model and count what it cost. Scripts
// b, c and d compare tool designs with these numbers, so each run is also
// recorded to traces/raw/ for a closer look (or a replay, lesson 03).
import type Anthropic from "@anthropic-ai/sdk";
import { describeCall, textOf } from "../../kit/anthropic/blocks.ts";
import { client } from "../../kit/anthropic/client.ts";
import { realModel, recording } from "../../kit/anthropic/fakes.ts";
import { type Execute, runAgent } from "../../kit/anthropic/loop.ts";
import { newTraceFile, type TraceEnv } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { cyan, dim } from "../../kit/term.ts";

export type Stats = {
  reason: string;
  turns: number;
  calls: number;
  errors: number;
  /** Input tokens on the first request: the prompt plus every tool definition. */
  first: number;
  input: number;
  output: number;
  cost: number;
  answer: string;
};

export async function measure(opts: {
  label: string;
  env: TraceEnv;
  prompt: string;
  system?: string;
  tools: Anthropic.ToolUnion[];
  execute: Execute;
  maxTurns?: number;
  quiet?: boolean;
}): Promise<Stats> {
  const model = recording(realModel(client), newTraceFile(opts.label), { env: opts.env });
  const stats: Stats = { reason: "", turns: 0, calls: 0, errors: 0, first: 0, input: 0, output: 0, cost: 0, answer: "" };
  const say = (line: string) => opts.quiet || console.log(line);

  const outcome = await runAgent({
    model,
    prompt: opts.prompt,
    system: opts.system,
    tools: opts.tools,
    execute: opts.execute,
    maxTurns: opts.maxTurns ?? 15,
    onTurn: ({ turn, response, results }) => {
      if (turn === 1) stats.first = response.usage.input_tokens;
      stats.input += response.usage.input_tokens;
      stats.output += response.usage.output_tokens;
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

/** Print rows as an aligned table. */
export function table(rows: Record<string, string | number>[]): void {
  if (!rows.length) return;
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const width = (c: string) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length));
  const line = (r: Record<string, string | number>) => cols.map((c) => String(r[c] ?? "").padEnd(width(c))).join("  ");
  console.log(dim(line(Object.fromEntries(cols.map((c) => [c, c])))));
  for (const r of rows) console.log(line(r));
}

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
