// To a harness, a model is just a function: request in, message out.
//
// Make the harness take that function as a parameter and you can swap the
// real API for something free, instant and deterministic:
//
//   realModel(client)   the API. Costs money, and different every run.
//   recording(model)    any model, with every call appended to a trace file.
//   scripted(steps)     replies you write yourself, for testing edge cases.
//   replay(file)        a trace's recorded replies, checking that every request still matches.
import type Anthropic from "@anthropic-ai/sdk";
import { appendTrace, readTrace, type TraceRecord } from "./shared.ts";

export type Request = Anthropic.MessageCreateParamsNonStreaming;
export type Model = (request: Request) => Promise<Anthropic.Message>;

// ── the real one ────────────────────────────────────────────────────────────

export const realModel =
  (client: Anthropic): Model =>
  (request) =>
    client.messages.create(request);

/** Wrap any model so each call is appended to a trace, with `extra` fields (like `env`) on every record. */
export function recording(model: Model, file: string, extra: Pick<TraceRecord, "env"> = {}): Model {
  return async (request) => {
    const started = Date.now();
    const response = await model(request);
    appendTrace(file, { ts: new Date().toISOString(), ms: Date.now() - started, ...extra, request, response });
    return response;
  };
}

// ── scripted: you write the replies ─────────────────────────────────────────

let fakeIds = 0;

/** Build a reply the way the API would. A reply with calls stops with "tool_use" unless you say otherwise. */
export function reply(opts: {
  text?: string;
  calls?: { name: string; input: unknown }[];
  stop?: Anthropic.StopReason;
}): Anthropic.Message {
  const content: Anthropic.ContentBlock[] = [];
  if (opts.text) content.push({ type: "text", text: opts.text, citations: null });
  for (const call of opts.calls ?? []) {
    content.push({ type: "tool_use", id: `toolu_fake_${++fakeIds}`, name: call.name, input: call.input, caller: { type: "direct" } });
  }
  return {
    id: `msg_fake_${++fakeIds}`,
    type: "message",
    role: "assistant",
    model: "fake",
    content,
    stop_reason: opts.stop ?? (opts.calls?.length ? "tool_use" : "end_turn"),
    stop_sequence: null,
    stop_details: null,
    container: null,
    diagnostics: null,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      cache_creation: null,
      inference_geo: null,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: null,
      speed: null,
    },
  };
}

/** A step is a canned reply, or a function that looks at the request and decides. */
export type Step = Anthropic.Message | ((request: Request) => Anthropic.Message);

/** Answers call N with step N. Keeps a copy of every request so tests can inspect what the harness sent. */
export function scripted(steps: Step[]): Model & { requests: Request[] } {
  const requests: Request[] = [];
  const model: Model = async (request) => {
    requests.push(structuredClone(request));
    const step = steps[requests.length - 1];
    if (!step) throw new Error(`script exhausted: the harness made call #${requests.length}, only ${steps.length} scripted`);
    return typeof step === "function" ? step(request) : step;
  };
  return Object.assign(model, { requests });
}

// ── replay: a trace's replies, in order ─────────────────────────────────────

/** The harness asked for something the trace can't answer. Its message says exactly where. */
export class ReplayError extends Error {}

/**
 * Answer each call with the next recorded response, but only if the request
 * is exactly what was recorded. If the harness now sends something different
 * (another prompt, tool description, tool result or model id), the recorded
 * response no longer answers it. Replay stops and says where they differ.
 */
export function replay(file: string): Model & { used: () => number; total: number } {
  const records = readTrace(file).filter((r) => r.response);
  let i = 0;
  const model: Model = async (request) => {
    const record = records[i];
    if (!record) throw new ReplayError(`replay exhausted: the harness made call #${i + 1}, the trace has ${records.length}`);
    const diff = firstDifference(record.request, request);
    if (diff) {
      throw new ReplayError(
        `replay diverged on call #${i + 1} at ${diff.path}\n  recorded: ${diff.recorded}\n  now:      ${diff.now}`,
      );
    }
    i++;
    return record.response!;
  };
  return Object.assign(model, { used: () => i, total: records.length });
}

/** The first place two JSON values differ, ignoring key order. null when they match. */
export function firstDifference(
  recorded: unknown,
  now: unknown,
  path = "request",
): { path: string; recorded: string; now: string } | null {
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
  if (isObject(recorded) && isObject(now) && Array.isArray(recorded) === Array.isArray(now)) {
    for (const key of new Set([...Object.keys(recorded), ...Object.keys(now)])) {
      const child = Array.isArray(recorded) ? `${path}[${key}]` : `${path}.${key}`;
      const diff = firstDifference(recorded[key], now[key], child);
      if (diff) return diff;
    }
    return null;
  }
  if (recorded === now) return null;
  const show = (v: unknown) => (v === undefined ? "(missing)" : JSON.stringify(v).slice(0, 200));
  return { path, recorded: show(recorded), now: show(now) };
}
