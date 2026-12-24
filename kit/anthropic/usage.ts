// origin: lessons/01-raw-calls/shared.ts@aa473b1
// users: field/customer-ops/orchestrator.ts, lessons/01-raw-calls/a-stateless.ts, field/spygame/monitor.ts
//
// What a call cost, and a one-line summary of its usage.
import type Anthropic from "@anthropic-ai/sdk";
import { dim } from "../term.ts";
import { MODEL } from "./client.ts";

// $ per million tokens. Cache writes (5-minute TTL) cost 1.25x the input
// price. Cache reads have their own price per model. Haiku 5.5 charges 5x
// for the whole request once its prompt is over 100K tokens; the cache-read
// price in that tier is assumed to scale the same way. Prices change: check
// them when you add a model.
type Price = { input: number; output: number; cacheRead: number };
const PRICES: Record<string, Price & { longPrompt?: Price & { over: number } }> = {
  "claude-haiku-5-5": {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    longPrompt: { over: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05 },
  },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2 },
};

/** The token counts cost() needs. The beta API's per-iteration entries have the same fields. */
type Tokens = Pick<Anthropic.Usage, "input_tokens" | "output_tokens" | "cache_creation_input_tokens" | "cache_read_input_tokens">;

/**
 * Dollars for one call, or undefined for a model with no price listed (fakes
 * included). Server-side compaction (beta) reports its own summarizing call
 * in `usage.iterations`, outside the top-level fields, so it's added here.
 */
export function cost(usage: Tokens & { iterations?: unknown }, model: string = MODEL): number | undefined {
  const prices = PRICES[model];
  if (!prices) return undefined;
  const one = (u: Tokens) => {
    const write = u.cache_creation_input_tokens ?? 0;
    const read = u.cache_read_input_tokens ?? 0;
    const prompt = u.input_tokens + write + read;
    const p = prices.longPrompt && prompt > prices.longPrompt.over ? prices.longPrompt : prices;
    return (u.input_tokens * p.input + write * p.input * 1.25 + read * p.cacheRead + u.output_tokens * p.output) / 1e6;
  };
  const iterations = Array.isArray(usage.iterations) ? (usage.iterations as (Tokens & { type?: string })[]) : [];
  return one(usage) + iterations.filter((i) => i.type === "compaction").reduce((sum, i) => sum + one(i), 0);
}

export function usageLine(msg: Anthropic.Message, ms?: number): string {
  const c = cost(msg.usage, msg.model);
  const thinking = msg.usage.output_tokens_details?.thinking_tokens ?? 0;
  const parts = [
    `in=${msg.usage.input_tokens}`,
    `out=${msg.usage.output_tokens}`,
    thinking ? `(thinking=${thinking})` : "",
    `stop=${msg.stop_reason}`,
    ms === undefined ? "" : `${ms}ms`,
    c === undefined ? "" : `$${c.toFixed(5)}`,
  ];
  return dim(parts.filter(Boolean).join("  "));
}
