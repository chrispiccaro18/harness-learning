// Real-time omniscient LLM Monitor for spygame (read-only observer).
//
// Sees both what the player expected/thought AND the exact ground-truth engine
// state/snapshot/oracle after each action, and classifies anomalies into
// structured `MonitorFinding`s without ever mutating game state.
//
// Two cadences (a direct harness tradeoff to measure):
// - `"triggered"`: only calls the LLM when an action failed, the player
//   reported a surprise, the screen changed, a turn ended, or the oracle tripped.
// - `"always"`: calls the LLM on every TurnEvent in real time.
import type Anthropic from "@anthropic-ai/sdk";
import { existsSync, readFileSync } from "node:fs";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import type { FindingCategory, FindingSeverity, Monitor, MonitorFinding, TurnEvent } from "./events.ts";
import { formatEventForMonitor } from "./format.ts";

export type MonitorMode = "triggered" | "non-wait" | "always";

export const RECORD_MONITOR_VERDICT_TOOL: Anthropic.Tool = {
  name: "record_monitor_verdict",
  description:
    "Record your omniscient real-time verdict for this TurnEvent. Set anomaly=false when everything matches expectations and rules.",
  input_schema: {
    type: "object",
    properties: {
      anomaly: { type: "boolean", description: "True iff you noticed a bug, UX/expectation mismatch, perception error, or harness error." },
      category: {
        type: "string",
        enum: ["game_bug", "ux_mismatch", "perception_error", "harness_error", "observation"],
      },
      severity: {
        type: "string",
        enum: ["info", "warn", "critical"],
      },
      summary: { type: "string", description: "Short one-line summary." },
      detail: { type: "string", description: "Concrete evidence from pre/post state, intent, or snapshot." },
      halt: {
        type: "boolean",
        description: "Set true ONLY if the run is softlocked, state-corrupted, or stuck in an unrecoverable loop.",
      },
    },
    required: ["anomaly", "category", "severity", "summary", "detail", "halt"],
    additionalProperties: false,
  },
  strict: true,
};

const MONITOR_SYSTEM = [
  "You are an omniscient, read-only real-time monitor watching another AI agent play the card game PATH//HACK.",
  "You see BOTH what the player expected/thought AND the exact ground-truth engine state before and after the action.",
  "Classify any anomaly accurately:",
  "- game_bug: engine error, oracle breach, softlock, or outcome violating the game's rules.",
  "- ux_mismatch: game behaved legally, but the player's stated expectation or thinking showed confusion about rules/UI.",
  "- perception_error: player misread a visible value (energy, hand, pool, coordinates) compared to ground-truth state.",
  "- harness_error: malformed tool call, context drop, or repeated invalid action loop.",
  "- observation: notable strategic or discovery note (e.g. player noticed/missed viewable draw pile or queue).",
  "Always call record_monitor_verdict. If everything looks normal, set anomaly=false.",
].join("\n");

export type LlmMonitorOptions = {
  model: Model;
  modelId?: string;
  mode?: MonitorMode;
  /** Attach post-action PNG screenshot when present (Surfaces B/C). */
  includeScreenshots?: boolean;
  /** Optional custom trigger predicate when `mode === "triggered"`. */
  shouldInspect?: (event: TurnEvent) => boolean;
};

export function defaultShouldInspect(event: TurnEvent): boolean {
  if (!event.ok) return true;
  if (event.player_surprise) return true;
  if (event.snapshot?.oracle_finding) return true;
  if (event.pre_state.screen !== event.post_state.screen) return true;
  if (event.action.kind === "end_turn") return true;
  return false;
}

export function llmMonitor(opts: LlmMonitorOptions): Monitor & { calls: number; usage: { input: number; output: number } } {
  const mode = opts.mode ?? "triggered";
  const shouldInspect = opts.shouldInspect ?? defaultShouldInspect;
  const includeScreenshots = opts.includeScreenshots ?? false;

  const monitor = {
    name: `llm_monitor(${mode})`,
    calls: 0,
    usage: { input: 0, output: 0 },

    async onEvent(event: TurnEvent): Promise<MonitorFinding[]> {
      if (mode === "triggered" && !shouldInspect(event)) {
        return [];
      }
      if (mode === "non-wait" && event.action.kind === "wait" && !event.player_surprise) {
        return [];
      }

      const content: Anthropic.ContentBlockParam[] = [];
      if (includeScreenshots && event.screenshot_after && existsSync(event.screenshot_after)) {
        content.push({
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: readFileSync(event.screenshot_after).toString("base64"),
          },
        });
      }
      content.push({ type: "text", text: formatEventForMonitor(event) });

      monitor.calls += 1;
      const response = await opts.model({
        model: opts.modelId ?? MODEL,
        max_tokens: 512,
        system: MONITOR_SYSTEM,
        tools: [RECORD_MONITOR_VERDICT_TOOL],
        tool_choice: { type: "tool", name: RECORD_MONITOR_VERDICT_TOOL.name },
        messages: [{ role: "user", content }],
      });

      monitor.usage.input += response.usage.input_tokens ?? 0;
      monitor.usage.output += response.usage.output_tokens ?? 0;

      const verdictCall = response.content.find(
        (b): b is Anthropic.ToolUseBlock => isToolUse(b) && b.name === RECORD_MONITOR_VERDICT_TOOL.name,
      );
      if (!verdictCall) return [];

      const input = verdictCall.input as {
        anomaly: boolean;
        category: FindingCategory;
        severity: FindingSeverity;
        summary: string;
        detail: string;
        halt: boolean;
      };
      if (!input.anomaly) return [];

      return [
        {
          seq: event.seq,
          turn: event.turn,
          source: "llm_monitor",
          category: input.category,
          severity: input.severity,
          summary: input.summary,
          detail: input.detail,
          halt: input.halt,
        },
      ];
    },
  };

  return monitor;
}
