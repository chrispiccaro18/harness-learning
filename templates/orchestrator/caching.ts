// Prompt caching wrapper for the orchestrator lead or Claude specialists (05b).
// Core file: imports types only.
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
