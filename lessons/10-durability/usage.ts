// Usage and trace helpers every lesson 10 script shares: token, cost and
// latency totals per run, and a model wrapper that records each call to a trace
// file in traces/raw/. Moved out of runtime.ts in walls step 4b; the code is
// unchanged.
import type Anthropic from "@anthropic-ai/sdk";
import { type Model, recording } from "../../kit/anthropic/fakes.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { newTraceFile, type TraceEnv } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";

// ── Shared usage & trace helpers ────────────────────────────────────────────

export type UsageTotals = {
  turns: number;
  calls: number;
  errors: number;
  firstInput: number;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  cost: number;
  ms: number;
};

export function emptyUsage(): UsageTotals {
  return {
    turns: 0,
    calls: 0,
    errors: 0,
    firstInput: 0,
    input: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output: 0,
    cost: 0,
    ms: 0,
  };
}

export function addResponseUsage(
  stats: UsageTotals,
  response: Anthropic.Message,
  callCount: number,
  errorCount: number,
): void {
  const u = response.usage;
  const p = promptTokens(u);
  if (stats.turns === 0) stats.firstInput = p;
  stats.turns += 1;
  stats.calls += callCount;
  stats.errors += errorCount;
  stats.input += p;
  stats.cacheWrite += u.cache_creation_input_tokens ?? 0;
  stats.cacheRead += u.cache_read_input_tokens ?? 0;
  stats.output += u.output_tokens;
  stats.cost += cost(u, response.model) ?? 0;
}

export function sumUsage(items: UsageTotals[]): UsageTotals {
  const out = emptyUsage();
  for (const s of items) {
    if (out.firstInput === 0 && s.firstInput > 0) out.firstInput = s.firstInput;
    out.turns += s.turns;
    out.calls += s.calls;
    out.errors += s.errors;
    out.input += s.input;
    out.cacheWrite += s.cacheWrite;
    out.cacheRead += s.cacheRead;
    out.output += s.output;
    out.cost += s.cost;
    out.ms += s.ms;
  }
  return out;
}

export function wrapRecordedModel(
  base: Model,
  label: string,
  env: TraceEnv,
  record = true,
): { model: Model; trace: string } {
  if (!record) return { model: base, trace: "" };
  const trace = newTraceFile(label);
  return { model: recording(base, trace, { env }), trace };
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
