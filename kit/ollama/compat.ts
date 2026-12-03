// origin: none (the Ollama adapter, first written here with lesson 08; CLAUDE.md allows kit/<provider>/ once a second provider is in use)
// users: lessons/08-providers/a-probe.ts, lessons/08-providers/b-compat.ts
//
// What Ollama's Anthropic-compatible endpoint (/v1/messages) drops, ignores,
// or changes, and which mid-conversation `role: "system"` policy each model
// family's renderer needs.
//
// Everything here is pure data inspection: no network calls, so tests and
// harnesses can audit requests and responses offline.
import type Anthropic from "@anthropic-ai/sdk";
import type { Request } from "../anthropic/fakes.ts";

/**
 * How to handle mid-conversation `role: "system"` messages before sending a
 * request to Ollama's `/v1/messages` endpoint:
 *
 * - `"in-place"`: leave `role: "system"` as-is. Safe for renderers that emit
 *   mid-conversation system turns in place (`gemma4`, `glm47`, `lfm3`).
 * - `"as-user"`: rewrite mid-conversation `role: "system"` messages as
 *   `role: "user"` with a `[system]` prefix. Needed when a renderer hoists
 *   system turns to the top (`qwen35`, `deepseek3` — invalidating the KV cache
 *   prefix and changing chronological meaning), drops later system turns
 *   (`qwen3coder`), or drops system turns entirely (`.Prompt`-only templates).
 */
export type MidSystemPolicy = "in-place" | "as-user";

export type CompatNote = {
  feature:
    | "mid_system"
    | "strict"
    | "cache_control"
    | "thinking"
    | "server_tool"
    | "output_config"
    | "unsigned_thinking"
    | "missing_usage_field";
  detail: string;
};

/**
 * Best-effort lookup of the mid-conversation `role: "system"` policy for model
 * families whose Ollama v0.40.18 renderers were inspected before lesson 08.
 * Returns `undefined` for unknown models so callers know to run `a-probe.ts`.
 */
export function knownMidSystemPolicy(modelName: string): MidSystemPolicy | undefined {
  const lower = modelName.toLowerCase();
  if (/(^|\/)(gemma4|glm4\.?7|glm47|lfm3)\b/.test(lower)) return "in-place";
  if (/(^|\/)(qwen3|deepseek)/.test(lower)) return "as-user";
  return undefined;
}

/**
 * Inspect an Anthropic Messages request for features that Ollama's
 * `/v1/messages` converter ignores, drops, or handles differently.
 */
export function inspectRequestCompat(request: Request, policy: MidSystemPolicy): CompatNote[] {
  const notes: CompatNote[] = [];

  const midSystemCount = request.messages.filter((m) => m.role === "system").length;
  if (midSystemCount > 0) {
    notes.push({
      feature: "mid_system",
      detail:
        policy === "as-user"
          ? `${midSystemCount} mid-conversation system message(s) rewritten to role: "user"`
          : `${midSystemCount} mid-conversation system message(s) sent in-place (verify renderer keeps them in place)`,
    });
  }

  const toolLabel = (t: Anthropic.ToolUnion) => ("name" in t ? t.name : t.type);
  const tools = request.tools ?? [];
  const strictTools = tools.filter((t) => "strict" in t && t.strict === true).map(toolLabel);
  if (strictTools.length > 0) {
    notes.push({
      feature: "strict",
      detail: `Ollama ignores tool.strict on ${strictTools.join(", ")}`,
    });
  }

  const serverTools = tools.filter((t) => "type" in t && t.type !== undefined && t.type !== "custom");
  if (serverTools.length > 0) {
    notes.push({
      feature: "server_tool",
      detail: `Anthropic-defined tool(s) (${serverTools.map(toolLabel).join(", ")}) are not implemented by Ollama`,
    });
  }

  if (hasCacheControl(request)) {
    notes.push({
      feature: "cache_control",
      detail: "Ollama ignores cache_control markers (it prefix-caches KV state automatically)",
    });
  }

  if (request.thinking !== undefined && request.thinking.type !== "disabled") {
    notes.push({
      feature: "thinking",
      detail: "Ollama returns thinking text without cryptographic signatures",
    });
  }

  if ("output_config" in request && request.output_config !== undefined) {
    notes.push({
      feature: "output_config",
      detail: "Ollama's /v1/messages converter may ignore output_config fields (effort / structured format)",
    });
  }

  return notes;
}

/**
 * Inspect a response from Ollama's `/v1/messages` endpoint for differences
 * from Anthropic's API (e.g. unsigned thinking blocks, omitted usage fields).
 */
export function inspectResponseCompat(message: Anthropic.Message): CompatNote[] {
  const notes: CompatNote[] = [];

  const unsignedThinking = message.content.filter(
    (b) => b.type === "thinking" && (!("signature" in b) || !b.signature),
  );
  if (unsignedThinking.length > 0) {
    notes.push({
      feature: "unsigned_thinking",
      detail: `${unsignedThinking.length} thinking block(s) have no signature (cannot be replayed back to Anthropic)`,
    });
  }

  const rawUsage = message.usage as unknown as Record<string, unknown> | undefined;
  const missing: string[] = [];
  for (const field of ["cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens_details"]) {
    if (!rawUsage || rawUsage[field] === undefined) missing.push(field);
  }
  if (missing.length > 0) {
    notes.push({
      feature: "missing_usage_field",
      detail: `response.usage omitted ${missing.join(", ")}`,
    });
  }

  return notes;
}

function hasCacheControl(request: Request): boolean {
  if (Array.isArray(request.system) && request.system.some((b) => "cache_control" in b && b.cache_control != null)) {
    return true;
  }
  if ((request.tools ?? []).some((t) => "cache_control" in t && t.cache_control != null)) {
    return true;
  }
  for (const msg of request.messages) {
    if (Array.isArray(msg.content) && msg.content.some((b) => "cache_control" in b && b.cache_control != null)) {
      return true;
    }
  }
  return false;
}
