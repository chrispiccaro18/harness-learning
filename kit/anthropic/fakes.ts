// origin: lessons/03-fake-model/models.ts@aa473b1
// users: field/customer-ops/agents.ts, lessons/03-fake-model/b-record-replay.ts, field/customer-ops/compare-knowledge.ts
//
// To a harness, a model is just a function: request in, message out.
//
// Make the harness take that function as a parameter and you can swap the
// real API for something free, instant and deterministic:
//
//   realModel(client)   the API. Costs money, and different every run.
//   recording(model)    any model, with every call appended to a trace file.
//   scripted(steps)     replies you write yourself, for testing edge cases.
//   replay(file)        a trace's recorded replies, checking that every request still matches.
//
// `Model` is the seam where another provider would plug in later. See
// lessons/03-fake-model/ for how these are used.
import type Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { firstDifference } from "../diff.ts";
import { appendTrace, readTrace, type TraceEnv } from "./trace.ts";

export type Request = Anthropic.MessageCreateParamsNonStreaming;
export type Model = (request: Request) => Promise<Anthropic.Message>;

// ── the real one ────────────────────────────────────────────────────────────

export const realModel =
  (client: Anthropic): Model =>
  (request) =>
    client.messages.create(request);

/**
 * Pure helper that replaces inline base64 image payloads with a short sha256 +
 * byte-length placeholder so multi-turn vision traces stay small without
 * mutating the live request sent to the model.
 */
function redactBase64Images(request: Request): Request {
  const redactBlock = (block: unknown): unknown => {
    if (!block || typeof block !== "object") return block;
    const b = block as Record<string, unknown>;
    if (
      b.type === "image" &&
      b.source &&
      typeof b.source === "object" &&
      (b.source as Record<string, unknown>).type === "base64" &&
      typeof (b.source as Record<string, unknown>).data === "string"
    ) {
      const src = b.source as Record<string, unknown>;
      const raw = src.data as string;
      const hash = createHash("sha256").update(raw).digest("hex").slice(0, 12);
      const bytes = Math.floor((raw.length * 3) / 4);
      return {
        ...b,
        source: {
          ...src,
          data: `<redacted:sha256=${hash},bytes=${bytes}>`,
        },
      };
    }
    if (b.type === "tool_result" && Array.isArray(b.content)) {
      return { ...b, content: b.content.map(redactBlock) };
    }
    return block;
  };

  return {
    ...request,
    messages: request.messages.map((msg) =>
      msg.role === "user" && Array.isArray(msg.content)
        ? { ...msg, content: msg.content.map(redactBlock) as Anthropic.ContentBlockParam[] }
        : msg,
    ),
  };
}

/**
 * Wrap any model so each call is appended to a trace, with `env` on every
 * record. Each record also gets the run's `trace_id` (the file's name, unless
 * you pass one), its `seq` in the run, and the API's request ID when there is
 * one. The SDK attaches that ID as a non-enumerable `_request_id`, so
 * JSON.stringify would drop it if this didn't copy it out.
 *
 * Pass `redactImages: true` on vision runs to replace inline base64 image bytes
 * with a sha256/size placeholder so traces don't grow O(N²) with screenshots.
 */
export function recording(
  model: Model,
  file: string,
  extra: { env?: TraceEnv; traceId?: string; redactImages?: boolean } = {},
): Model {
  const trace_id = extra.traceId ?? basename(file, ".jsonl");
  let seq = 0;
  return async (request) => {
    const started = Date.now();
    const response = await model(request);
    const request_id = (response as { _request_id?: string | null })._request_id;
    appendTrace(file, {
      ts: new Date().toISOString(),
      ms: Date.now() - started,
      trace_id,
      seq: ++seq,
      ...(request_id === undefined ? {} : { request_id }),
      ...(extra.env ? { env: extra.env } : {}),
      request: extra.redactImages ? redactBase64Images(request) : request,
      response,
    });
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
