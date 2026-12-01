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
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import type { FindingCategory, FindingSeverity, Monitor, MonitorFinding, TurnEvent } from "./events.ts";
import { formatEventForMonitor } from "./format.ts";
import type { GameAction, KeyframeCapture } from "./protocol.ts";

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
  if (event.what_happened_reason !== undefined) return true;
  if (event.snapshot?.oracle_finding) return true;
  if (event.pre_state.screen !== event.post_state.screen) return true;
  if (event.action.kind === "end_turn") return true;
  return false;
}

export function llmMonitor(
  opts: LlmMonitorOptions,
): Monitor & { calls: number; usage: { input: number; output: number }; costUsd: number } {
  const mode = opts.mode ?? "triggered";
  const shouldInspect = opts.shouldInspect ?? defaultShouldInspect;
  const includeScreenshots = opts.includeScreenshots ?? false;

  const monitor = {
    name: `llm_monitor(${mode})`,
    calls: 0,
    usage: { input: 0, output: 0 },
    costUsd: 0,

    async onEvent(event: TurnEvent): Promise<MonitorFinding[]> {
      if (mode === "triggered" && !shouldInspect(event)) {
        return [];
      }
      if (mode === "non-wait" && event.action.kind === "wait" && !event.player_surprise && event.what_happened_reason === undefined) {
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
      const modelId = opts.modelId ?? MODEL;
      const response = await opts.model({
        model: modelId,
        max_tokens: 512,
        system: MONITOR_SYSTEM,
        tools: [RECORD_MONITOR_VERDICT_TOOL],
        tool_choice: { type: "tool", name: RECORD_MONITOR_VERDICT_TOOL.name },
        messages: [{ role: "user", content }],
      });

      monitor.usage.input += response.usage.input_tokens ?? 0;
      monitor.usage.output += response.usage.output_tokens ?? 0;
      monitor.costUsd += cost(response.usage, modelId) ?? 0;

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

const VISUAL_CUE_SYSTEM = [
  "You are a strictly visual motion observer watching screenshots from a single player action in a video game.",
  "Compare the chronological mid-action keyframe strip (left-to-right) and/or before/after images with the final settled screen.",
  "Write ONE concise, factual sentence (max 25 words) describing ONLY what visibly moved, animated, flashed, bounced, appeared, or changed on screen.",
  "Do NOT explain game rules, strategy, hidden mechanics, or advise what to do next. Do NOT speculate beyond what is visibly shown.",
  'If nothing visibly moved or changed, reply exactly: "No visible motion or screen change."',
].join("\n");

export type MotionCueContext = {
  action: GameAction;
  beforePath?: string | null;
  stripPath?: string | null;
  settledPath?: string | null;
  keyframes: KeyframeCapture[];
  event: TurnEvent;
};

export type MotionCueGenerator = {
  calls: number;
  usage: { input: number; output: number };
  costUsd: number;
  describe(ctx: MotionCueContext): Promise<string>;
};

function fileSha256(path?: string | null): string | null {
  if (!path || !existsSync(path)) return null;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function pngBlock(path?: string | null): Anthropic.ImageBlockParam | null {
  if (!path || !existsSync(path)) return null;
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: "image/png",
      data: readFileSync(path).toString("base64"),
    },
  };
}

/**
 * Strictly visual 1-line motion cue generator (pixels only, zero game-state leakage).
 * Skips the LLM call when neither keyframes nor before/after pixels changed.
 */
export function visualMotionCueGenerator(opts: { model: Model; modelId?: string }): MotionCueGenerator {
  const modelId = opts.modelId ?? MODEL;
  const gen: MotionCueGenerator = {
    calls: 0,
    usage: { input: 0, output: 0 },
    costUsd: 0,

    async describe(ctx: MotionCueContext): Promise<string> {
      const beforeHash = fileSha256(ctx.beforePath);
      const settledHash = fileSha256(ctx.settledPath);
      const hasStrip = Boolean(ctx.stripPath && existsSync(ctx.stripPath));
      if (!hasStrip && beforeHash && settledHash && beforeHash === settledHash) {
        return "No visible motion or screen change.";
      }

      const content: Anthropic.ContentBlockParam[] = [];
      if (hasStrip) {
        const stripImg = pngBlock(ctx.stripPath);
        if (stripImg) content.push(stripImg);
      } else {
        const beforeImg = pngBlock(ctx.beforePath);
        if (beforeImg) content.push(beforeImg);
      }
      const settledImg = pngBlock(ctx.settledPath);
      if (settledImg) content.push(settledImg);

      if (content.length === 0) {
        return "No visual frames available for this action.";
      }

      const prompt = hasStrip
        ? `Action performed: ${ctx.action.kind}. Image 1 is the mid-action keyframe strip (left-to-right). Image 2 is the final settled screen. Describe what visibly moved or changed in one factual sentence.`
        : `Action performed: ${ctx.action.kind}. Image 1 is before the action; Image 2 is after. Describe what visibly changed in one factual sentence.`;
      content.push({ type: "text", text: prompt });

      gen.calls += 1;
      const response = await opts.model({
        model: modelId,
        max_tokens: 96,
        system: VISUAL_CUE_SYSTEM,
        messages: [{ role: "user", content }],
      });

      gen.usage.input += response.usage.input_tokens ?? 0;
      gen.usage.output += response.usage.output_tokens ?? 0;
      gen.costUsd += cost(response.usage, modelId) ?? 0;

      const text = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      return text || "No visible motion or screen change.";
    },
  };
  return gen;
}
