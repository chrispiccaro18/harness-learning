// What a call cost, and a one-line summary of its usage.
import type Anthropic from "@anthropic-ai/sdk";
import { dim } from "../term.ts";
import { MODEL } from "./client.ts";

// $ per million tokens [input, output]. Haiku's rate is for prompts under 100K
// tokens. Cache writes cost 1.25x input and cache reads 0.1x. Prices change:
// check them when you add a model.
const PRICES: Record<string, [number, number]> = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-5-5": [2, 10],
  "claude-opus-5-5": [4, 20],
};

/** Dollars for one call, or undefined for a model with no price listed (fakes included). */
export function cost(usage: Anthropic.Usage, model: string = MODEL): number | undefined {
  const price = PRICES[model];
  if (!price) return undefined;
  const input =
    usage.input_tokens +
    (usage.cache_creation_input_tokens ?? 0) * 1.25 +
    (usage.cache_read_input_tokens ?? 0) * 0.1;
  return (input * price[0] + usage.output_tokens * price[1]) / 1e6;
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
