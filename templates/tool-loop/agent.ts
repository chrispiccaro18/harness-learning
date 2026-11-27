// The core of the tool-loop template: an agent built from parts you pass in.
//
// Nothing here runs anything by itself. There's no client, no environment
// variable, no printing and no default domain. Every dependency is a
// parameter, typed strictly, and each one is required, so a fork has to say
// what each one is. The types come from the SDK and the kit as `import type`,
// so they're checked when you compile and gone when you run. agent.test.ts
// checks that this file never gets a runtime import.
//
// anthropic.ts wires real implementations into this. examples/ shows a
// whole agent built from it.
import type Anthropic from "@anthropic-ai/sdk";
import type { Model } from "../../kit/anthropic/fakes.ts";
import type { Execute, Outcome, runAgent, Turn } from "../../kit/anthropic/loop.ts";

/** The loop that drives the model. The kit's runAgent fits, and so would a gated loop (lesson 06). */
export type Loop = typeof runAgent;

/** Everything an agent is made of. */
export type AgentConfig = {
  loop: Loop;
  /** Request in, message out: the real API, a recording of it, or a fake (lesson 03). */
  model: Model;
  /** Keep it the same on every request, or the prompt cache can't help (lesson 05b). */
  system: string;
  tools: Anthropic.ToolUnion[];
  /** Runs one tool call. A throw becomes an error result the model can read. */
  execute: Execute;
  /** The one stop reason the harness owns. */
  maxTurns: number;
  onTurn?: (turn: Turn) => void;
  /** End the run on a response, before its tools run: for output-channel tools like `final_answer`. */
  stopWhen?: (response: Anthropic.Message) => string | undefined;
};

/** Ask one question. Pass an earlier outcome's `messages` as `history` to continue that conversation. */
export type Ask = (prompt: string, history?: Anthropic.MessageParam[]) => Promise<Outcome>;

export function createAgent(config: AgentConfig): Ask {
  const { loop, ...rest } = config;
  return (prompt, history) => loop({ ...rest, prompt, history });
}
