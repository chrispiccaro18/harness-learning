import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { recording } from "../anthropic/fakes.ts";
import { runAgent } from "../anthropic/loop.ts";
import { readTrace } from "../anthropic/trace.ts";
import {
  fromOpenAIResponse,
  OPENAI_BASE_URL,
  OPENAI_MODEL,
  type OpenAIChatRequest,
  openaiCost,
  openaiModel,
  toOpenAIRequest,
} from "./model.ts";

describe("kit/openai adapter behind the Model seam", () => {
  it("converts Anthropic requests (system, mid-system, tools, tool results, images, thinking) to OpenAI format", () => {
    const req = toOpenAIRequest(
      {
        model: "claude-haiku-5-5",
        max_tokens: 512,
        system: [{ type: "text", text: "Be concise." }],
        tools: [
          {
            name: "lookup",
            description: "Look up an item by id.",
            strict: true,
            input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          },
        ],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Check this screenshot." },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
            ],
          },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "secret thought", signature: "sig_1" },
              { type: "tool_use", id: "call_1", name: "lookup", input: { id: "X-1" } },
            ],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "call_1", content: "not found", is_error: true }],
          },
          { role: "system", content: "One turn left." },
        ],
      },
      { model: "gpt-6-luna", midSystem: "developer", reasoningEffort: "low" },
    );

    assert.equal(req.model, "gpt-6-luna");
    assert.equal(req.max_completion_tokens, 512);
    assert.equal(req.reasoning_effort, "low");
    assert.equal(req.messages[0]?.role, "system");
    assert.equal(req.messages[0]?.content, "Be concise.");
    assert.equal(req.messages[1]?.role, "user");
    assert.ok(Array.isArray(req.messages[1]?.content));
    assert.equal(req.messages[2]?.role, "assistant");
    assert.equal((req.messages[2] as { tool_calls?: unknown[] }).tool_calls?.length, 1);
    assert.equal(req.messages[3]?.role, "tool");
    assert.equal(req.messages[3]?.content, "[error] not found");
    assert.equal(req.messages[4]?.role, "developer");
    assert.equal(req.messages[4]?.content, "One turn left.");
    assert.equal(req.tools?.[0]?.function.strict, true);
    assert.equal(req.tools?.[0]?.function.parameters.additionalProperties, false);
  });

  it("normalizes OpenAI responses, cached token subtraction, reasoning tokens, and malformed tool JSON", () => {
    const msg = fromOpenAIResponse(
      {
        id: "chatcmpl_1",
        model: "gpt-6-luna",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "Checking now.",
              tool_calls: [
                { id: "call_ok", function: { name: "ping", arguments: '{"n":2}' } },
                { id: "call_bad", function: { name: "ping", arguments: "{broken" } },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 200,
          prompt_tokens_details: { cached_tokens: 800 },
          completion_tokens_details: { reasoning_tokens: 50 },
        },
      },
      OPENAI_MODEL,
      "req_abc",
    );

    assert.equal(msg.stop_reason, "tool_use");
    assert.equal(msg.content.length, 3);
    assert.deepEqual((msg.content[1] as { input: unknown }).input, { n: 2 });
    assert.deepEqual((msg.content[2] as { input: unknown }).input, { _raw_arguments: "{broken" });
    assert.equal(msg.usage.input_tokens, 200);
    assert.equal(msg.usage.cache_read_input_tokens, 800);
    assert.equal(msg.usage.output_tokens, 200);
    assert.equal(msg.usage.output_tokens_details?.thinking_tokens, 50);
    assert.equal((msg as { _request_id?: string })._request_id, "req_abc");
  });

  it("runs end-to-end inside runAgent + recording() with a fake fetch and computes openaiCost", async () => {
    const seenBodies: OpenAIChatRequest[] = [];
    let callNum = 0;
    const fakeFetch: typeof fetch = async (url, init) => {
      assert.equal(String(url), `${OPENAI_BASE_URL}/chat/completions`);
      seenBodies.push(JSON.parse(String(init?.body)) as OpenAIChatRequest);
      callNum += 1;
      const body =
        callNum === 1
          ? {
              id: "c1",
              model: "gpt-6-luna",
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [{ id: "tc_1", function: { name: "double", arguments: '{"x":21}' } }],
                  },
                },
              ],
              usage: { prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } },
            }
          : {
              id: "c2",
              model: "gpt-6-luna",
              choices: [{ finish_reason: "stop", message: { role: "assistant", content: "42" } }],
              usage: { prompt_tokens: 600, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 400 } },
            };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json", "x-request-id": `req_${callNum}` },
      });
    };

    const dir = mkdtempSync(join(tmpdir(), "openai-kit-"));
    try {
      const tracePath = join(dir, "run.jsonl");
      const model = recording(openaiModel({ apiKey: "sk-test", model: "gpt-6-luna", fetch: fakeFetch }), tracePath);
      const out = await runAgent({
        model,
        prompt: "Double 21",
        tools: [
          {
            name: "double",
            description: "Multiply x by 2",
            input_schema: { type: "object", properties: { x: { type: "number" } }, required: ["x"] },
          },
        ],
        execute: (call) => String(Number((call.input as { x: number }).x) * 2),
      });

      assert.equal(out.reason, "end_turn");
      assert.equal(out.turns, 2);
      assert.equal(seenBodies.length, 2);
      const trace = readTrace(tracePath);
      assert.equal(trace.length, 2);
      assert.equal(trace[0]?.request_id, "req_1");
      assert.equal(trace[1]?.request_id, "req_2");

      const c = openaiCost(trace[1]!.response!.usage, "gpt-6-luna");
      assert.ok(c !== undefined);
      // 200 uncached @ $0.10/M + 400 cached @ $0.01/M + 10 out @ $0.50/M = $0.000029
      assert.ok(Math.abs(c - 0.000029) < 1e-12);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws a clear error when OPENAI_API_KEY is missing", async () => {
    const prev = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      const model = openaiModel({ fetch: async () => new Response("{}") });
      await assert.rejects(
        model({ model: "gpt-6-luna", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
        /OPENAI_API_KEY is not set/,
      );
    } finally {
      if (prev !== undefined) process.env.OPENAI_API_KEY = prev;
    }
  });
});
