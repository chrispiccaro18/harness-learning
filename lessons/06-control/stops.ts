// How d-stops.ts ends a run before it's done.
//
//   none           it doesn't: the run goes until it finishes (or you press Ctrl-C)
//   limit          the harness's turn limit cuts the run off
//   warn           the same limit, but the turn before, the harness says so
//   interrupt      a clean stop after the nth write, like Ctrl-C: the calls
//                  after it are answered "Not run", so the transcript is whole
//   crash-sent     the process dies after the nth write happened, before the
//                  journal recorded it as done
//   crash-unsent   the process dies after the journal recorded the nth write's
//                  intent, before it happened
//
// A crash is a throw from a hook. The gated loop doesn't catch those, so the
// in-memory transcript is lost, the way it would be if the machine went down.
// What survives is what was written down: the trace, the journal, and the
// world (the office, which stands in for the ticket system and the outbox).
import type Anthropic from "@anthropic-ai/sdk";
import { client } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { type Office, type OfficeOptions, officeExecute, WRITES } from "./actions.ts";
import { type After, allow, type Before } from "./gated.ts";
import { readJournal, recover, type Settled } from "./journal.ts";

export class Crash extends Error {}

export const LAST_TURN =
  "The harness will stop you after your next response, so make it your final answer. Don't start anything you can't " +
  "finish in it. Say what's done and what isn't, so someone can pick up where you left off.";

export const STOPS = ["none", "limit", "warn", "interrupt", "crash-sent", "crash-unsent"] as const;
export type Stop = (typeof STOPS)[number];

/** Turns allowed under `limit` and `warn`: enough to reply to the six customers, not to close their tickets. */
export const TURN_LIMIT = 3;

export type StopHooks = {
  maxTurns?: number;
  remind?: (turn: number) => string | undefined;
  /** Runs after the journal records an intent. */
  before?: Before;
  /** Runs after a write, before the journal records it as done. */
  afterRun?: After;
  /** Runs after the journal records it as done. */
  afterDone?: After;
};

/** The hooks that end a run the given way, at its nth write. */
export function stopHooks(stop: Stop, n: number, controller: AbortController): StopHooks {
  let writes = 0;
  const nth = (call: Anthropic.ToolUseBlock) => WRITES.has(call.name) && ++writes === n;
  switch (stop) {
    case "none":
      return {};
    case "limit":
      return { maxTurns: TURN_LIMIT };
    case "warn":
      return { maxTurns: TURN_LIMIT, remind: (turn) => (turn === TURN_LIMIT - 1 ? LAST_TURN : undefined) };
    case "interrupt":
      return {
        afterDone: (call, result) => {
          if (nth(call)) controller.abort("the user pressed Ctrl-C");
          return result;
        },
      };
    case "crash-sent":
      return {
        afterRun: (call, result) => {
          if (nth(call)) throw new Crash(`the process died after ${call.name} ran, before the journal recorded it`);
          return result;
        },
      };
    case "crash-unsent":
      return {
        before: (call) => {
          if (nth(call)) throw new Crash(`the process died after the journal recorded ${call.name}'s intent, before it ran`);
          return allow;
        },
      };
  }
}

// ── how the next session picks up ───────────────────────────────────────────

export const RESUMES = ["none", "fresh", "visible", "dedupe", "replay"] as const;
export type Resume = (typeof RESUMES)[number];

/** What session 2 starts from: the message it's sent, the history before it, and how its tools run. */
export type Restart = {
  prompt: string | Anthropic.MessageParam;
  history?: Anthropic.MessageParam[];
  execute: Execute;
  /** For `replay`: how each call that was in flight got its result. */
  settled?: Settled[];
};

const RESUMED =
  "The harness restarted after the run stopped. It recovered the results of the calls that were in flight: from its " +
  "journal where it had them, and by running the rest again with their original IDs, which the ticket system never " +
  "carries out twice. Carry on with the task.";

/**
 * Session 2. Every option but `replay` starts a new conversation with the same
 * task. `replay` continues session 1's: the conversation from its trace, plus
 * results for the calls in flight, from the journal or by running them again.
 */
export async function restart(
  resume: Exclude<Resume, "none">,
  ctx: { office: Office; task: string; trace: string; journalFile: string; before?: Before; after?: After; options?: OfficeOptions },
): Promise<Restart> {
  switch (resume) {
    case "fresh":
      return { prompt: ctx.task, execute: officeExecute(ctx.office, ctx.options) };
    case "visible":
      return { prompt: ctx.task, execute: officeExecute(ctx.office, { ...ctx.options, history: true }) };
    case "dedupe":
      return { prompt: ctx.task, execute: officeExecute(ctx.office, { ...ctx.options, dedupe: true }) };
    case "replay": {
      const execute = officeExecute(ctx.office, ctx.options);
      const { messages, settled } = await recover({ trace: ctx.trace, entries: readJournal(ctx.journalFile), execute, before: ctx.before, after: ctx.after });
      // A system message has to follow a user turn. If session 1 ended on its own answer, ask in the user's voice.
      const prompt: Anthropic.MessageParam =
        messages.at(-1)?.role === "user" ? { role: "system", content: RESUMED } : { role: "user", content: `We were cut off. Carry on with the task: ${ctx.task}` };
      return { prompt, history: messages, execute, settled };
    }
  }
}

/**
 * The real model with a task budget: a token allowance the model can see
 * counting down, so it can pace itself. It's advisory, and the server doesn't
 * cut the model off. It's a beta, with a 20,000-token minimum. It counts what
 * the model writes and the tool results it reads, not the history that's sent
 * again on every request.
 */
export const taskBudgetModel =
  (total: number): Model =>
  async (request) =>
    (await client.beta.messages.create({
      ...(request as unknown as Anthropic.Beta.MessageCreateParamsNonStreaming),
      betas: ["task-budgets-2026-03-13"],
      output_config: { ...request.output_config, task_budget: { type: "tokens", total } },
    })) as unknown as Anthropic.Message;
