// Prompt caching as a wrapper around any model (lesson 05b).
//
// Marks the system prompt and turns on automatic caching for the growing
// conversation. Only imports types so the core stays runtime-free.
import type Anthropic from "@anthropic-ai/sdk";
import type { Model, Request } from "../../kit/anthropic/fakes.ts";

const EPHEMERAL: Anthropic.CacheControlEphemeral = { type: "ephemeral" };

export function withCaching(model: Model): Model {
  return (request: Request) =>
    model({
      ...request,
      ...(typeof request.system === "string"
        ? { system: [{ type: "text", text: request.system, cache_control: EPHEMERAL }] }
        : {}),
      cache_control: EPHEMERAL,
    });
}
