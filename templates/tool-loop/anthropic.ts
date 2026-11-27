// The Anthropic wiring: real implementations plugged into agent.ts.
//
// This is the one file in the template with runtime imports from the SDK and
// the kit, like the kit's own split between neutral code and anthropic/.
// It builds the agent you'd normally want: the real API, every request
// recorded to traces/raw/, caching on, and the kit's loop. To use a
// different loop or model, call createAgent yourself instead.
import { client } from "../../kit/anthropic/client.ts";
import { realModel, recording } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { newTraceFile, type TraceEnv } from "../../kit/anthropic/trace.ts";
import { type AgentConfig, type Ask, createAgent } from "./agent.ts";
import { withCaching } from "./caching.ts";

export function claudeAgent(
  config: Omit<AgentConfig, "loop" | "model"> & {
    /** Part of the trace file's name. */
    label: string;
    /** What you'd need to rebuild the world this run happened in: a seed, a data version. */
    env: TraceEnv;
  },
): { ask: Ask; trace: string } {
  const { label, env, ...rest } = config;
  const trace = newTraceFile(label);
  const model = withCaching(recording(realModel(client), trace, { env }));
  return { ask: createAgent({ ...rest, loop: runAgent, model }), trace };
}
