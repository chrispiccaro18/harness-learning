// Prompt caching as a wrapper around any model (lesson 05b).
//
// It marks the system prompt and turns on automatic caching for the growing
// conversation. That's the combination 05b measured for agent loops. It's free
// below 512 tokens and pays from the second request on. The fields it adds
// (`cache_control`) are Anthropic's, but the file only imports types.
import type Anthropic from "@anthropic-ai/sdk";
import type { Model, Request } from "../../kit/anthropic/fakes.ts";

const EPHEMERAL: Anthropic.CacheControlEphemeral = { type: "ephemeral" };

export function withCaching(model: Model): Model {
  return (request: Request) =>
    model({
      ...request,
      ...(typeof request.system === "string" ? { system: [{ type: "text", text: request.system, cache_control: EPHEMERAL }] } : {}),
      cache_control: EPHEMERAL,
    });
}
