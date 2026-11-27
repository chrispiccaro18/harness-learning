// Message threads (beta) as a wrapper around a model: transport, not memory.
//
// With a thread, the API keeps the conversation for a few minutes, so each
// request after the first sends only the new messages. The harness still
// builds the whole conversation every turn (that's runAgent's job), and this
// wrapper decides what actually goes over the wire:
//
//   first request    everything, plus thread: { type: "create" }
//   later requests   only the messages the thread doesn't have yet, plus
//                    thread: { type: "continue", previous_message_id }, with
//                    no system or tools (sending them is a 400)
//   a thread error   send everything again from the harness's own copy, as a
//                    new thread: the replay path the docs say to build from
//                    the start, because threads are best-effort
//
// The harness's transcript stays the source of truth. A thread expires 5
// minutes after its last request, so it never outlives a session.
import type { Model, Request } from "../../kit/anthropic/fakes.ts";

export const THREADS_BETA = "message-threads-2026-08-12";

/** The errors a thread can fail with, where the fix is to replay from your own copy. */
const THREAD_ERRORS = ["thread_not_found", "thread_already_continued", "thread_continue_in_flight"];
export const isThreadError = (err: unknown) => THREAD_ERRORS.some((code) => JSON.stringify((err as { error?: unknown }).error ?? "").includes(code));

export type ThreadStats = { requests: number; replays: number; sent: Request[] };

/**
 * Wrap a model that talks to the beta endpoint. `loseAfter` simulates losing
 * the thread: that request continues from a response the thread has already
 * moved past, which the API refuses, so the wrapper has to replay.
 */
export function threaded(send: Model, opts: { loseAfter?: number } = {}): Model & { stats: ThreadStats } {
  const stats: ThreadStats = { requests: 0, replays: 0, sent: [] };
  let previous: string | undefined;
  let stale: string | undefined;
  let stored = 0; // how many of the harness's messages the thread already holds

  const go = async (request: Request) => {
    stats.sent.push(request);
    return send(request);
  };

  const model: Model = async (request) => {
    stats.requests++;
    const betas = [THREADS_BETA];
    if (previous) {
      const id = opts.loseAfter === stats.requests - 1 && stale ? stale : previous;
      const { system: _system, tools: _tools, messages, ...fixed } = request;
      try {
        const response = await go({ ...fixed, messages: messages.slice(stored), betas, thread: { type: "continue", previous_message_id: id } } as Request);
        [stale, previous, stored] = [previous, response.id, messages.length + 1];
        return response;
      } catch (err) {
        if (!isThreadError(err)) throw err;
        stats.replays++;
      }
    }
    const response = await go({ ...request, betas, thread: { type: "create" } } as Request);
    [stale, previous, stored] = [previous, response.id, request.messages.length + 1];
    return response;
  };
  return Object.assign(model, { stats });
}
