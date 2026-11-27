// A journal of effects, and resuming a run from it.
//
// A trace records a tool's result only when the next request goes out (it's
// in that request's messages). If the process dies in between, the trace
// can't say whether the call ran. The journal can: it's two hooks.
//
//   before   appends `intent` just before a write runs
//   after    appends `done`, with the result, just after
//
// After a crash, every write call is in one of three states:
//
//   done         the journal has its result. Reuse it.
//   in doubt     `intent` with no `done`. It may or may not have happened.
//   never ran    no entry at all.
//
// recover() rebuilds the conversation from the trace, answers the last turn's
// calls from the journal where it can, and runs the rest again with their
// original call IDs. That's safe only because the office treats a call ID as
// an idempotency key (actions.ts). Without one, an `in doubt` call can't be
// settled by the harness alone: it would have to ask the outside world, or a
// person.
import type Anthropic from "@anthropic-ai/sdk";
import { appendJsonl, readJsonl } from "../../kit/jsonl.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { loadTrace } from "../../kit/anthropic/trace.ts";
import { type After, allow, type Before, runCall } from "./gated.ts";

export type Entry = {
  ts: string;
  phase: "intent" | "done";
  call: string;
  tool: string;
  input: unknown;
  result?: string;
  is_error?: boolean;
};

/** Hooks that journal every call to a tool in `writes`, to an append-only file. */
export function journal(file: string, writes: Set<string>): { before: Before; after: After } {
  const write = (entry: Omit<Entry, "ts">) => appendJsonl(file, { ts: new Date().toISOString(), ...entry });
  return {
    before: (call) => {
      if (writes.has(call.name)) write({ phase: "intent", call: call.id, tool: call.name, input: call.input });
      return allow;
    },
    after: (call, result) => {
      if (writes.has(call.name)) write({ phase: "done", call: call.id, tool: call.name, input: call.input, ...result, result: result.content });
      return result;
    },
  };
}

export const readJournal = (file: string): Entry[] => readJsonl<Entry>(file);

/** How recover() answered each call in flight: from the journal, by retrying one in doubt, or by running one that never started. */
export type Settled = { call: string; tool: string; how: "journal" | "retried" | "ran" };

/**
 * Continue a run that died mid-turn: the trace's conversation, plus results
 * for every call in its last turn. The calls that need running go through
 * the same gates, journal and executor as before.
 */
export async function recover(opts: {
  trace: string;
  entries: Entry[];
  execute: Execute;
  before?: Before;
  after?: After;
}): Promise<{ messages: Anthropic.MessageParam[]; settled: Settled[] }> {
  const loaded = loadTrace(opts.trace);
  if (!loaded) throw new Error(`${opts.trace} has no successful call to resume from.`);
  const messages = loaded.messages;
  const last = loaded.calls.at(-1)!;
  if (last.stop_reason !== "tool_use") return { messages, settled: [] }; // it finished its turn: nothing in flight

  const done = new Map(opts.entries.filter((e) => e.phase === "done").map((e) => [e.call, e]));
  const intended = new Set(opts.entries.filter((e) => e.phase === "intent").map((e) => e.call));
  const results: Anthropic.ToolResultBlockParam[] = [];
  const settled: Settled[] = [];
  for (const call of last.content.filter(isToolUse)) {
    const entry = done.get(call.id);
    if (entry) {
      results.push({ type: "tool_result", tool_use_id: call.id, content: entry.result ?? "", ...(entry.is_error ? { is_error: true } : {}) });
      settled.push({ call: call.id, tool: call.name, how: "journal" });
      continue;
    }
    // In doubt, or never ran. Either way it runs now, with its original ID,
    // so the office won't do a write twice. Reads are always safe to repeat.
    const { result } = await runCall(call, opts);
    results.push({ type: "tool_result", tool_use_id: call.id, ...result });
    settled.push({ call: call.id, tool: call.name, how: intended.has(call.id) ? "retried" : "ran" });
  }
  messages.push({ role: "user", content: results });
  return { messages, settled };
}
