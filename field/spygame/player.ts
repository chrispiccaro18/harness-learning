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
import { cost } from "../../kit/anthropic/usage.ts";
import type { Monitor, MonitorFinding, MotionCueGenerator, TurnEvent } from "../../envs/spygame/events.ts";
import type { ObservationStyle } from "../../envs/spygame/format.ts";
import type { GameObservation, SpygameBridge, StartOptions } from "../../envs/spygame/protocol.ts";
import { createSpygameSession } from "../../envs/spygame/session.ts";
import {
  type AnimationVisibility,
  type PlayerSurface,
  toolsForSurface,
  type WhatHappenedMode,
} from "../../envs/spygame/tools.ts";

export type PlayerVerdict =
  | "win"
  | "loss"
  | "tutorial_complete"
  | "tutorial_abandoned"
  | "halted"
  | "step_limit"
  | "end_turn";

export type PlayerRunOptions = {
  model: Model;
  modelId?: string;
  bridge: SpygameBridge;
  surface: PlayerSurface;
  /** Animation visibility arm for rendered surfaces (default `"baseline"`). */
  visibility?: AnimationVisibility;
  /** Payload returned by `what_happened` when `visibility === "what-happened"` (default `"keyframes"`). */
  whatHappenedMode?: WhatHappenedMode;
  /** Optional strictly visual motion-cue generator (for `motion-cue` or `visual-narration`). */
  motionCueGenerator?: MotionCueGenerator;
  /** Optional custom frame offsets for mid-action keyframe capture. */
  keyframeOffsets?: number[];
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
  /** Enable Anthropic ephemeral prompt caching on system, tools, and rolling history prefix (default true). */
  cache?: boolean;
  /** Stop as soon as a fight transitions to reward/gameover (default true for fight mode). */
  stopOnFightEnd?: boolean;
  /** In `mode: "fresh"`, stop cleanly once the player finishes the tutorial and reaches the campaign map (default true for fresh mode). */
  stopOnMap?: boolean;
  /** Max times to nudge the player to keep playing if it stops calling tools before finishing (default 3 for fresh mode, 0 otherwise). */
  maxNudges?: number;
};

export type PlayerRunResult = {
  verdict: PlayerVerdict;
  reason: string;
  steps: number;
  gameTurns: number;
  whatHappenedCalls: number;
  surpriseCalls: number;
  finalState: GameObservation | null;
  events: TurnEvent[];
  findings: MonitorFinding[];
  messages: Anthropic.MessageParam[];
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens: number;
    cache_creation_input_tokens: number;
  };
  costUsd: number;
};

function visibilityPromptLine(visibility: AnimationVisibility, whatHappenedMode: WhatHappenedMode): string | null {
  if (visibility === "keyframes") {
    return "When an action triggers visible animation, you will see a compact chronological mid-action keyframe strip (left-to-right) above the full-resolution settled screen.";
  }
  if (visibility === "what-happened") {
    return whatHappenedMode === "visual-narration"
      ? "You normally see only the settled screen after each action; if something animated too fast or looked unclear, call `what_happened` for a brief factual visual replay."
      : "You normally see only the settled screen after each action; if something animated too fast or looked unclear, call `what_happened` to inspect mid-action keyframes.";
  }
  if (visibility === "motion-cue") {
    return "Each action's settled screenshot is accompanied by a brief factual one-line note of visible on-screen motion.";
  }
  return null;
}

export function freshPlayerSystem(
  surface: PlayerSurface,
  visibility: AnimationVisibility = "baseline",
  whatHappenedMode: WhatHappenedMode = "keyframes",
): string {
  const lines = [
    "You just launched a brand-new video game for the very first time.",
    "You do not know the rules, controls, or setting yet — learn them organically from what you see on screen (dialogue, tutorial prompts, UI, and what happens when you interact).",
    "Keep playing through the entire intro, every tutorial encounter, and any opening coach prompt on the campaign map until the map is clear. Do NOT stop to summarize at interstitial screens like 'Move On'.",
    "Act one step at a time. Include a brief `expectation` on your actions stating what you think will happen.",
    "Whenever something surprises you, feels unclear, or gives you an 'aha' moment about how the game works, call `report_surprise` so it is logged.",
  ];
  if (surface === "vision-raw") {
    lines.push(
      "You only see rendered screenshots and window pixel dimensions. Interact like a human player using `click`, `drag`, `press_key`, or `wait_frames`.",
    );
  }
  const visLine = visibilityPromptLine(visibility, whatHappenedMode);
  if (visLine) lines.push(visLine);
  return lines.join("\n");
}

function withEphemeralCache(
  system: string,
  tools: Anthropic.Tool[],
  messages: Anthropic.MessageParam[],
): {
  system: Anthropic.TextBlockParam[];
  tools: Anthropic.Tool[];
  messages: Anthropic.MessageParam[];
} {
  const cachedSystem: Anthropic.TextBlockParam[] = [
    { type: "text", text: system, cache_control: { type: "ephemeral" } },
  ];
  const cachedTools: Anthropic.Tool[] = tools.map((t, i) =>
    i === tools.length - 1 ? { ...t, cache_control: { type: "ephemeral" } } : t,
  );
  // Place a single rolling breakpoint on the latest user message so the
  // growing screenshot/history prefix is reused on the next turn.
  const cachedMessages: Anthropic.MessageParam[] = messages.map((m, idx) => {
    if (idx !== messages.length - 1 || m.role !== "user") return m;
    if (typeof m.content === "string") {
      return {
        role: "user",
        content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }],
      };
    }
    const blocks = m.content.map((b, bi) =>
      bi === m.content.length - 1 ? { ...b, cache_control: { type: "ephemeral" as const } } : b,
    );
    return { role: "user", content: blocks };
  });
  return { system: cachedSystem, tools: cachedTools, messages: cachedMessages };
}

export function defaultPlayerSystem(
  surface: PlayerSurface,
  visibility: AnimationVisibility = "baseline",
  whatHappenedMode: WhatHappenedMode = "keyframes",
): string {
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
  const visLine = visibilityPromptLine(visibility, whatHappenedMode);
  if (visLine) shared.push(visLine);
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

/**
 * Evaluate campaign-map arrival during `mode: "fresh"`:
 * - Rejects tutorial bypasses (e.g. Menu -> New Run while `intro_stage !== "done"`,
 *   or skipping straight from Cold Open without ever entering a tutorial fight).
 * - Waits while a standing map coach prompt (e.g. `map_intro`) is still visible
 *   so the player reads and dismisses it for the full new-player experience.
 */
function freshMapVerdict(
  obs: GameObservation | null,
  sawFight: boolean,
): { verdict: "tutorial_complete" | "tutorial_abandoned"; reason: string } | null {
  if (!obs || obs.screen !== "map") return null;
  if (obs.intro_stage !== undefined && obs.intro_stage !== null) {
    if (obs.intro_stage !== "done") {
      return {
        verdict: "tutorial_abandoned",
        reason: `reached campaign map without completing tutorial (intro_stage=${obs.intro_stage || "empty"})`,
      };
    }
    if (!sawFight) {
      return {
        verdict: "tutorial_abandoned",
        reason: "reached campaign map without playing tutorial fights (tutorial skipped)",
      };
    }
  }
  if ((obs.coach_tips?.length ?? 0) > 0) {
    return null;
  }
  return {
    verdict: "tutorial_complete",
    reason: "completed tutorial and reached clear campaign map",
  };
}

export async function runSpygamePlayer(opts: PlayerRunOptions): Promise<PlayerRunResult> {
  const maxSteps = opts.maxSteps ?? 20;
  const mode = opts.start.mode ?? "fight";
  const visibility: AnimationVisibility = opts.visibility ?? "baseline";
  const whatHappenedMode: WhatHappenedMode = opts.whatHappenedMode ?? "keyframes";
  const modelId = opts.modelId ?? MODEL;
  const stopOnFightEnd = opts.stopOnFightEnd ?? mode === "fight";
  const stopOnMap = opts.stopOnMap ?? mode === "fresh";
  const maxNudges = opts.maxNudges ?? (mode === "fresh" ? 3 : 0);
  const useCache = opts.cache ?? true;
  const tools = toolsForSurface(opts.surface, visibility);
  const system =
    opts.system ??
    (mode === "fresh"
      ? freshPlayerSystem(opts.surface, visibility, whatHappenedMode)
      : defaultPlayerSystem(opts.surface, visibility, whatHappenedMode));

  const startRes = await opts.bridge.start(opts.start);
  if (!startRes.ok) {
    throw new Error(`bridge.start failed: ${startRes.error}`);
  }

  const session = createSpygameSession({
    bridge: opts.bridge,
    surface: opts.surface,
    visibility,
    whatHappenedMode,
    motionCueGenerator: opts.motionCueGenerator,
    keyframeOffsets: opts.keyframeOffsets,
    style: opts.style,
    screenshotDir: opts.screenshotDir,
    eventLogPath: opts.eventLogPath,
    monitors: opts.monitors,
    visionHudText: opts.visionHudText,
    captureSnapshots: opts.captureSnapshots,
  });

  const initial = await session.observeInitial();
  const introInstruction =
    mode === "fresh"
      ? `Game launched (seed=${opts.start.seed}). Play through the full intro and all tutorial encounters until you reach the campaign map.`
      : `Game started (seed=${opts.start.seed}). Play your first move.`;
  const initialContent: Anthropic.MessageParam["content"] =
    typeof initial.view === "string"
      ? `${introInstruction}\n\n${initial.view}`
      : [...initial.view, { type: "text", text: introInstruction }];

  const messages: Anthropic.MessageParam[] = [{ role: "user", content: initialContent }];
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  let costUsd = 0;

  let steps = 0;
  let nudges = 0;
  let sawFight = initial.obs.screen === "fight";
  let verdict: PlayerVerdict = "step_limit";
  let reason = `reached maxSteps (${maxSteps})`;

  for (let step = 1; step <= maxSteps; step++) {
    steps = step;
    const reqPayload = useCache
      ? withEphemeralCache(system, tools, messages)
      : { system, tools, messages };
    const response = await opts.model({
      model: modelId,
      max_tokens: opts.maxTokens ?? 1024,
      system: reqPayload.system,
      tools: reqPayload.tools,
      thinking: opts.thinking,
      messages: reqPayload.messages,
    });

    usage.input_tokens += response.usage.input_tokens ?? 0;
    usage.output_tokens += response.usage.output_tokens ?? 0;
    usage.cache_read_input_tokens += response.usage.cache_read_input_tokens ?? 0;
    usage.cache_creation_input_tokens += response.usage.cache_creation_input_tokens ?? 0;
    costUsd += cost(response.usage, modelId) ?? 0;

    messages.push({ role: "assistant", content: response.content });
    const calls = response.content.filter(isToolUse);
    if (calls.length === 0) {
      const mapCheck = stopOnMap ? freshMapVerdict(session.lastState, sawFight) : null;
      if (nudges < maxNudges && (!stopOnMap || !mapCheck)) {
        nudges += 1;
        const coachOpen = (session.lastState?.coach_tips?.length ?? 0) > 0;
        messages.push({
          role: "user",
          content: coachOpen
            ? `A coach prompt is still open on screen (${session.lastState?.screen ?? "unknown"}). Read and dismiss it using your tools before stopping.`
            : `You haven't finished the tutorial yet (current screen: ${session.lastState?.screen ?? "unknown"}). ` +
              `Do not stop to summarize — keep playing using your tools until the full tutorial is finished.`,
        });
        continue;
      }
      verdict = "end_turn";
      reason = response.stop_reason ?? "end_turn";
      break;
    }

    const thinkingText = extractThinking(response.content);
    const results: Anthropic.ToolResultBlockParam[] = [];
    let endedMidTurn: { verdict: PlayerVerdict; reason: string } | null = null;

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

      if (session.lastState?.screen === "fight") {
        sawFight = true;
      }
      if (stopOnFightEnd) {
        const fin = fightEndedVerdict(session.lastState);
        if (fin) endedMidTurn = { verdict: fin, reason: `fight ended (${fin})` };
      }
      if (stopOnMap) {
        const mapFin = freshMapVerdict(session.lastState, sawFight);
        if (mapFin) endedMidTurn = mapFin;
      }
    }

    messages.push({ role: "user", content: results });

    if (session.halted) {
      verdict = "halted";
      reason = session.haltReason ?? "halted by monitor";
      break;
    }
    if (endedMidTurn) {
      verdict = endedMidTurn.verdict;
      reason = endedMidTurn.reason;
      break;
    }
  }

  return {
    verdict,
    reason,
    steps,
    gameTurns: session.lastState?.fight?.turn ?? Math.max(0, ...session.events.map((e) => e.turn)),
    whatHappenedCalls: session.whatHappenedCalls,
    surpriseCalls: session.surpriseCalls,
    finalState: session.lastState,
    events: session.events,
    findings: session.findings,
    messages,
    usage,
    costUsd,
  };
}

/**
 * Ask the player at the end of a fresh-profile session to distill its
 * player-learned mental model (controls, rules, discoveries, confusions) into
 * Markdown for Setup 2 (experienced-player runs).
 */
export async function distillMentalModel(opts: {
  model: Model;
  modelId?: string;
  messages: Anthropic.MessageParam[];
  system?: string;
  tools?: Anthropic.Tool[];
  cache?: boolean;
}): Promise<{ markdown: string; usage: { input: number; output: number; cache_read: number }; costUsd: number }> {
  const prompt = [
    "Pause playing now. Based ONLY on what you experienced in this session, write a concise Markdown guide for a future player starting this game:",
    "1. **Setting & Goal** (what the game is about and how you win/lose)",
    "2. **Controls & Interactions** (what clicks, drags, or buttons work and where)",
    "3. **Rules & Mechanics Learned** (only things you actually observed)",
    "4. **Surprises, Friction & Open Questions** (anything that confused you, bounced, or you still aren't sure about)",
    "Do not call any tools; reply with plain Markdown.",
  ].join("\n");

  const modelId = opts.modelId ?? MODEL;
  const baseSystem = opts.system ?? "Summarize what you learned playing the game concisely and honestly.";
  const baseMessages: Anthropic.MessageParam[] = [...opts.messages];
  const last = baseMessages[baseMessages.length - 1];
  if (last && last.role === "user") {
    if (typeof last.content === "string") {
      baseMessages[baseMessages.length - 1] = { role: "user", content: `${last.content}\n\n${prompt}` };
    } else {
      baseMessages[baseMessages.length - 1] = {
        role: "user",
        content: [...last.content, { type: "text", text: prompt }],
      };
    }
  } else {
    baseMessages.push({ role: "user", content: prompt });
  }

  const useCache = opts.cache ?? false;
  const reqPayload =
    useCache && opts.tools && opts.tools.length > 0
      ? withEphemeralCache(baseSystem, opts.tools, baseMessages)
      : { system: baseSystem, tools: opts.tools, messages: baseMessages };

  const response = await opts.model({
    model: modelId,
    max_tokens: 2048,
    system: reqPayload.system,
    tools: reqPayload.tools,
    tool_choice: reqPayload.tools && reqPayload.tools.length > 0 ? { type: "none" } : undefined,
    messages: reqPayload.messages,
  });

  const markdown = response.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();

  return {
    markdown,
    usage: {
      input: response.usage.input_tokens ?? 0,
      output: response.usage.output_tokens ?? 0,
      cache_read: response.usage.cache_read_input_tokens ?? 0,
    },
    costUsd: cost(response.usage, modelId) ?? 0,
  };
}
