// origin: lessons/03-fake-model/shared.ts@aa473b1
// users: field/customer-ops/orchestrator.ts, lessons/01-raw-calls/c-chat.ts, field/customer-ops/reviewer.ts
//
// Traces: one JSON line per API call, in traces/raw/ (gitignored).
//
// The request is exactly what you sent and the response is exactly what came
// back. Every record is self-contained: the request carries the whole
// conversation up to that call. A trace is append-only and outlives the code
// that wrote it.
import type Anthropic from "@anthropic-ai/sdk";
import { fileURLToPath } from "node:url";
import { appendJsonl, readJsonl } from "../jsonl.ts";

/** The environment's config (or a pointer to it), so a trace can reproduce or resume a run. */
export type TraceEnv = { kind: string; [key: string]: unknown };

export type TraceRecord<Env extends TraceEnv = TraceEnv> = {
  ts: string;
  ms: number;
  /**
   * Which run this call belongs to. `recording` uses the trace file's name,
   * so it's the same on every call in one file and different across files.
   * Lesson 07's notes on failed runs name the run by it.
   */
  trace_id?: string;
  /** The call's place in its run: 1, 2, 3… Timestamps can tie, and this can't. */
  seq?: number;
  /** Anthropic's ID for the request (the `request-id` header): what support asks for. */
  request_id?: string | null;
  env?: Env;
  request: Anthropic.MessageCreateParamsNonStreaming;
  response?: Anthropic.Message;
  error?: { status?: number; message: string };
};

const TRACE_DIR = fileURLToPath(new URL("../../traces/raw/", import.meta.url));

/** A fresh trace path: traces/raw/<ISO timestamp>-<label>.jsonl */
export function newTraceFile(label: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${TRACE_DIR}${stamp}-${label}.jsonl`;
}

export function appendTrace(file: string, record: TraceRecord): void {
  appendJsonl(file, record);
}

export function readTrace<Env extends TraceEnv = TraceEnv>(file: string): TraceRecord<Env>[] {
  return readJsonl<TraceRecord<Env>>(file);
}

/**
 * Rebuild the transcript from a trace: the last successful request's messages
 * plus the reply it got. Returns null if no call ever succeeded.
 */
export function loadTrace(file: string) {
  const records = readTrace(file);
  const last = records.findLast((r) => r.response);
  if (!last?.response) return null;
  const messages: Anthropic.MessageParam[] = [
    ...last.request.messages,
    { role: "assistant", content: last.response.content },
  ];
  const calls = records.flatMap((r) => (r.response ? [r.response] : []));
  return { system: last.request.system, messages, calls };
}
