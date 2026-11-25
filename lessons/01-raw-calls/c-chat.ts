// 01c: a chat REPL where you can see and poke at all of the harness's state.
//
//   ./run lessons/01-raw-calls/c-chat.ts
//   ./run lessons/01-raw-calls/c-chat.ts --system "You are a grumpy pirate."
//   ./run lessons/01-raw-calls/c-chat.ts --load traces/raw/<file>.jsonl
//
// The harness state is the three `let`s below. Every API call is appended to a
// trace file, and /load rebuilds the conversation from that file. The trace is
// what persists; the session is derived from it.
import type Anthropic from "@anthropic-ai/sdk";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { printBlocks } from "../../kit/anthropic/blocks.ts";
import { client, MODEL, main } from "../../kit/anthropic/client.ts";
import { appendTrace, newTraceFile, type TraceRecord } from "../../kit/anthropic/trace.ts";
import { cost, usageLine } from "../../kit/anthropic/usage.ts";

const HELP = `commands:
  /show            the exact system + messages the next request will send
  /tokens          tokens and cost of every call so far
  /forget          wipe the transcript and start a new trace file
  /undo            drop the last exchange from the END of the transcript
  /user <text>     append a user message WITHOUT sending it (pair with /forge)
  /forge <text>    append an assistant reply the model never wrote
  /system <text>   attach an operator instruction to your next message
  /load <file>     resume a conversation from a trace file
  /help            this list
  /quit            exit (Ctrl+D works too)`;

const { values } = parseArgs({
  options: { system: { type: "string" }, load: { type: "string" } },
});

// ── the entire state of this harness ────────────────────────────────────────
let system: Anthropic.MessageCreateParams["system"] = values.system; // frozen per session
let messages: Anthropic.MessageParam[] = [];
let calls: Anthropic.Message[] = []; // every response, for /tokens
let traceFile = newTraceFile("chat");
let pendingSystem: string | undefined;

async function say(text: string): Promise<void> {
  const before = messages.length;
  messages.push({ role: "user", content: text });
  if (pendingSystem) {
    // Mid-conversation system message: an operator instruction appended to the
    // transcript instead of editing the top-level `system` (which would
    // rewrite history). It has to come right after a user message.
    messages.push({ role: "system", content: pendingSystem });
    pendingSystem = undefined;
  }

  const request: Anthropic.MessageCreateParamsNonStreaming = {
    model: MODEL,
    max_tokens: 16000,
    thinking: { type: "adaptive", display: "summarized" },
    ...(system ? { system } : {}),
    messages: [...messages],
  };

  const started = Date.now();
  try {
    const response = await client.messages.create(request);
    const ms = Date.now() - started;
    appendTrace(traceFile, { ts: new Date().toISOString(), ms, request, response });
    messages.push({ role: "assistant", content: response.content });
    calls.push(response);
    printBlocks(response);
    const total = calls.reduce((sum, m) => sum + (cost(m.usage, m.model) ?? 0), 0);
    console.log(usageLine(response, ms), `\x1b[2m(session $${total.toFixed(5)})\x1b[0m`);
  } catch (err) {
    const ms = Date.now() - started;
    const status = err instanceof Error && "status" in err ? Number(err.status) : undefined;
    const message = err instanceof Error ? err.message : String(err);
    appendTrace(traceFile, { ts: new Date().toISOString(), ms, request, error: { status, message } });
    messages.length = before; // roll back so the transcript stays valid
    console.error(`request failed (${status ?? "no status"}): ${message}`);
  }
}

function load(file: string): void {
  const records = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as TraceRecord);
  const last = records.findLast((r) => r.response);
  if (!last?.response) throw new Error(`no successful calls in ${file}`);
  system = last.request.system;
  messages = [...last.request.messages, { role: "assistant", content: last.response.content }];
  calls = records.flatMap((r) => (r.response ? [r.response] : []));
  traceFile = file; // keep appending: it's the same session
  console.log(`loaded ${messages.length} messages from ${records.length} trace records`);
}

// Signatures are long opaque strings; shorten them so /show stays readable.
const shortenSignatures = (key: string, value: unknown) =>
  key === "signature" && typeof value === "string" ? `${value.slice(0, 12)}…(${value.length} chars)` : value;

function command(input: string): boolean {
  const [cmd = "", ...rest] = input.split(" ");
  const arg = rest.join(" ").trim();
  switch (cmd) {
    case "/show":
      console.log(JSON.stringify({ system, messages }, shortenSignatures, 2));
      break;
    case "/tokens": {
      calls.forEach((m, i) =>
        console.log(`#${i + 1}  in=${m.usage.input_tokens}  out=${m.usage.output_tokens}  $${(cost(m.usage, m.model) ?? 0).toFixed(5)}`),
      );
      const total = calls.reduce((sum, m) => sum + (cost(m.usage, m.model) ?? 0), 0);
      console.log(`${calls.length} calls, $${total.toFixed(5)} total`);
      break;
    }
    case "/forget":
      messages = [];
      calls = [];
      traceFile = newTraceFile("chat");
      console.log(`transcript wiped. new trace: ${traceFile}`);
      break;
    case "/undo": {
      const lastUser = messages.findLastIndex((m) => m.role === "user");
      if (lastUser === -1) console.log("nothing to undo");
      else console.log(`dropped ${messages.splice(lastUser).length} messages from the end`);
      break;
    }
    case "/user":
      if (!arg) return usage("/user <text>");
      messages.push({ role: "user", content: arg });
      console.log("appended, not sent. Now /forge the reply you want it to have given.");
      break;
    case "/forge":
      if (!arg) return usage("/forge <text>");
      messages.push({ role: "assistant", content: arg });
      console.log("forged. It's in the transcript now. Will the model own it?");
      break;
    case "/system":
      if (!arg) return usage("/system <text>");
      pendingSystem = arg;
      console.log("queued; it rides along with your next message");
      break;
    case "/load":
      if (!arg) return usage("/load <trace file>");
      load(arg);
      break;
    case "/help":
      console.log(HELP);
      break;
    case "/quit":
      return false;
    default:
      console.log(`unknown command ${cmd}. /help lists them.`);
  }
  return true;
}

function usage(text: string): true {
  console.log(`usage: ${text}`);
  return true;
}

main(async () => {
  if (values.load) load(values.load);
  console.log(`model: ${MODEL}\ntrace: ${traceFile}\n/help for commands`);

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "\nyou> " });
  // Piped input (or Ctrl+D) can close readline while a request is in flight.
  // The buffered lines still arrive below; just stop prompting.
  let closed = false;
  rl.on("close", () => (closed = true));
  const prompt = () => closed || rl.prompt();

  prompt();
  for await (const line of rl) {
    const input = line.trim();
    if (input.startsWith("/")) {
      try {
        if (!command(input)) break;
      } catch (err) {
        console.error(err instanceof Error ? err.message : err);
      }
    } else if (input) {
      await say(input);
    }
    prompt();
  }
  rl.close();
});
