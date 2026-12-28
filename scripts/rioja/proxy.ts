// Local budget-capped Anthropic proxy for `rioja` job steps (Step 4 / Lesson 11c).
//
// Keeps the real `ANTHROPIC_API_KEY` strictly inside the `rioja` daemon process:
// child sweep steps only receive a per-job throwaway placeholder token and
// `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`. The proxy:
//   1. Authenticates the child's placeholder token (`401` otherwise).
//   2. Restricts requests to `POST /v1/messages` (`403` otherwise).
//   3. Enforces `max_usd` mid-step before forwarding (`429` + abort callback).
//   4. Injects the real `x-api-key` on outbound requests, parses token usage
//      (JSON or SSE) from Anthropic's response, and updates live cumulative spend.

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { cost } from "../../kit/anthropic/usage.ts";
import { openaiCost } from "../../kit/openai/model.ts";

export type BudgetProxyHandle = {
  url: string;
  /** OpenAI base URL (`http://<host>:<port>/openai/v1`) when `openaiApiKey` is configured. */
  openaiUrl?: string;
  port: number;
  placeholderToken: string;
  spentUsd(): number;
  calls(): number;
  exceeded(): boolean;
  close(): Promise<void>;
};

export type BudgetProxyOpts = {
  apiKey: string;
  maxUsd: number;
  upstreamUrl?: string;
  /** Optional real OpenAI API key kept inside the daemon; enables `POST /openai/v1/chat/completions`. */
  openaiApiKey?: string;
  openaiUpstreamUrl?: string;
  bindHost?: string;
  /** Optional host advertised in `url` (e.g. `host.containers.internal` for rootless Podman). */
  advertiseHost?: string;
  onSpend?(spentUsd: number): void;
  onBudgetExceeded?(spentUsd: number): void;
  /** Upstream fetch timeout in ms (default: 120_000). */
  upstreamTimeoutMs?: number;
  fetch?: typeof fetch;
};

type UsageShape = {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  iterations?: unknown;
};

const FALLBACK_PRICE_PER_M = { input: 4, output: 20, cacheRead: 0.2 };

/** Compute USD cost from an Anthropic usage object, using a conservative fallback if model is unlisted. */
export function estimateCallUsd(usage: UsageShape | undefined, model: string | undefined): number {
  if (!usage) return 0;
  const input_tokens = usage.input_tokens ?? 0;
  const output_tokens = usage.output_tokens ?? 0;
  const cache_creation_input_tokens = usage.cache_creation_input_tokens ?? 0;
  const cache_read_input_tokens = usage.cache_read_input_tokens ?? 0;
  const known = cost(
    { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, ...(usage.iterations ? { iterations: usage.iterations } : {}) },
    model,
  );
  if (known !== undefined) return known;
  return (
    (input_tokens * FALLBACK_PRICE_PER_M.input +
      cache_creation_input_tokens * FALLBACK_PRICE_PER_M.input * 1.25 +
      cache_read_input_tokens * FALLBACK_PRICE_PER_M.cacheRead +
      output_tokens * FALLBACK_PRICE_PER_M.output) /
    1e6
  );
}

/** Extract `{ model, usage }` from either a standard JSON response or an SSE event stream. */
export function extractUsageFromBody(contentType: string, bodyText: string): { model?: string; usage?: UsageShape } {
  if (contentType.includes("text/event-stream")) {
    let model: string | undefined;
    const usage: UsageShape = {};
    for (const line of bodyText.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const ev = JSON.parse(payload) as {
          type?: string;
          message?: { model?: string; usage?: UsageShape };
          usage?: UsageShape;
        };
        if (ev.type === "message_start" && ev.message) {
          if (ev.message.model) model = ev.message.model;
          if (ev.message.usage) Object.assign(usage, ev.message.usage);
        } else if (ev.type === "message_delta" && ev.usage) {
          Object.assign(usage, ev.usage);
        }
      } catch {}
    }
    return { ...(model ? { model } : {}), ...(Object.keys(usage).length > 0 ? { usage } : {}) };
  }
  try {
    const parsed = JSON.parse(bodyText) as { model?: string; usage?: UsageShape };
    return { ...(parsed.model ? { model: parsed.model } : {}), ...(parsed.usage ? { usage: parsed.usage } : {}) };
  } catch {
    return {};
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

/** Compute USD cost from an OpenAI `/v1/chat/completions` JSON or SSE response body. */
export function estimateOpenAICallUsd(bodyText: string, fallbackModel: string | undefined): number {
  type OpenAIUsage = {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
  const compute = (u: OpenAIUsage | undefined, model: string | undefined): number => {
    if (!u) return 0;
    const totalPrompt = u.prompt_tokens ?? 0;
    const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
    const uncached = Math.max(0, totalPrompt - cached);
    const out = u.completion_tokens ?? 0;
    const known = openaiCost(
      { input_tokens: uncached, output_tokens: out, cache_read_input_tokens: cached },
      model ?? fallbackModel,
    );
    if (known !== undefined) return known;
    return (uncached * FALLBACK_PRICE_PER_M.input + cached * FALLBACK_PRICE_PER_M.cacheRead + out * FALLBACK_PRICE_PER_M.output) / 1e6;
  };

  try {
    const parsed = JSON.parse(bodyText) as { model?: string; usage?: OpenAIUsage };
    return compute(parsed.usage, parsed.model);
  } catch {
    // OpenAI SSE streaming (`stream: true` with `stream_options.include_usage: true`)
    let sseModel: string | undefined;
    let sseUsage: OpenAIUsage | undefined;
    for (const rawLine of bodyText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const chunk = JSON.parse(payload) as { model?: string; usage?: OpenAIUsage };
        if (chunk.model) sseModel = chunk.model;
        if (chunk.usage) sseUsage = chunk.usage;
      } catch {
        // ignore malformed SSE chunk
      }
    }
    return compute(sseUsage, sseModel);
  }
}

/** Start an ephemeral local HTTP proxy that injects `apiKey` (and optional `openaiApiKey`) and enforces `maxUsd` mid-step. */
export async function startBudgetProxy(opts: BudgetProxyOpts): Promise<BudgetProxyHandle> {
  const upstreamBase = (opts.upstreamUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  const openaiUpstreamBase = (opts.openaiUpstreamUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const bindHost = opts.bindHost ?? "127.0.0.1";
  const httpFetch = opts.fetch ?? fetch;
  const placeholderToken = `rioja-proxy-${randomBytes(24).toString("hex")}`;

  let spent = 0;
  let callCount = 0;
  let budgetHit = false;
  let notifiedExceeded = false;

  const triggerExceeded = () => {
    budgetHit = true;
    if (!notifiedExceeded) {
      notifiedExceeded = true;
      opts.onBudgetExceeded?.(Math.round(spent * 1e6) / 1e6);
    }
  };

  const server = createServer(async (req, res) => {
    try {
      const rawXApiKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "";
      const rawAuth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
      const bearerToken = rawAuth.startsWith("Bearer ") ? rawAuth.slice(7).trim() : "";
      const usedBearer = bearerToken !== "" && rawXApiKey === "";
      const providedKey = rawXApiKey || bearerToken;
      if (providedKey !== placeholderToken) {
        sendJson(res, 401, { type: "error", error: { type: "authentication_error", message: "rioja proxy: invalid token" } });
        return;
      }

      const urlPath = (req.url ?? "/").split("?")[0]!;
      const isAnthropicRoute = req.method === "POST" && urlPath === "/v1/messages";
      const isOpenAIRoute = Boolean(opts.openaiApiKey) && req.method === "POST" && urlPath === "/openai/v1/chat/completions";
      if (!isAnthropicRoute && !isOpenAIRoute) {
        sendJson(res, 403, {
          type: "error",
          error: { type: "permission_error", message: `rioja proxy: ${req.method} ${urlPath} is not permitted` },
        });
        return;
      }

      if (budgetHit || spent >= opts.maxUsd) {
        triggerExceeded();
        sendJson(res, 429, {
          type: "error",
          error: {
            type: "rate_limit_error",
            message: `rioja proxy: budget cap $${opts.maxUsd.toFixed(4)} reached (spent $${spent.toFixed(4)})`,
          },
        });
        return;
      }

      const body = await readBody(req);
      let reqModel: string | undefined;
      try {
        reqModel = (JSON.parse(body.toString("utf8")) as { model?: string }).model;
      } catch {}

      const targetUrl = isOpenAIRoute ? `${openaiUpstreamBase}/chat/completions` : `${upstreamBase}${req.url ?? "/v1/messages"}`;
      const forwardHeaders: Record<string, string> = isOpenAIRoute
        ? {
            authorization: `Bearer ${opts.openaiApiKey!}`,
            "content-type": String(req.headers["content-type"] ?? "application/json"),
          }
        : {
            ...(usedBearer ? { authorization: `Bearer ${opts.apiKey}` } : { "x-api-key": opts.apiKey }),
            "content-type": String(req.headers["content-type"] ?? "application/json"),
          };
      if (!isOpenAIRoute) {
        for (const h of ["anthropic-version", "anthropic-beta", "accept"]) {
          const v = req.headers[h];
          if (typeof v === "string") forwardHeaders[h] = v;
        }
      }

      const upstreamTimeoutMs = opts.upstreamTimeoutMs ?? 120_000;
      const upstreamRes = await httpFetch(targetUrl, {
        method: "POST",
        headers: forwardHeaders,
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(upstreamTimeoutMs),
      });
      const resBuf = Buffer.from(await upstreamRes.arrayBuffer());
      const contentType = upstreamRes.headers.get("content-type") ?? "application/json";

      if (upstreamRes.ok) {
        callCount += 1;
        let callUsd = 0;
        if (isOpenAIRoute) {
          callUsd = estimateOpenAICallUsd(resBuf.toString("utf8"), reqModel);
        } else {
          const { model, usage } = extractUsageFromBody(contentType, resBuf.toString("utf8"));
          callUsd = estimateCallUsd(usage, model ?? reqModel);
        }
        if (callUsd > 0) {
          spent += callUsd;
          opts.onSpend?.(Math.round(spent * 1e6) / 1e6);
          if (spent > opts.maxUsd) triggerExceeded();
        }
      }

      const outHeaders: Record<string, string> = {
        "content-type": contentType,
        "content-length": String(resBuf.length),
      };
      const reqId = upstreamRes.headers.get("request-id") ?? upstreamRes.headers.get("x-request-id");
      if (reqId) outHeaders[isOpenAIRoute ? "x-request-id" : "request-id"] = reqId;
      res.writeHead(upstreamRes.status, outHeaders);
      res.end(resBuf);
    } catch (err) {
      // Never leak real API keys in error messages.
      let safeMsg = (err as Error).message.replaceAll(opts.apiKey, "[REDACTED]");
      if (opts.openaiApiKey) safeMsg = safeMsg.replaceAll(opts.openaiApiKey, "[REDACTED]");
      sendJson(res, 502, { type: "error", error: { type: "api_error", message: `rioja proxy upstream error: ${safeMsg}` } });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, bindHost, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const hostForUrl = opts.advertiseHost ?? (bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost);

  const baseUrl = `http://${hostForUrl}:${addr.port}`;
  return {
    url: baseUrl,
    ...(opts.openaiApiKey ? { openaiUrl: `${baseUrl}/openai/v1` } : {}),
    port: addr.port,
    placeholderToken,
    spentUsd: () => Math.round(spent * 1e6) / 1e6,
    calls: () => callCount,
    exceeded: () => budgetHit,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
