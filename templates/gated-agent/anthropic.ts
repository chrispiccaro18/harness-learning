// The Anthropic wiring for `templates/gated-agent/`: plugs the real API,
// JSONL trace recording, prompt caching, and `kit/anthropic/gated.ts` (`runGated`)
// into `agent.ts`.
import { client } from "../../kit/anthropic/client.ts";
import { realModel, recording } from "../../kit/anthropic/fakes.ts";
import { runGated } from "../../kit/anthropic/gated.ts";
import { newTraceFile, type TraceEnv } from "../../kit/anthropic/trace.ts";
import { createGatedAgent, type GatedAgentConfig, type GatedAsk } from "./agent.ts";
import { withCaching } from "./caching.ts";

export function claudeGatedAgent<Ctx = void>(
  config: Omit<GatedAgentConfig<Ctx>, "loop" | "model"> & {
    label: string;
    env: TraceEnv;
  },
): { ask: GatedAsk; trace: string } {
  const { label, env, ...rest } = config;
  const trace = newTraceFile(label);
  const model = withCaching(recording(realModel(client), trace, { env }));
  return { ask: createGatedAgent({ ...rest, loop: runGated, model }), trace };
}
