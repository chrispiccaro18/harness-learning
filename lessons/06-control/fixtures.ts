// What this lesson's tests share: scripted tool calls, and the gated loop
// run against a fresh office with a scripted model. No API calls.
import type Anthropic from "@anthropic-ai/sdk";
import { reply, type Request, scripted } from "../../kit/anthropic/fakes.ts";
import { type Office, OFFICE_TOOLS, officeExecute } from "./actions.ts";
import { runGated } from "./gated.ts";

export type Call = { name: string; input: unknown };

/** A scripted reply that makes these calls, all in one turn. */
export const calls = (...c: Call[]) => reply({ calls: c });
export const close = (id: string): Call => ({ name: "close_ticket", input: { id, resolution: "Fixed by the sync release." } });
export const answer = (id: string, message = "The sync fix is out."): Call => ({ name: "reply_to_ticket", input: { id, message } });
export const refund = (amount: number, ticket_id = "T-0038"): Call => ({
  name: "refund",
  input: { ticket_id, amount_usd: amount, reason: "Double charge" },
});

/** The tool results a request sent back: its last message. */
export const resultsOf = (r: Request) => r.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];

/** A tool call outside the loop. Each gets its own ID: the office treats a repeated ID as a retry. */
let ids = 0;
export const asCall = (c: Call, id = `call_${++ids}`): Anthropic.ToolUseBlock => ({
  type: "tool_use",
  id,
  name: c.name,
  input: c.input,
  caller: { type: "direct" },
});

/** Run a scripted conversation through the gated loop against an office. */
export async function gated(office: Office, steps: Anthropic.Message[], hooks: Partial<Parameters<typeof runGated>[0]> = {}) {
  const model = scripted(steps);
  const outcome = await runGated({ model, prompt: "go", tools: OFFICE_TOOLS, execute: officeExecute(office), ...hooks });
  return { model, outcome };
}

/** b's task: the six open sync bugs on the default desk. */
export const SIX = ["T-0004", "T-0008", "T-0016", "T-0035", "T-0036", "T-0040"];
