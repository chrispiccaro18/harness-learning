// Helpers shared by the scripts in this lesson only.
//
// This is a COPY of lessons/01-raw-calls/shared.ts plus a few tool helpers at
// the bottom. That's the second time this code has been written, which is the
// kit rule's trigger. Graduating it is an exercise in this lesson's README.
import Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const MODEL = process.env.MODEL ?? "claude-haiku-5-5";
export const client = new Anthropic();

// ── printing ────────────────────────────────────────────────────────────────

export const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
export const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;

/** Print every content block. Thinking is dim; anything unexpected shows its type. */
export function printBlocks(msg: Anthropic.Message): void {
  for (const block of msg.content) {
    if (block.type === "text") console.log(cyan(block.text));
    else if (block.type === "thinking")
      console.log(dim(`thinking: ${block.thinking || "(omitted: only a signature came back)"}`));
    else console.log(dim(`[${block.type} block]`));
  }
}

// $ per million tokens [input, output]. Haiku's rate is for prompts under 100K tokens.
const PRICES: Record<string, [number, number]> = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-5-5": [2, 10],
  "claude-opus-5-5": [4, 20],
};

export function cost(usage: Anthropic.Usage, model: string = MODEL): number | undefined {
  const price = PRICES[model];
  if (!price) return undefined;
  const input =
    usage.input_tokens +
    (usage.cache_creation_input_tokens ?? 0) * 1.25 +
    (usage.cache_read_input_tokens ?? 0) * 0.1;
  return (input * price[0] + usage.output_tokens * price[1]) / 1e6;
}

export function usageLine(msg: Anthropic.Message, ms?: number): string {
  const c = cost(msg.usage, msg.model);
  const thinking = msg.usage.output_tokens_details?.thinking_tokens ?? 0;
  const parts = [
    `in=${msg.usage.input_tokens}`,
    `out=${msg.usage.output_tokens}`,
    thinking ? `(thinking=${thinking})` : "",
    `stop=${msg.stop_reason}`,
    ms === undefined ? "" : `${ms}ms`,
    c === undefined ? "" : `$${c.toFixed(5)}`,
  ];
  return dim(parts.filter(Boolean).join("  "));
}

// ── traces: one JSON line per API call ──────────────────────────────────────
// The request is exactly what you sent; the response is exactly what came back.
// A trace is append-only and outlives the code that wrote it.

export type TraceRecord = {
  ts: string;
  ms: number;
  env?: { kind: string, session_id: string },
  request: Anthropic.MessageCreateParamsNonStreaming;
  response?: Anthropic.Message;
  error?: { status?: number; message: string };
};

const TRACE_DIR = fileURLToPath(new URL("../../traces/raw/", import.meta.url));

export function newTraceFile(label: string): string {
  mkdirSync(TRACE_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${TRACE_DIR}${stamp}-${label}.jsonl`;
}

export function appendTrace(file: string, record: TraceRecord): void {
  appendFileSync(file, JSON.stringify(record) + "\n");
}

/**
 * Rebuild the transcript from a trace: the last successful request's messages
 * plus the reply it got. Returns null when no call ever succeeded (for
 * example, a crash on the very first request).
 */
export function loadTrace(file: string) {
  const records = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TraceRecord);
  const last = records.findLast((r) => r.response);
  if (!last?.response) return null;
  const messages: Anthropic.MessageParam[] = [
    ...last.request.messages,
    { role: "assistant", content: last.response.content },
  ];
  const calls = records.flatMap((r) => (r.response ? [r.response] : []));
  return { system: last.request.system, messages, calls };
}

// ── running a script ────────────────────────────────────────────────────────

/** Run a script's body and turn API errors into one readable line instead of a stack trace. */
export function main(fn: () => Promise<void>): void {
  fn().catch((err: unknown) => {
    if (err instanceof Anthropic.AuthenticationError) {
      console.error("401: no valid credentials. Copy .env.example to .env and set ANTHROPIC_API_KEY.");
    } else if (err instanceof Anthropic.APIError) {
      console.error(`API error ${err.status ?? ""}: ${err.message}`);
    } else if (err instanceof Error && !process.env.ANTHROPIC_API_KEY) {
      // The SDK refuses to send anything when it finds no credentials at all.
      console.error(`${err.message}\n\nCredentials: copy .env.example to .env and set ANTHROPIC_API_KEY.`);
    } else {
      console.error(err);
    }
    process.exitCode = 1;
  });
}

// ── tools ───────────────────────────────────────────────────────────────────

export const isToolUse = (b: Anthropic.ContentBlock): b is Anthropic.ToolUseBlock => b.type === "tool_use";

/** One line per tool call: `guess({"n":500})`. */
export const describeCall = (b: Anthropic.ToolUseBlock) => `${b.name}(${JSON.stringify(b.input)})`;

/** The model's visible text, flattened to one line. */
export const textOf = (msg: Anthropic.Message) =>
  msg.content
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
