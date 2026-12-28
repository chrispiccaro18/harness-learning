// origin: none (OpenAI adapter behind the Model seam; CLAUDE.md allows kit/<provider>/ once a second provider is in use)
// users: field/chem-erp/compare-providers.ts, scripts/rioja/proxy.ts
//
// OpenAI Chat Completions behind the `Model` seam (kit/anthropic/fakes.ts).
//
// Speaks directly to `/v1/chat/completions` over Node's built-in `fetch` so no
// extra SDK dependency is needed, and converts requests/responses cleanly to
// Anthropic's `Request` / `Anthropic.Message` shapes so `runAgent`, `runGated`,
// `runSubagent`, `measure`, `recording`, and eval sweeps work unchanged.
import type Anthropic from "@anthropic-ai/sdk";
import type { Model, Request } from "../anthropic/fakes.ts";

/** Default OpenAI API base URL. Override with OPENAI_BASE_URL. */
export const OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");

/** Default value model for lab sweeps. Override with OPENAI_MODEL. */
export const OPENAI_MODEL = process.env.OPENAI_MODEL ?? "gpt-6-luna";

export type OpenAIMidSystemPolicy = "system" | "developer" | "user";

export type OpenAIModelOptions = {
  /** Model ID sent to OpenAI (overrides `request.model` when set). Defaults to OPENAI_MODEL. */
  model?: string;
  /** API key (defaults to `process.env.OPENAI_API_KEY`). */
  apiKey?: string;
  /** API base URL (defaults to OPENAI_BASE_URL). */
  baseURL?: string;
  /** How to send mid-conversation `role: "system"` messages (defaults to `"developer"`). */
  midSystem?: OpenAIMidSystemPolicy;
  /** Optional reasoning effort hint (`"low" | "medium" | "high"`). */
  reasoningEffort?: "low" | "medium" | "high";
  /** Custom `fetch` implementation for offline tests or proxies. */
  fetch?: typeof fetch;
  /** Max retries on transient HTTP (408/409/429/5xx) or network errors (defaults to `4`). */
  maxRetries?: number;
  /** Base exponential-backoff delay in milliseconds (defaults to `1000`). */
  retryBaseDelayMs?: number;
  /** Optional sleep hook for deterministic offline tests. */
  sleep?: (ms: number) => Promise<void>;
};

type OpenAIMessage =
  | { role: "system" | "developer"; content: string }
  | { role: "user"; content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
    }
  | { role: "tool"; tool_call_id: string; content: string };

type OpenAITool = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
  };
};

export type OpenAIChatRequest = {
  model: string;
  messages: OpenAIMessage[];
  max_completion_tokens?: number;
  tools?: OpenAITool[];
  tool_choice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } };
  reasoning_effort?: "low" | "medium" | "high";
};

export type OpenAIChatResponse = {
  id?: string;
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        type?: string;
        function: { name: string; arguments: string };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
};

function flattenText(content: string | readonly (Anthropic.ContentBlockParam | Anthropic.TextBlockParam)[]): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const b of content) {
    if (b.type === "text") parts.push(b.text);
  }
  return parts.join("\n");
}

function flattenToolResult(content: Anthropic.ToolResultBlockParam["content"], isError?: boolean): string {
  let text: string;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((b) => (b.type === "text" ? b.text : JSON.stringify(b)))
      .join("\n");
  } else {
    text = "";
  }
  return isError ? `[error] ${text}` : text;
}

/** Pure converter from Anthropic `Request` to an OpenAI `/v1/chat/completions` body. */
export function toOpenAIRequest(
  request: Request,
  opts: Pick<OpenAIModelOptions, "model" | "midSystem" | "reasoningEffort"> = {},
): OpenAIChatRequest {
  const model = opts.model || request.model || OPENAI_MODEL;
  const midSystem = opts.midSystem ?? "developer";
  const messages: OpenAIMessage[] = [];

  if (request.system) {
    const sysText = flattenText(request.system);
    if (sysText) messages.push({ role: "system", content: sysText });
  }

  for (const msg of request.messages) {
    if (msg.role === "system") {
      const sysText = flattenText(msg.content);
      if (midSystem === "user") {
        messages.push({ role: "user", content: `[system]\n${sysText}` });
      } else {
        messages.push({ role: midSystem, content: sysText });
      }
      continue;
    }

    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        messages.push({ role: "user", content: msg.content });
        continue;
      }
      const toolResults = msg.content.filter((b): b is Anthropic.ToolResultBlockParam => b.type === "tool_result");
      const otherBlocks = msg.content.filter((b) => b.type !== "tool_result");

      for (const tr of toolResults) {
        messages.push({
          role: "tool",
          tool_call_id: tr.tool_use_id,
          content: flattenToolResult(tr.content, tr.is_error),
        });
      }

      if (otherBlocks.length > 0) {
        const parts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [];
        for (const b of otherBlocks) {
          if (b.type === "text") {
            parts.push({ type: "text", text: b.text });
          } else if (b.type === "image" && b.source.type === "base64") {
            parts.push({
              type: "image_url",
              image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` },
            });
          }
        }
        if (parts.length === 1 && parts[0]?.type === "text") {
          messages.push({ role: "user", content: parts[0].text });
        } else if (parts.length > 0) {
          messages.push({ role: "user", content: parts });
        }
      }
      continue;
    }

    if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        messages.push({ role: "assistant", content: msg.content });
        continue;
      }
      const textParts: string[] = [];
      const toolCalls: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> = [];
      for (const b of msg.content) {
        if (b.type === "text") {
          textParts.push(b.text);
        } else if (b.type === "tool_use") {
          toolCalls.push({
            id: b.id,
            type: "function",
            function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
          });
        }
        // Anthropic-signed `thinking` / `redacted_thinking` blocks are intentionally omitted.
      }
      messages.push({
        role: "assistant",
        content: textParts.length > 0 ? textParts.join("\n") : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    }
  }

  const tools: OpenAITool[] = [];
  if (Array.isArray(request.tools)) {
    for (const t of request.tools) {
      if ("input_schema" in t && typeof t.name === "string") {
        const schema = { ...(t.input_schema as Record<string, unknown>) };
        const strict = Boolean((t as { strict?: boolean }).strict);
        if (strict && schema.additionalProperties === undefined) {
          schema.additionalProperties = false;
        }
        tools.push({
          type: "function",
          function: {
            name: t.name,
            ...(t.description ? { description: t.description } : {}),
            parameters: schema,
            ...(strict ? { strict: true } : {}),
          },
        });
      }
    }
  }

  let toolChoice: OpenAIChatRequest["tool_choice"];
  if (request.tool_choice) {
    if (request.tool_choice.type === "auto") toolChoice = "auto";
    else if (request.tool_choice.type === "none") toolChoice = "none";
    else if (request.tool_choice.type === "any") toolChoice = "required";
    else if (request.tool_choice.type === "tool") {
      toolChoice = { type: "function", function: { name: request.tool_choice.name } };
    }
  }

  return {
    model,
    messages,
    ...(request.max_tokens ? { max_completion_tokens: request.max_tokens } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    ...(opts.reasoningEffort ? { reasoning_effort: opts.reasoningEffort } : {}),
  };
}

function mapFinishReason(reason: string | null | undefined, hasToolCalls: boolean): Anthropic.Message["stop_reason"] {
  if (reason === "tool_calls" || (hasToolCalls && reason !== "length")) return "tool_use";
  if (reason === "length") return "max_tokens";
  if (reason === "content_filter") return "refusal";
  return "end_turn";
}

function parseToolArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw_arguments: raw };
  }
}

/** Pure converter from OpenAI `/v1/chat/completions` JSON to `Anthropic.Message`. */
export function fromOpenAIResponse(raw: OpenAIChatResponse, fallbackModel: string, requestId?: string | null): Anthropic.Message {
  const choice = raw.choices?.[0];
  const msg = choice?.message;
  const content: Anthropic.ContentBlock[] = [];

  if (typeof msg?.content === "string" && msg.content.length > 0) {
    content.push({ type: "text", text: msg.content, citations: null });
  }
  const toolCalls = msg?.tool_calls ?? [];
  for (const tc of toolCalls) {
    content.push({
      type: "tool_use",
      id: tc.id,
      name: tc.function.name,
      input: parseToolArgs(tc.function.arguments),
      caller: { type: "direct" },
    });
  }

  const totalPrompt = raw.usage?.prompt_tokens ?? 0;
  const cachedTokens = raw.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const uncachedInput = Math.max(0, totalPrompt - cachedTokens);
  const outputTokens = raw.usage?.completion_tokens ?? 0;
  const reasoningTokens = raw.usage?.completion_tokens_details?.reasoning_tokens ?? null;

  const message = {
    id: raw.id ?? "chatcmpl_unknown",
    type: "message",
    role: "assistant",
    model: raw.model ?? fallbackModel,
    content,
    stop_reason: mapFinishReason(choice?.finish_reason, toolCalls.length > 0),
    stop_sequence: null,
    container: null,
    diagnostics: null,
    stop_details: null,
    usage: {
      input_tokens: uncachedInput,
      output_tokens: outputTokens,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: cachedTokens,
      output_tokens_details: reasoningTokens !== null ? { thinking_tokens: reasoningTokens } : null,
    },
  } as Anthropic.Message;

  if (requestId) {
    Object.defineProperty(message, "_request_id", { value: requestId, enumerable: false });
  }
  return message;
}

type OpenAIPrice = { input: number; cacheRead: number; output: number };
const OPENAI_PRICES: Record<string, OpenAIPrice> = {
  "gpt-6-luna": { input: 0.1, cacheRead: 0.01, output: 0.5 },
  "gpt-5.4-nano": { input: 0.2, cacheRead: 0.02, output: 1.25 },
  "gpt-5.4-mini": { input: 0.75, cacheRead: 0.075, output: 4.5 },
  "gpt-5-nano": { input: 0.05, cacheRead: 0.005, output: 0.4 },
  "gpt-5-mini": { input: 0.25, cacheRead: 0.025, output: 2.0 },
};

/** Compute USD cost for an OpenAI call from normalized `Anthropic.Usage`. */
export function openaiCost(
  usage: Pick<Anthropic.Usage, "input_tokens" | "output_tokens" | "cache_read_input_tokens">,
  model: string = OPENAI_MODEL,
): number | undefined {
  const key = Object.keys(OPENAI_PRICES).find((k) => model === k || model.startsWith(`${k}-`));
  const p = key ? OPENAI_PRICES[key] : undefined;
  if (!p) return undefined;
  const read = usage.cache_read_input_tokens ?? 0;
  return (usage.input_tokens * p.input + read * p.cacheRead + usage.output_tokens * p.output) / 1e6;
}

const RETRYABLE_STATUSES = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const MAX_RETRY_DELAY_MS = 30_000;

function retryDelayMs(attempt: number, baseMs: number, retryAfterHeader: string | null): number {
  if (retryAfterHeader) {
    const secs = Number(retryAfterHeader.trim());
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.round(secs * 1000));
    }
  }
  return Math.min(MAX_RETRY_DELAY_MS, baseMs * 2 ** attempt);
}

/**
 * Build a `Model` backed by OpenAI's `/v1/chat/completions` endpoint.
 * Plugs directly into `runAgent`, `runGated`, `measure`, `recording`, and eval sweeps.
 */
export function openaiModel(opts: OpenAIModelOptions = {}): Model {
  const baseURL = (opts.baseURL ?? OPENAI_BASE_URL).replace(/\/+$/, "");
  const fetchFn = opts.fetch ?? fetch;
  const maxRetries = Math.max(0, opts.maxRetries ?? 4);
  const retryBaseDelayMs = Math.max(0, opts.retryBaseDelayMs ?? 1000);
  const sleepFn = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  return async (request: Request): Promise<Anthropic.Message> => {
    const apiKey = opts.apiKey ?? process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY is not set. Add OPENAI_API_KEY to .env or pass apiKey to openaiModel().");
    }

    const payload = toOpenAIRequest(request, {
      model: opts.model ?? OPENAI_MODEL,
      midSystem: opts.midSystem,
      reasoningEffort: opts.reasoningEffort,
    });
    const body = JSON.stringify(payload);

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetchFn(`${baseURL}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body,
        });
      } catch (err) {
        if (attempt >= maxRetries) throw err;
        await sleepFn(retryDelayMs(attempt, retryBaseDelayMs, null));
        continue;
      }

      if (res.ok) {
        const raw = (await res.json()) as OpenAIChatResponse;
        return fromOpenAIResponse(raw, payload.model, res.headers.get("x-request-id"));
      }

      const errText = await res.text().catch(() => "");
      if (RETRYABLE_STATUSES.has(res.status) && attempt < maxRetries) {
        await sleepFn(retryDelayMs(attempt, retryBaseDelayMs, res.headers.get("retry-after")));
        continue;
      }
      throw new Error(`OpenAI /chat/completions failed with HTTP ${res.status}: ${errText.slice(0, 300)}`);
    }
  };
}
