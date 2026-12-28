import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { openaiModel } from "../../kit/openai/model.ts";
import { estimateCallUsd, extractUsageFromBody, startBudgetProxy } from "./proxy.ts";

describe("rioja budget-capped Anthropic proxy", () => {
  it("injects the real API key, blocks bad tokens/paths, tracks JSON + SSE spend, and enforces max_usd mid-step", async () => {
    const receivedKeys: string[] = [];
    let upstreamCalls = 0;

    // Fake local Anthropic upstream server (0 network calls).
    const upstream = createServer((req, res) => {
      upstreamCalls += 1;
      receivedKeys.push(String(req.headers["x-api-key"] ?? ""));
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean };
        if (body.stream) {
          const sse = [
            `event: message_start`,
            `data: ${JSON.stringify({ type: "message_start", message: { model: "claude-haiku-5-5", usage: { input_tokens: 100_000, output_tokens: 0 } } })}`,
            ``,
            `event: message_delta`,
            `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 10_000 } })}`,
            ``,
          ].join("\n");
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(sse);
          return;
        }
        // Haiku 5.5: 100k input ($0.01) + 20k output ($0.01) = $0.02 per call
        const payload = JSON.stringify({
          id: `msg_${upstreamCalls}`,
          model: "claude-haiku-5-5",
          usage: { input_tokens: 100_000, output_tokens: 20_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          content: [{ type: "text", text: "ok" }],
        });
        res.writeHead(200, { "content-type": "application/json", "request-id": "req_fake_1" });
        res.end(payload);
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    const spendUpdates: number[] = [];
    const exceededEvents: number[] = [];
    const proxy = await startBudgetProxy({
      apiKey: "sk-ant-real-secret-key",
      maxUsd: 0.03,
      upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
      onSpend: (s) => spendUpdates.push(s),
      onBudgetExceeded: (s) => exceededEvents.push(s),
    });

    try {
      // 1) Wrong placeholder token -> 401, never hits upstream
      const badAuth = await fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": "wrong-token", "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-haiku-5-5" }),
      });
      assert.equal(badAuth.status, 401);
      assert.equal(upstreamCalls, 0);

      // 2) Disallowed endpoint -> 403, never hits upstream
      const badPath = await fetch(`${proxy.url}/v1/models`, {
        method: "GET",
        headers: { "x-api-key": proxy.placeholderToken },
      });
      assert.equal(badPath.status, 403);
      assert.equal(upstreamCalls, 0);

      // 3) Valid JSON call #1 ($0.02 <= $0.03 cap) -> succeeds, real key injected
      const ok1 = await fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": proxy.placeholderToken, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-haiku-5-5" }),
      });
      assert.equal(ok1.status, 200);
      assert.equal(ok1.headers.get("request-id"), "req_fake_1");
      assert.deepEqual(receivedKeys, ["sk-ant-real-secret-key"]);
      assert.equal(proxy.spentUsd(), 0.02);
      assert.equal(proxy.exceeded(), false);
      assert.equal(exceededEvents.length, 0);

      // 4) Valid SSE call #2 ($0.015 -> total $0.035 > $0.03 cap) -> triggers onBudgetExceeded
      const ok2 = await fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": proxy.placeholderToken, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-haiku-5-5", stream: true }),
      });
      assert.equal(ok2.status, 200);
      assert.equal(proxy.spentUsd(), 0.035);
      assert.equal(proxy.exceeded(), true);
      assert.equal(exceededEvents.length, 1);
      assert.equal(spendUpdates.length, 2);

      // 5) Call #3 after budget exceeded -> blocked with 429 before hitting upstream
      const blocked = await fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": proxy.placeholderToken, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-haiku-5-5" }),
      });
      assert.equal(blocked.status, 429);
      assert.equal(upstreamCalls, 2, "call after cap must never reach upstream");
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it("extracts usage from SSE and falls back conservatively for unknown models", () => {
    const sse = `data: {"type":"message_start","message":{"model":"unknown-model","usage":{"input_tokens":1000}}}\ndata: {"type":"message_delta","usage":{"output_tokens":500}}\n`;
    const parsed = extractUsageFromBody("text/event-stream", sse);
    assert.equal(parsed.model, "unknown-model");
    assert.equal(parsed.usage?.input_tokens, 1000);
    assert.equal(parsed.usage?.output_tokens, 500);
    assert.ok(estimateCallUsd(parsed.usage, parsed.model) > 0);
  });

  it("works end-to-end with the real @anthropic-ai/sdk client (Bearer auth) against a fake local upstream", async () => {
    let seenAuth = "";
    const upstream = createServer((req, res) => {
      seenAuth = String(req.headers.authorization ?? req.headers["x-api-key"] ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_sdk_1",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: [{ type: "text", text: "pong" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10_000, output_tokens: 2_000 },
        }),
      );
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const proxy = await startBudgetProxy({
      apiKey: "sk-ant-real-sdk-key",
      maxUsd: 1,
      upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
    });
    try {
      const sdk = new Anthropic({ baseURL: proxy.url, apiKey: proxy.placeholderToken });
      const msg = await sdk.messages.create({
        model: "claude-haiku-5-5",
        max_tokens: 16,
        messages: [{ role: "user", content: "ping" }],
      });
      assert.equal(msg.id, "msg_sdk_1");
      assert.equal(seenAuth, "Bearer sk-ant-real-sdk-key");
      assert.equal(proxy.spentUsd(), 0.002);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it("proxies OpenAI /openai/v1/chat/completions via openaiModel, injects real key, and meters spend", async () => {
    let seenAuth = "";
    const openaiUpstream = createServer((req, res) => {
      seenAuth = String(req.headers.authorization ?? "");
      assert.equal(req.url, "/v1/chat/completions");
      res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_oai_1" });
      res.end(
        JSON.stringify({
          id: "chatcmpl_1",
          model: "gpt-5.4-nano",
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          // 100k uncached ($0.02) + 0 cached + 8k output ($0.01) = $0.03
          usage: { prompt_tokens: 100_000, completion_tokens: 8_000, prompt_tokens_details: { cached_tokens: 0 } },
        }),
      );
    });
    await new Promise<void>((r) => openaiUpstream.listen(0, "127.0.0.1", () => r()));
    const oaiPort = (openaiUpstream.address() as AddressInfo).port;

    const proxy = await startBudgetProxy({
      apiKey: "sk-ant-real",
      openaiApiKey: "sk-oai-real-secret",
      openaiUpstreamUrl: `http://127.0.0.1:${oaiPort}/v1`,
      maxUsd: 0.05,
    });
    try {
      assert.equal(proxy.openaiUrl, `${proxy.url}/openai/v1`);
      const model = openaiModel({
        apiKey: proxy.placeholderToken,
        baseURL: proxy.openaiUrl,
        model: "gpt-5.4-nano",
      });
      const msg = await model({
        model: "gpt-5.4-nano",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      });
      assert.equal(msg.id, "chatcmpl_1");
      assert.equal(seenAuth, "Bearer sk-oai-real-secret");
      assert.equal(proxy.spentUsd(), 0.03);
      assert.equal((msg as { _request_id?: string })._request_id, "req_oai_1");
    } finally {
      await proxy.close();
      await new Promise<void>((r) => openaiUpstream.close(() => r()));
    }
  });

  it("parses OpenAI SSE streaming usage chunks so stream: true cannot bypass max_usd", async () => {
    const { estimateOpenAICallUsd } = await import("./proxy.ts");
    const sseBody = [
      'data: {"id":"chatcmpl_sse","model":"gpt-5.4-nano","choices":[{"delta":{"content":"hi"}}]}',
      "",
      'data: {"id":"chatcmpl_sse","model":"gpt-5.4-nano","choices":[],"usage":{"prompt_tokens":100000,"completion_tokens":8000,"prompt_tokens_details":{"cached_tokens":0}}}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    assert.equal(estimateOpenAICallUsd(sseBody, "gpt-5.4-nano"), 0.03);
  });
});
