// 02c: several tool calls in one turn, run in parallel, some of them failing.
//
//   ./run lessons/02-agent-loop/c-parallel-and-errors.ts
//   ./run lessons/02-agent-loop/c-parallel-and-errors.ts --sequential
//   ./run lessons/02-agent-loop/c-parallel-and-errors.ts --crash-on-error
//
// The environment is a fake file system with some notes in it. Each read takes
// 700ms, so you can see whether your harness runs calls at the same time. One
// file is unreadable, so you can see what the model does with an error result.
import type Anthropic from "@anthropic-ai/sdk";
import { parseArgs } from "node:util";
import { describeCall, isToolUse, printBlocks } from "../../kit/anthropic/blocks.ts";
import { client, MODEL, main } from "../../kit/anthropic/client.ts";
import { appendTrace, newTraceFile } from "../../kit/anthropic/trace.ts";
import { usageLine } from "../../kit/anthropic/usage.ts";
import { dim } from "../../kit/term.ts";

const { values } = parseArgs({
  options: {
    sequential: { type: "boolean", default: false },
    "crash-on-error": { type: "boolean", default: false },
  },
});

// ── the environment ─────────────────────────────────────────────────────────

const FILES: Record<string, string> = {
  "/notes/trip/flights.txt": "Outbound Tue 9:40am PDX to NRT. Return Sun 4:15pm NRT to PDX. Seats 32A/32B.",
  "/notes/trip/hotels.txt": "Nights 1-3: Shinjuku, near the south exit. Nights 4-5: ryokan in Kyoto, cash only.",
  "/notes/trip/budget.txt": "Total 4,200 USD. Rail pass 480. Ryokan 600 cash.",
  "/notes/trip/todo.txt": "Buy a Suica card. Get yen for the ryokan. Download offline maps. Book the teamLab tickets.",
  "/notes/groceries.txt": "eggs, rice, natto, scallions",
};
const LOCKED = new Set(["/notes/trip/budget.txt"]);
const LATENCY_MS = 700;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function listFiles(dir: string): Promise<string> {
  await sleep(LATENCY_MS);
  const prefix = dir.endsWith("/") ? dir : `${dir}/`;
  const paths = Object.keys(FILES).filter((p) => p.startsWith(prefix));
  if (paths.length === 0) throw new Error(`no such directory: ${dir}`);
  return paths.join("\n");
}

async function readFile(path: string): Promise<string> {
  await sleep(LATENCY_MS);
  if (LOCKED.has(path)) throw new Error(`permission denied: ${path}`);
  const contents = FILES[path];
  if (contents === undefined) throw new Error(`no such file: ${path}`);
  return contents;
}

// ── the harness ─────────────────────────────────────────────────────────────

const tools: Anthropic.Tool[] = [
  {
    name: "list_files",
    description: "List every file path under a directory.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { dir: { type: "string", description: "Directory, e.g. /notes" } },
      required: ["dir"],
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description: "Read one file's contents. To read several files, call this once per file in the same turn.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { path: { type: "string", description: "Full path from list_files" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
];

async function execute(call: Anthropic.ToolUseBlock): Promise<Anthropic.ToolResultBlockParam> {
  const input = call.input as { dir?: string; path?: string };
  try {
    const content =
      call.name === "list_files" ? await listFiles(input.dir!)
      : call.name === "read_file" ? await readFile(input.path!)
      : (() => { throw new Error(`unknown tool: ${call.name}`); })();
    return { type: "tool_result", tool_use_id: call.id, content };
  } catch (err) {
    if (values["crash-on-error"]) throw err; // what a naive harness does
    return { type: "tool_result", tool_use_id: call.id, content: (err as Error).message, is_error: true };
  }
}

main(async () => {
  const traceFile = newTraceFile("parallel");
  console.log(`model: ${MODEL}  ${values.sequential ? "sequential" : "parallel"} tool execution\n`);
  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: "Using my notes in /notes/trip, give me a short briefing on my trip." },
  ];

  for (let turn = 1; turn <= 10; turn++) {
    const request: Anthropic.MessageCreateParamsNonStreaming = { model: MODEL, max_tokens: 16000, tools, messages: [...messages] };
    const started = Date.now();
    const response = await client.messages.create(request);
    appendTrace(traceFile, { ts: new Date().toISOString(), ms: Date.now() - started, request, response });
    messages.push({ role: "assistant", content: response.content });
    console.log(`turn ${turn}  ${usageLine(response, Date.now() - started)}`);

    if (response.stop_reason !== "tool_use") {
      console.log();
      printBlocks(response);
      console.log(dim(`stopped: ${response.stop_reason}  trace: ${traceFile}`));
      return;
    }

    const calls = response.content.filter(isToolUse);
    const toolStart = Date.now();
    const results: Anthropic.ToolResultBlockParam[] = [];
    if (values.sequential) {
      for (const call of calls) results.push(await execute(call));
    } else {
      results.push(...(await Promise.all(calls.map(execute)))); // same order as the calls
    }
    const elapsed = Date.now() - toolStart;

    console.log(`  ${calls.length} call(s) in one turn, ran in ${elapsed}ms (one at a time would be ~${calls.length * LATENCY_MS}ms)`);
    calls.forEach((call, i) => {
      const r = results[i]!;
      const shown = (r.content as string).split("\n").join(", ").slice(0, 70);
      console.log(`  ${describeCall(call)} -> ${r.is_error ? "ERROR: " : ""}${shown}`);
    });
    messages.push({ role: "user", content: results });
  }
  console.log("hit the turn limit");
});
