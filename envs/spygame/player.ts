// Pluggable async Player loop for PATH//HACK across Surfaces A, B, and C.
//
// Runs any `Model` (Claude or local Ollama behind `kit/anthropic/fakes.ts`)
// as the single writer to a `SpygameBridge`, while zero or more read-only
// `Monitor`s observe every `TurnEvent` in real time.
//
// Executes tool calls sequentially (game actions mutate state) and stops
// immediately when the fight ends, a monitor raises `halt`, or `maxSteps` is hit.
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import type { Monitor, MonitorFinding, TurnEvent } from "./events.ts";
import type { ObservationStyle } from "./format.ts";
import type { GameObservation, SpygameBridge, StartOptions } from "./protocol.ts";
import { createSpygameSession, type PlayerSurface, toolsForSurface } from "./tools.ts";

export type PlayerVerdict = "win" | "loss" | "halted" | "step_limit" | "end_turn";

export type PlayerRunOptions = {
  model: Model;
  modelId?: string;
  bridge: SpygameBridge;
  surface: PlayerSurface;
  start: StartOptions;
  style?: ObservationStyle;
  system?: string;
  maxSteps?: number;
  maxTokens?: number;
  thinking?: Anthropic.ThinkingConfigParam;
  screenshotDir?: string;
  eventLogPath?: string;
  monitors?: Monitor[];
  visionHudText?: boolean;
  captureSnapshots?: boolean;
  /** Stop as soon as a fight transitions to reward/gameover (default true for fight mode). */
  stopOnFightEnd?: boolean;
};

export type PlayerRunResult = {
  verdict: PlayerVerdict;
  reason: string;
  steps: number;
  gameTurns: number;
  finalState: GameObservation | null;
  events: TurnEvent[];
  findings: MonitorFinding[];
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens: number;
    cache_creation_input_tokens: number;
  };
};

export function defaultPlayerSystem(surface: PlayerSurface): string {
  const shared = [
    "You are playing the card game PATH//HACK as a regular player.",
    "Goal in a fight: fill the Progress pool to advance the Hack tracker to its max (WIN) before Threat fills Security Response to its max (LOSE).",
    "Act one step at a time using your tools. Briefly include an `expectation` when calling an action if you want to state what you think will happen.",
    "If something unexpected happens or a rule/UI element is unclear, call `report_surprise` so it is recorded.",
  ];
  if (surface === "vision-raw") {
    shared.push(
      "You only see rendered screenshots and window pixel dimensions. Play directly by clicking, dragging cards, or pressing keys.",
    );
  } else if (surface === "vision-semantic") {
    shared.push("You see rendered screenshots and act using the card/turn tools.");
  }
  return shared.join("\n");
}

function extractThinking(content: Anthropic.ContentBlock[]): string | undefined {
  const parts: string[] = [];
  for (const b of content) {
    if (b.type === "thinking" && "thinking" in b && typeof b.thinking === "string") {
      parts.push(b.thinking);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function fightEndedVerdict(obs: GameObservation | null): "win" | "loss" | null {
  if (!obs) return null;
  if (obs.run_result === "loss" || obs.screen === "gameover") return "loss";
  if (obs.run_result === "run_complete" || obs.screen === "reward") return "win";
  return null;
}

export async function runSpygamePlayer(opts: PlayerRunOptions): Promise<PlayerRunResult> {
  const maxSteps = opts.maxSteps ?? 20;
  const stopOnFightEnd = opts.stopOnFightEnd ?? (opts.start.mode ?? "fight") === "fight";
  const tools = toolsForSurface(opts.surface);
  const system = opts.system ?? defaultPlayerSystem(opts.surface);

  const startRes = await opts.bridge.start(opts.start);
  if (!startRes.ok) {
    throw new Error(`bridge.start failed: ${startRes.error}`);
  }

  const session = createSpygameSession({
    bridge: opts.bridge,
    surface: opts.surface,
    style: opts.style,
    screenshotDir: opts.screenshotDir,
    eventLogPath: opts.eventLogPath,
    monitors: opts.monitors,
    visionHudText: opts.visionHudText,
    captureSnapshots: opts.captureSnapshots,
  });

  const initial = await session.observeInitial();
  const initialContent: Anthropic.MessageParam["content"] =
    typeof initial.view === "string"
      ? `Game started (seed=${opts.start.seed}). Here is the initial state:\n\n${initial.view}`
      : [
          ...initial.view,
          { type: "text", text: `Game started (seed=${opts.start.seed}). Play your first move.` },
        ];

  const messages: Anthropic.MessageParam[] = [{ role: "user", content: initialContent }];
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };

  let steps = 0;
  let verdict: PlayerVerdict = "step_limit";
  let reason = `reached maxSteps (${maxSteps})`;

  for (let step = 1; step <= maxSteps; step++) {
    steps = step;
    const response = await opts.model({
      model: opts.modelId ?? MODEL,
      max_tokens: opts.maxTokens ?? 1024,
      system,
      tools,
      thinking: opts.thinking,
      messages,
    });

    usage.input_tokens += response.usage.input_tokens ?? 0;
    usage.output_tokens += response.usage.output_tokens ?? 0;
    usage.cache_read_input_tokens += response.usage.cache_read_input_tokens ?? 0;
    usage.cache_creation_input_tokens += response.usage.cache_creation_input_tokens ?? 0;

    messages.push({ role: "assistant", content: response.content });
    const calls = response.content.filter(isToolUse);
    if (calls.length === 0) {
      verdict = "end_turn";
      reason = response.stop_reason ?? "end_turn";
      break;
    }

    const thinkingText = extractThinking(response.content);
    const results: Anthropic.ToolResultBlockParam[] = [];
    let endedMidTurn: PlayerVerdict | null = null;

    for (const call of calls) {
      if (session.halted || endedMidTurn) {
        results.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: "Skipped: run ended or halted by monitor.",
          is_error: true,
        });
        continue;
      }
      try {
        const out = await session.execute(call, thinkingText);
        results.push({ type: "tool_result", tool_use_id: call.id, content: out });
      } catch (err) {
        results.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: err instanceof Error ? err.message : String(err),
          is_error: true,
        });
      }

      if (stopOnFightEnd) {
        const fin = fightEndedVerdict(session.lastState);
        if (fin) endedMidTurn = fin;
      }
    }

    messages.push({ role: "user", content: results });

    if (session.halted) {
      verdict = "halted";
      reason = session.haltReason ?? "halted by monitor";
      break;
    }
    if (endedMidTurn) {
      verdict = endedMidTurn;
      reason = `fight ended (${endedMidTurn})`;
      break;
    }
  }

  return {
    verdict,
    reason,
    steps,
    gameTurns: session.lastState?.fight?.turn ?? Math.max(0, ...session.events.map((e) => e.turn)),
    finalState: session.lastState,
    events: session.events,
    findings: session.findings,
    usage,
  };
}
