// 08b: inspect what the Ollama compatibility layer sends, rewrites, and drops.
//
//   ./run lessons/08-providers/b-compat.ts --offline
//   ./run lessons/08-providers/b-compat.ts --model qwen3:4b
//   ./run lessons/08-providers/b-compat.ts --model gemma4:e2b --policy in-place
//
// Like lesson 03d, this wraps `fetch` so you see the exact HTTP request body
// leaving `@anthropic-ai/sdk` and the raw JSON response coming back, side by
// side with the normalized `Anthropic.Message` and compatibility notes.
import type Anthropic from "@anthropic-ai/sdk";
import { parseArgs } from "node:util";
import { main } from "../../kit/anthropic/client.ts";
import type { Request } from "../../kit/anthropic/fakes.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import {
  type CompatNote,
  inspectRequestCompat,
  inspectResponseCompat,
  knownMidSystemPolicy,
  type MidSystemPolicy,
} from "../../kit/ollama/compat.ts";
import { OLLAMA_HOST, ollamaModel } from "../../kit/ollama/model.ts";
import { cyan, dim } from "../../kit/term.ts";

const { values } = parseArgs({
  options: {
    offline: { type: "boolean", default: false },
    model: { type: "string" },
    host: { type: "string", default: OLLAMA_HOST },
    policy: { type: "string" },
  },
});

function buildSampleRequest(modelName: string): Request {
  return {
    model: modelName,
    max_tokens: 256,
    system: [{ type: "text", text: "You are a support desk assistant.", cache_control: { type: "ephemeral" } }],
    tools: [
      {
        name: "get_status",
        description: "Get the current status of a service.",
        strict: true,
        input_schema: {
          type: "object",
          properties: { service: { type: "string" } },
          required: ["service"],
          additionalProperties: false,
        },
      },
    ],
    messages: [
      { role: "user", content: "Check auth." },
      { role: "assistant", content: [{ type: "text", text: "Checking auth now." }] },
      { role: "system", content: "One turn remaining: summarize concisely." },
      { role: "user", content: "What did you find?" },
    ],
  };
}

function fakeOllamaFetch(modelName: string): typeof fetch {
  return async (_input, _init) =>
    new Response(
      JSON.stringify({
        id: "msg_ollama_offline",
        type: "message",
        role: "assistant",
        model: modelName,
        content: [
          { type: "thinking", thinking: "Summarize auth status concisely.", signature: "" },
          { type: "text", text: "Auth is healthy." },
        ],
        stop_reason: "end_turn",
        usage: {
          input_tokens: 84,
          output_tokens: 18,
          cache_read_input_tokens: 40,
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
}

main(async () => {
  if (!values.offline && !values.model) {
    console.log("pick one: --offline  or  --model <ollama-model> [--policy in-place|as-user]");
    process.exitCode = 1;
    return;
  }

  const modelName = values.model ?? "qwen3:4b";
  const policy = (values.policy as MidSystemPolicy | undefined) ?? knownMidSystemPolicy(modelName) ?? "as-user";
  const request = buildSampleRequest(modelName);

  let wireBody: unknown = null;
  let wireRawResponse: unknown = null;
  const innerFetch = values.offline ? fakeOllamaFetch(modelName) : fetch;
  const spyingFetch: typeof fetch = async (input, init) => {
    wireBody = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const res = await innerFetch(input, init);
    wireRawResponse = JSON.parse(await res.clone().text());
    return res;
  };

  const notes: { phase: string; note: CompatNote }[] = [];
  const model = ollamaModel({
    host: values.host,
    model: modelName,
    midSystem: policy,
    fetch: spyingFetch,
    onCompat: (list, phase) => {
      for (const note of list) notes.push({ phase, note });
    },
  });

  console.log(cyan(`Compatibility trace (${values.offline ? "offline fake fetch" : values.host})`));
  console.log(`  model: ${modelName}  midSystem policy: ${policy}\n`);

  const normalized = await model(request);

  console.log(cyan("Wire request messages (after adaptRequest):"));
  for (const m of (wireBody as { messages: Anthropic.MessageParam[] }).messages) {
    console.log(`  - role=${m.role}  content=${JSON.stringify(m.content)}`);
  }

  console.log(cyan("\nCompatibility notes:"));
  const allNotes = [
    ...inspectRequestCompat(request, policy).map((n) => ({ phase: "request", note: n })),
    ...inspectResponseCompat(wireRawResponse as Anthropic.Message).map((n) => ({ phase: "response", note: n })),
  ];
  for (const { phase, note } of allNotes) {
    console.log(`  [${phase}:${note.feature}] ${note.detail}`);
  }
  if (notes.length === 0 && allNotes.length === 0) console.log(dim("  (none)"));

  console.log(cyan("\nUsage (raw wire vs normalized):"));
  console.log(`  raw:        ${JSON.stringify((wireRawResponse as { usage?: unknown }).usage)}`);
  console.log(`  normalized: ${JSON.stringify(normalized.usage)}`);
  console.log(`  promptTokens(normalized.usage) = ${promptTokens(normalized.usage)}`);
});
