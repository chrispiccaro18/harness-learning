// origin: none (the Ollama adapter, first written here with lesson 08; CLAUDE.md allows kit/<provider>/ once a second provider is in use)
// users: lessons/08-providers/a-probe.ts, lessons/08-providers/c-guardrails.ts, lessons/09-composition/d-mixed-models.ts
//
// Ollama behind the `Model` seam (kit/anthropic/fakes.ts).
//
// Ollama v0.40+ exposes an Anthropic-compatible endpoint at `/v1/messages`, so
// we can drive it through `@anthropic-ai/sdk` with `baseURL: OLLAMA_HOST` and
// swap it into `runAgent`, `measure`, `recording` and lesson 07's eval runner
// without inventing a provider-agnostic message layer.
//
// What this adapter owns:
// - Per-model handling of mid-conversation `role: "system"` messages
//   (`in-place` vs `as-user`), since Ollama's endpoint keeps them as-is while
//   individual model renderers may hoist or drop them.
// - Normalizing missing optional/nullable usage fields so `promptTokens()` and
//   `usageLine()` work without special cases.
// - Optional `onCompat` callback so scripts can surface what Ollama drops.
import Anthropic from "@anthropic-ai/sdk";
import type { Model, Request } from "../anthropic/fakes.ts";
import {
  type CompatNote,
  inspectRequestCompat,
  inspectResponseCompat,
  knownMidSystemPolicy,
  type MidSystemPolicy,
} from "./compat.ts";

/** Default local Ollama server URL. Override with OLLAMA_HOST. */
export const OLLAMA_HOST = (process.env.OLLAMA_HOST ?? "http://localhost:11434").replace(/\/+$/, "");

export type OllamaModelOptions = {
  /** Model tag to send to Ollama (overrides `request.model` when set). */
  model?: string;
  /** Ollama server base URL (defaults to OLLAMA_HOST). */
  host?: string;
  /**
   * How to send mid-conversation `role: "system"` messages. Defaults to the
   * known policy for `model`, or `"as-user"` when the model's renderer hasn't
   * been verified to keep them in place.
   */
  midSystem?: MidSystemPolicy;
  /** Prefix prepended when rewriting `role: "system"` under `"as-user"`. */
  systemPrefix?: string;
  /** Custom `fetch` implementation (for offline tests or raw HTTP tracing). */
  fetch?: typeof fetch;
  /** Optional observer notified of compatibility notes on each request/response. */
  onCompat?: (notes: CompatNote[], phase: "request" | "response") => void;
};

/**
 * Pure request adapter: applies the target model override (if set) and the
 * mid-conversation `role: "system"` policy without mutating the input request.
 */
export function adaptRequest(
  request: Request,
  opts: { model?: string; midSystem?: MidSystemPolicy; systemPrefix?: string } = {},
): Request {
  const model = opts.model || request.model;
  const policy = opts.midSystem ?? knownMidSystemPolicy(model) ?? "as-user";
  const prefix = opts.systemPrefix ?? "[system]\n";

  const messages: Anthropic.MessageParam[] = request.messages.map((msg) => {
    if (msg.role !== "system" || policy === "in-place") return msg;
    return rewriteSystemAsUser(msg, prefix);
  });

  return {
    ...request,
    model,
    messages,
  };
}

function rewriteSystemAsUser(msg: Anthropic.MessageParam, prefix: string): Anthropic.MessageParam {
  if (typeof msg.content === "string") {
    return { role: "user", content: `${prefix}${msg.content}` };
  }
  const blocks: Anthropic.ContentBlockParam[] = msg.content.map((block, index) => {
    if (index === 0 && block.type === "text") {
      return { ...block, text: `${prefix}${block.text}` };
    }
    return block;
  });
  if (blocks.length === 0 || blocks[0]?.type !== "text") {
    blocks.unshift({ type: "text", text: prefix.trimEnd() });
  }
  return { role: "user", content: blocks };
}

/**
 * Fill in nullable fields that Ollama's `/v1/messages` response may omit so
 * downstream Anthropic-typed helpers (`promptTokens`, `usageLine`) never see
 * unexpected `undefined` values while preserving real numbers like
 * `cache_read_input_tokens`.
 */
export function normalizeResponse(message: Anthropic.Message): Anthropic.Message {
  const usage = message.usage ?? ({ input_tokens: 0, output_tokens: 0 } as Anthropic.Usage);
  return {
    ...message,
    stop_sequence: message.stop_sequence ?? null,
    usage: {
      ...usage,
      input_tokens: usage.input_tokens ?? 0,
      output_tokens: usage.output_tokens ?? 0,
      cache_creation_input_tokens: usage.cache_creation_input_tokens ?? null,
      cache_read_input_tokens: usage.cache_read_input_tokens ?? null,
      output_tokens_details: usage.output_tokens_details ?? null,
    },
  };
}

/**
 * Build a `Model` backed by Ollama's `/v1/messages` endpoint.
 * Plugs directly into `runAgent`, `measure`, `recording`, and eval sweeps.
 */
export function ollamaModel(opts: OllamaModelOptions = {}): Model {
  const host = (opts.host ?? OLLAMA_HOST).replace(/\/+$/, "");
  const client = new Anthropic({
    baseURL: host,
    apiKey: "ollama",
    maxRetries: 0,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });

  return async (request: Request): Promise<Anthropic.Message> => {
    const targetModel = opts.model || request.model;
    const policy = opts.midSystem ?? knownMidSystemPolicy(targetModel) ?? "as-user";

    if (opts.onCompat) {
      const reqNotes = inspectRequestCompat(request, policy);
      if (reqNotes.length > 0) opts.onCompat(reqNotes, "request");
    }

    const adapted = adaptRequest(request, {
      model: opts.model,
      midSystem: policy,
      systemPrefix: opts.systemPrefix,
    });

    const raw = await client.messages.create(adapted);

    if (opts.onCompat) {
      const resNotes = inspectResponseCompat(raw);
      if (resNotes.length > 0) opts.onCompat(resNotes, "response");
    }

    return normalizeResponse(raw);
  };
}

// ── Native Ollama inspection endpoints (/api/tags, /api/show) ───────────────

export type OllamaTag = {
  name: string;
  model: string;
  size: number;
  details?: {
    family?: string;
    families?: string[];
    parameter_size?: string;
    quantization_level?: string;
    context_length?: number;
  };
  capabilities?: string[];
};

export type OllamaShow = {
  template?: string;
  parameters?: string;
  capabilities?: string[];
  details?: OllamaTag["details"];
};

/** List models installed on the Ollama server (`/api/tags`). */
export async function listModels(
  opts: { host?: string; fetch?: typeof fetch } = {},
): Promise<OllamaTag[]> {
  const host = (opts.host ?? OLLAMA_HOST).replace(/\/+$/, "");
  const fn = opts.fetch ?? fetch;
  let res: Response;
  try {
    res = await fn(`${host}/api/tags`);
  } catch (err) {
    throw new Error(`Could not reach Ollama at ${host}: ${(err as Error).message}`);
  }
  if (!res.ok) {
    throw new Error(`Ollama /api/tags failed with HTTP ${res.status}`);
  }
  const data = (await res.json()) as { models?: OllamaTag[] };
  return data.models ?? [];
}

/** Fetch a model's template, parameters and capabilities (`/api/show`). */
export async function showModel(
  model: string,
  opts: { host?: string; fetch?: typeof fetch } = {},
): Promise<OllamaShow> {
  const host = (opts.host ?? OLLAMA_HOST).replace(/\/+$/, "");
  const fn = opts.fetch ?? fetch;
  let res: Response;
  try {
    res = await fn(`${host}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
    });
  } catch (err) {
    throw new Error(`Could not reach Ollama at ${host}: ${(err as Error).message}`);
  }
  if (!res.ok) {
    throw new Error(`Ollama /api/show failed for "${model}" with HTTP ${res.status}`);
  }
  return (await res.json()) as OllamaShow;
}
