// Offline tests for kit/ollama/. Uses fake `fetch` only — never hits localhost:11434.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { recording, type Request } from "../anthropic/fakes.ts";
import { runAgent } from "../anthropic/loop.ts";
import { promptTokens } from "../anthropic/measure.ts";
import { readTrace } from "../anthropic/trace.ts";
import { usageLine } from "../anthropic/usage.ts";
import {
  type CompatNote,
  inspectRequestCompat,
  inspectResponseCompat,
  knownMidSystemPolicy,
} from "./compat.ts";
import { adaptRequest, listModels, normalizeResponse, ollamaModel, showModel } from "./model.ts";

type CapturedHttp = { url: string; method: string; headers: Headers; body: unknown };

function fakeFetch(
  handler: (req: CapturedHttp, callIndex: number) => Response | Promise<Response>,
): { fetch: typeof fetch; calls: CapturedHttp[] } {
  const calls: CapturedHttp[] = [];
  const fn: typeof fetch = async (input, init) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : "GET");
    const headers = new Headers(init?.headers ?? (input instanceof globalThis.Request ? input.headers : undefined));
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const body = rawBody ? JSON.parse(rawBody) : null;
    const captured: CapturedHttp = { url, method, headers, body };
    calls.push(captured);
    return handler(captured, calls.length - 1);
  };
  return { fetch: fn, calls };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("knownMidSystemPolicy maps inspected Ollama renderers and leaves unknown models undefined", () => {
  assert.equal(knownMidSystemPolicy("gemma4:e2b"), "in-place");
  assert.equal(knownMidSystemPolicy("glm47:latest"), "in-place");
  assert.equal(knownMidSystemPolicy("lfm3:latest"), "in-place");
  assert.equal(knownMidSystemPolicy("qwen3:4b"), "as-user");
  assert.equal(knownMidSystemPolicy("deepseek-r1:7b"), "as-user");
  assert.equal(knownMidSystemPolicy("some-custom-model:latest"), undefined);
});

test("adaptRequest keeps mid-conversation system messages in-place when policy is in-place", () => {
  const req: Request = {
    model: "claude-haiku-5-5",
    max_tokens: 128,
    system: "Top-level system prompt.",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "system", content: "One turn left." },
      { role: "user", content: "finish up" },
    ],
  };

  const adapted = adaptRequest(req, { model: "gemma4:e2b" });
  assert.equal(adapted.model, "gemma4:e2b");
  assert.equal(adapted.system, "Top-level system prompt.");
  assert.equal(adapted.messages[2]?.role, "system");
  assert.equal(adapted.messages[2]?.content, "One turn left.");
});

test("adaptRequest rewrites mid-conversation system messages to user under as-user without mutating input", () => {
  const req: Request = {
    model: "claude-haiku-5-5",
    max_tokens: 128,
    messages: [
      { role: "user", content: "hi" },
      { role: "system", content: "Wrap up now." },
      { role: "system", content: [{ type: "text", text: "Block note." }] },
    ],
  };

  const adapted = adaptRequest(req, { model: "qwen3:4b" });
  assert.equal(adapted.model, "qwen3:4b");
  assert.deepEqual(adapted.messages[1], { role: "user", content: "[system]\nWrap up now." });
  assert.deepEqual(adapted.messages[2], {
    role: "user",
    content: [{ type: "text", text: "[system]\nBlock note." }],
  });
  // Original request must not be mutated.
  assert.equal(req.messages[1]?.role, "system");
  assert.equal(req.messages[1]?.content, "Wrap up now.");
});

test("normalizeResponse preserves cache_read_input_tokens and fills missing usage fields", () => {
  const partial = {
    id: "msg_ollama_1",
    type: "message",
    role: "assistant",
    model: "qwen3:4b",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: {
      input_tokens: 42,
      output_tokens: 7,
      cache_read_input_tokens: 30,
    },
  } as unknown as Anthropic.Message;

  const normalized = normalizeResponse(partial);
  assert.equal(normalized.stop_sequence, null);
  assert.equal(normalized.usage.cache_read_input_tokens, 30);
  assert.equal(normalized.usage.cache_creation_input_tokens, null);
  assert.equal(normalized.usage.output_tokens_details, null);
  assert.equal(promptTokens(normalized.usage), 72);
  assert.match(usageLine(normalized), /in=42/);
});

test("inspectRequestCompat and inspectResponseCompat flag what Ollama drops or changes", () => {
  const req: Request = {
    model: "qwen3:4b",
    max_tokens: 256,
    system: [{ type: "text", text: "You help.", cache_control: { type: "ephemeral" } }],
    thinking: { type: "enabled", budget_tokens: 1024 },
    tools: [
      {
        name: "lookup",
        description: "Look up an item.",
        strict: true,
        input_schema: { type: "object", properties: {} },
      },
      { type: "bash_20250124", name: "bash" },
    ],
    messages: [
      { role: "user", content: "hi" },
      { role: "system", content: "Last turn." },
    ],
  };

  const reqFeatures = inspectRequestCompat(req, "as-user").map((n) => n.feature);
  assert.deepEqual(reqFeatures, ["mid_system", "strict", "server_tool", "cache_control", "thinking"]);

  const disabledThinkingReq: Request = {
    model: "gemma4:e2b",
    max_tokens: 128,
    thinking: { type: "disabled" },
    messages: [{ role: "user", content: "hi" }],
  };
  assert.deepEqual(inspectRequestCompat(disabledThinkingReq, "in-place"), []);

  const rawResponse = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "qwen3:4b",
    content: [
      { type: "thinking", thinking: "let me check", signature: "" },
      { type: "text", text: "done" },
    ],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5 },
  } as unknown as Anthropic.Message;

  const resFeatures = inspectResponseCompat(rawResponse).map((n) => n.feature);
  assert.deepEqual(resFeatures, ["unsigned_thinking", "missing_usage_field"]);
});

test("ollamaModel plugs into runAgent and recording over fake fetch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ollama-test-"));
  const compatLog: { phase: string; notes: CompatNote[] }[] = [];
  const { fetch: mockFetch, calls } = fakeFetch((_req, i) => {
    if (i === 0) {
      return jsonResponse({
        id: "msg_ollama_1",
        type: "message",
        role: "assistant",
        model: "qwen3:4b",
        content: [
          { type: "thinking", thinking: "call ping", signature: "" },
          { type: "tool_use", id: "toolu_1", name: "ping", input: { target: "desk" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 50, output_tokens: 12, cache_read_input_tokens: 0 },
      });
    }
    return jsonResponse({
      id: "msg_ollama_2",
      type: "message",
      role: "assistant",
      model: "qwen3:4b",
      content: [{ type: "text", text: "ANSWER: pong" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 45 },
    });
  });

  try {
    const traceFile = join(dir, "ollama-run.jsonl");
    const base = ollamaModel({
      host: "http://localhost:11434",
      model: "qwen3:4b",
      fetch: mockFetch,
      onCompat: (notes, phase) => compatLog.push({ phase, notes }),
    });
    const model = recording(base, traceFile, { env: { kind: "ollama-test", provider: "ollama", model: "qwen3:4b" } });

    const outcome = await runAgent({
      model,
      prompt: "Ping the desk.",
      tools: [
        {
          name: "ping",
          description: "Ping a target.",
          strict: true,
          input_schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
        },
      ],
      execute: (call) => `pong:${(call.input as { target: string }).target}`,
    });

    assert.equal(outcome.reason, "end_turn");
    assert.equal(outcome.turns, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.url, "http://localhost:11434/v1/messages");
    assert.equal(calls[0]?.headers.get("authorization"), "Bearer ollama");
    assert.ok(calls[0]?.headers.get("anthropic-version"));
    assert.equal((calls[0]?.body as { model: string }).model, "qwen3:4b");

    // Second request includes the tool_result from turn 1.
    const secondMessages = (calls[1]?.body as { messages: Anthropic.MessageParam[] }).messages;
    assert.equal(secondMessages.length, 3);
    assert.equal(secondMessages[2]?.role, "user");

    // Compat observer caught `strict` on request and `unsigned_thinking` on response.
    assert.ok(compatLog.some((e) => e.phase === "request" && e.notes.some((n) => n.feature === "strict")));
    assert.ok(compatLog.some((e) => e.phase === "response" && e.notes.some((n) => n.feature === "unsigned_thinking")));

    // Trace was recorded cleanly with normalized usage.
    const records = readTrace(traceFile);
    assert.equal(records.length, 2);
    assert.equal(records[1]?.response?.usage.cache_read_input_tokens, 45);
    assert.equal(records[1]?.response?.usage.cache_creation_input_tokens, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listModels and showModel parse Ollama's native endpoints and report connection errors", async () => {
  const { fetch: okFetch, calls } = fakeFetch((req) => {
    if (req.url.endsWith("/api/tags")) {
      return jsonResponse({
        models: [
          {
            name: "qwen3:4b",
            model: "qwen3:4b",
            size: 2500000000,
            capabilities: ["completion", "tools", "thinking"],
          },
        ],
      });
    }
    return jsonResponse({
      template: "{{ .System }}\n{{ .Prompt }}",
      capabilities: ["completion", "tools", "thinking"],
    });
  });

  const tags = await listModels({ host: "http://localhost:11434/", fetch: okFetch });
  assert.equal(tags.length, 1);
  assert.equal(tags[0]?.name, "qwen3:4b");
  assert.deepEqual(tags[0]?.capabilities, ["completion", "tools", "thinking"]);

  const shown = await showModel("qwen3:4b", { host: "http://localhost:11434", fetch: okFetch });
  assert.match(shown.template ?? "", /\.System/);
  assert.equal(calls[1]?.url, "http://localhost:11434/api/show");
  assert.deepEqual(calls[1]?.body, { model: "qwen3:4b" });

  const failingFetch: typeof fetch = async () => {
    throw new Error("ECONNREFUSED");
  };
  await assert.rejects(
    listModels({ host: "http://localhost:11434", fetch: failingFetch }),
    /Could not reach Ollama at http:\/\/localhost:11434/,
  );
});
