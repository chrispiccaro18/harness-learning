// Spec-driven shape comparison for PATH//HACK (`q-008`, see `field/spygame/SPEC.md`).
//
// Compares three harness shapes interleaved seed-by-seed in `mode: "fight"`:
// - `vision-raw-keyframes` (control): `runSpygamePlayer` on Surface C (LÖVE PNGs + keyframes + raw pointer/key tools)
// - `vision-semantic-gated` (Shape A): `createGatedAgent` on Surface B (LÖVE PNGs + HUD + strict semantic tools + RuleSpec)
// - `headless-gated` (Shape B): `createGatedAgent` on Surface A (LuaJIT text + strict semantic tools + RuleSpec)
//
// Usage:
//   ./run field/spygame/compare-shapes.ts --seeds 42 --log scratch/q-008-smoke.log
//   ./run field/spygame/compare-shapes.ts --seeds 42,43,44,45,46 --log field/spygame/runs/q-008-2026-12-07.log
import type Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel, recording } from "../../kit/anthropic/fakes.ts";
import type { Decision, GatedResult } from "../../kit/anthropic/gated.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { codeMonitor, type FindingCategory, type Monitor, type MonitorFinding, type TurnEvent } from "../../envs/spygame/events.ts";
import { HeadlessSpygameBridge } from "../../envs/spygame/headless.ts";
import { LoveSpygameBridge } from "../../envs/spygame/love.ts";
import type { GameObservation, SpygameBridge } from "../../envs/spygame/protocol.ts";
import { createSpygameSession, type PlayerViewContent, type SpygameSession } from "../../envs/spygame/session.ts";
import { createGatedAgent, type GatedLoop } from "../../templates/gated-agent/agent.ts";
import { allow, deny, type RuleSpec } from "../../templates/gated-agent/rules.ts";
import { llmMonitor } from "./monitor.ts";
import { defaultPlayerSystem, type PlayerVerdict, runSpygamePlayer } from "./player.ts";
import { spygameStamp } from "./version.ts";

export type ShapeName = "vision-raw-keyframes" | "vision-semantic-gated" | "headless-gated";

export const ALL_SHAPES: readonly ShapeName[] = [
  "vision-raw-keyframes",
  "vision-semantic-gated",
  "headless-gated",
];

const NULLABLE_EXPECTATION = {
  type: ["string", "null"],
  description: "Brief note on what you expect this action to do, or null if none.",
} as const;

const STRICT_PLAY_CARD: Anthropic.Tool = {
  name: "play_card",
  description: "Play an affordable card from your current hand by its numeric uid (spends energy and applies its play row).",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      uid: { type: "number", description: "Numeric card uid currently in your hand." },
      expectation: NULLABLE_EXPECTATION,
    },
    required: ["uid", "expectation"],
    additionalProperties: false,
  },
};

const STRICT_DISCARD_CARD: Anthropic.Tool = {
  name: "discard_card",
  description: "Discard a card from your current hand by its numeric uid (places its queue row onto the end-turn queue).",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      uid: { type: "number", description: "Numeric card uid currently in your hand." },
      expectation: NULLABLE_EXPECTATION,
    },
    required: ["uid", "expectation"],
    additionalProperties: false,
  },
};

const STRICT_END_TURN: Anthropic.Tool = {
  name: "end_turn",
  description: "End your current fight turn to pop the end-turn queue, refresh energy, and draw the next hand.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      expectation: NULLABLE_EXPECTATION,
    },
    required: ["expectation"],
    additionalProperties: false,
  },
};

const STRICT_PICK_NODE: Anthropic.Tool = {
  name: "pick_node",
  description: "On the campaign map screen, enter an available node by its numeric node_id.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      node_id: { type: "number", description: "Numeric node_id from available map moves." },
      expectation: NULLABLE_EXPECTATION,
    },
    required: ["node_id", "expectation"],
    additionalProperties: false,
  },
};

const STRICT_PICK_OPTION: Anthropic.Tool = {
  name: "pick_option",
  description: "Choose a button or option on a non-fight screen (reward, rest, mystery, relic).",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      option_id: { type: "string", description: "Option id from the current screen options." },
      index: { type: ["number", "null"], description: "1-based index when picking among multiple choices, or null." },
      expectation: NULLABLE_EXPECTATION,
    },
    required: ["option_id", "index", "expectation"],
    additionalProperties: false,
  },
};

const STRICT_OBSERVE_SCREEN: Anthropic.Tool = {
  name: "observe_screen",
  description: "Re-observe the current screen and capture a fresh settled screenshot on rendered surfaces.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
};

const STRICT_REPORT_SURPRISE: Anthropic.Tool = {
  name: "report_surprise",
  description: "Record a moment when the game did something unexpected, a rule or UI element was unclear, or you suspect a bug.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      note: { type: "string", description: "What you expected vs. what happened or felt unclear." },
    },
    required: ["note"],
    additionalProperties: false,
  },
};

export const STRICT_HEADLESS_TOOLS: Anthropic.Tool[] = [
  STRICT_PLAY_CARD,
  STRICT_DISCARD_CARD,
  STRICT_END_TURN,
  STRICT_PICK_NODE,
  STRICT_PICK_OPTION,
  STRICT_REPORT_SURPRISE,
];

export const STRICT_VISION_SEMANTIC_TOOLS: Anthropic.Tool[] = [
  STRICT_PLAY_CARD,
  STRICT_DISCARD_CARD,
  STRICT_END_TURN,
  STRICT_PICK_NODE,
  STRICT_PICK_OPTION,
  STRICT_OBSERVE_SCREEN,
  STRICT_REPORT_SURPRISE,
];

export type SpygameRuleContext = {
  getState: () => GameObservation | null;
};

export const SPYGAME_RULES: readonly RuleSpec<SpygameRuleContext>[] = [
  {
    id: "play-card-in-hand-and-affordable",
    incidentId: "q-008",
    prose:
      "Only call `play_card` with a `uid` currently in your hand whose energy cost you can afford (`affordable=true`). If no card is affordable, use `discard_card` to queue a card or `end_turn`.",
    gate: (ctx) => (call) => {
      if (call.name !== "play_card") return allow;
      const state = ctx.getState();
      if (!state?.fight || state.screen !== "fight") {
        return deny(`Cannot play_card on screen=${state?.screen ?? "unknown"}. Wait until you are in a fight.`);
      }
      const uid = Number((call.input as Record<string, unknown>)?.uid);
      const hand = state.fight.hand;
      const card = hand.find((c) => c.uid === uid);
      const handSummary = hand.map((c) => `${c.uid}(${c.id},cost=${c.top_energy},aff=${c.affordable})`).join(", ");
      if (!card) {
        return deny(`Card uid=${uid} is not in your current hand. Hand: [${handSummary || "empty"}].`);
      }
      if (!card.affordable) {
        const affordable = hand.filter((c) => c.affordable).map((c) => `${c.uid}(${c.id})`);
        const hint =
          affordable.length > 0
            ? `Affordable cards: [${affordable.join(", ")}].`
            : "No cards are affordable right now; call discard_card or end_turn.";
        return deny(
          `Card uid=${uid} (${card.id}) costs ${card.top_energy} energy, but you only have ${state.fight.energy}. ${hint}`,
        );
      }
      return allow;
    },
  },
  {
    id: "discard-card-in-hand",
    incidentId: "q-008",
    prose: "Only call `discard_card` during a fight with a `uid` currently in your hand.",
    gate: (ctx) => (call) => {
      if (call.name !== "discard_card") return allow;
      const state = ctx.getState();
      if (!state?.fight || state.screen !== "fight") {
        return deny(`Cannot discard_card on screen=${state?.screen ?? "unknown"}.`);
      }
      const uid = Number((call.input as Record<string, unknown>)?.uid);
      const hand = state.fight.hand;
      if (!hand.some((c) => c.uid === uid)) {
        const uids = hand.map((c) => `${c.uid}(${c.id})`).join(", ");
        return deny(`Card uid=${uid} is not in your current hand. Hand: [${uids || "empty"}].`);
      }
      return allow;
    },
  },
  {
    id: "end-turn-in-fight",
    incidentId: "q-008",
    prose: "Only call `end_turn` while on the fight screen.",
    gate: (ctx) => (call) => {
      if (call.name !== "end_turn") return allow;
      const state = ctx.getState();
      if (state?.screen !== "fight") {
        return deny(`Cannot end_turn on screen=${state?.screen ?? "unknown"}.`);
      }
      return allow;
    },
  },
];

export type FightMetrics = {
  seed: number;
  shape: ShapeName;
  verdict: PlayerVerdict;
  reason: string;
  steps: number;
  gameTurns: number;
  totalActions: number;
  bridgeErrors: number;
  noopActions: number;
  invalidOrNoopActions: number;
  gateDenials: number;
  playerCostUsd: number;
  monitorCostUsd: number;
  totalCostUsd: number;
  monitorCalls: number;
  wallMs: number;
  findingsByCategory: Record<FindingCategory, number>;
  findings: MonitorFinding[];
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens: number;
    cache_creation_input_tokens: number;
  };
};

export function emptyFindingCounts(): Record<FindingCategory, number> {
  return {
    game_bug: 0,
    ux_mismatch: 0,
    perception_error: 0,
    harness_error: 0,
    observation: 0,
  };
}

export function countFindingsByCategory(findings: readonly MonitorFinding[]): Record<FindingCategory, number> {
  const counts = emptyFindingCounts();
  for (const f of findings) {
    counts[f.category] += 1;
  }
  return counts;
}

function sameFightState(a: GameObservation["fight"], b: GameObservation["fight"]): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (
    a.turn !== b.turn ||
    a.energy !== b.energy ||
    a.security_response !== b.security_response ||
    a.queue_depth !== b.queue_depth ||
    a.progress_pool?.count !== b.progress_pool?.count ||
    a.threat_pool?.count !== b.threat_pool?.count ||
    a.hack?.count !== b.hack?.count ||
    a.security?.count !== b.security?.count ||
    a.hand.length !== b.hand.length
  ) {
    return false;
  }
  for (let i = 0; i < a.hand.length; i++) {
    if (a.hand[i]?.uid !== b.hand[i]?.uid) return false;
  }
  return true;
}

/** True when a real game action succeeded at the bridge but left game state completely unchanged. */
export function isNoopAction(event: TurnEvent): boolean {
  if (!event.ok) return false;
  if (event.player_surprise !== undefined || event.what_happened_reason !== undefined) return false;
  if (event.action.kind === "wait") return false;
  const pre = event.pre_state;
  const post = event.post_state;
  if (pre.screen !== post.screen) return false;
  if (pre.run_result !== post.run_result) return false;
  if ((pre.coach_tips?.length ?? 0) !== (post.coach_tips?.length ?? 0)) return false;
  return sameFightState(pre.fight, post.fight);
}

function summarizeActionCounts(events: readonly TurnEvent[]): {
  totalActions: number;
  bridgeErrors: number;
  noopActions: number;
  invalidOrNoopActions: number;
} {
  let totalActions = 0;
  let bridgeErrors = 0;
  let noopActions = 0;
  for (const e of events) {
    if (e.player_surprise !== undefined || e.what_happened_reason !== undefined) continue;
    totalActions += 1;
    if (!e.ok) {
      bridgeErrors += 1;
    } else if (isNoopAction(e)) {
      noopActions += 1;
    }
  }
  return { totalActions, bridgeErrors, noopActions, invalidOrNoopActions: bridgeErrors + noopActions };
}

function fightEndedVerdict(obs: GameObservation | null): "win" | "loss" | null {
  if (!obs) return null;
  if (obs.run_result === "loss" || obs.screen === "gameover") return "loss";
  if (obs.run_result === "run_complete" || obs.screen === "reward") return "win";
  return null;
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

function withEphemeralCache(
  system: string,
  tools: Anthropic.ToolUnion[],
  messages: Anthropic.MessageParam[],
): {
  system: Anthropic.TextBlockParam[];
  tools: Anthropic.ToolUnion[];
  messages: Anthropic.MessageParam[];
} {
  const cachedSystem: Anthropic.TextBlockParam[] = [
    { type: "text", text: system, cache_control: { type: "ephemeral" } },
  ];
  const cachedTools: Anthropic.ToolUnion[] = tools.map((t, i) =>
    i === tools.length - 1 ? { ...t, cache_control: { type: "ephemeral" } } : t,
  );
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

/**
 * Async `GatedLoop` adapter for `createGatedAgent` over an async `SpygameSession`.
 * Preserves sequential `before` -> `execute` -> `after` with `afterDeny: "skip"`,
 * rolling ephemeral prompt caching, and immediate termination on fight end or monitor halt.
 */
function createSpygameGatedLoop(args: {
  session: SpygameSession;
  initialContent: PlayerViewContent;
  modelId: string;
  cache: boolean;
  maxTokens: number;
  usage: FightMetrics["usage"];
  onCost: (usd: number) => void;
  onVerdict: (verdict: PlayerVerdict, reason: string) => void;
}): GatedLoop {
  const { session, initialContent, modelId, cache, maxTokens, usage, onCost, onVerdict } = args;
  return async (opts) => {
    const maxTurns = opts.maxTurns ?? 30;
    const maxChecks = opts.maxChecks ?? 1;
    const afterDeny = opts.afterDeny ?? "skip";
    const messages: Anthropic.MessageParam[] = [
      ...(opts.history ?? []),
      { role: "user", content: initialContent },
    ];
    let checks = 0;
    let denials = 0;

    for (let turn = 1; turn <= maxTurns; turn++) {
      const payload =
        cache && opts.system !== undefined
          ? withEphemeralCache(opts.system, opts.tools, messages)
          : { system: opts.system, tools: opts.tools, messages: [...messages] };

      const response = await opts.model({
        model: modelId,
        max_tokens: maxTokens,
        ...(payload.system === undefined ? {} : { system: payload.system }),
        tools: payload.tools,
        messages: payload.messages,
      });

      usage.input_tokens += response.usage.input_tokens ?? 0;
      usage.output_tokens += response.usage.output_tokens ?? 0;
      usage.cache_read_input_tokens += response.usage.cache_read_input_tokens ?? 0;
      usage.cache_creation_input_tokens += response.usage.cache_creation_input_tokens ?? 0;
      onCost(cost(response.usage, modelId) ?? 0);

      messages.push({ role: "assistant", content: response.content });
      const calls = response.content.filter(isToolUse);
      if (calls.length === 0) {
        opts.onTurn?.({ turn, response, results: [], decisions: [] });
        const feedback = response.stop_reason === "end_turn" && checks < maxChecks ? opts.check?.() : undefined;
        if (feedback === undefined) {
          const reason = response.stop_reason ?? "end_turn";
          onVerdict("end_turn", reason);
          return { reason, turns: turn, messages, checks, denials };
        }
        checks += 1;
        messages.push({ role: "user", content: feedback });
        continue;
      }

      const thinkingText = extractThinking(response.content);
      const results: Anthropic.ToolResultBlockParam[] = [];
      const decisions: Decision[] = [];
      let denied: string | undefined;
      let endedMidTurn: { verdict: PlayerVerdict; reason: string } | null = null;

      for (const call of calls) {
        if (session.halted || endedMidTurn) {
          const reason = "Skipped: fight ended or halted by monitor.";
          decisions.push({ allow: false, reason, skipped: true });
          results.push({ type: "tool_result", tool_use_id: call.id, content: reason, is_error: true });
          continue;
        }
        if (denied && afterDeny === "skip") {
          const reason = `Not run: ${denied} was denied earlier in this turn. Make it again if it still makes sense.`;
          decisions.push({ allow: false, reason, skipped: true });
          results.push({ type: "tool_result", tool_use_id: call.id, content: reason, is_error: true });
          continue;
        }

        const decision = opts.before ? await opts.before(call) : allow;
        decisions.push(decision);
        if (!decision.allow) {
          denied ??= call.name;
          denials += 1;
          results.push({ type: "tool_result", tool_use_id: call.id, content: decision.reason, is_error: true });
          continue;
        }

        let res: GatedResult;
        try {
          res = { content: await session.execute(call, thinkingText) };
        } catch (err) {
          res = { content: err instanceof Error ? err.message : String(err), is_error: true };
        }
        if (opts.after) res = opts.after(call, res);
        results.push({ type: "tool_result", tool_use_id: call.id, ...res });

        const fin = fightEndedVerdict(session.lastState);
        if (fin) endedMidTurn = { verdict: fin, reason: `fight ended (${fin})` };
      }

      opts.onTurn?.({ turn, response, results, decisions });
      messages.push({ role: "user", content: results });

      if (session.halted) {
        const reason = session.haltReason ?? "halted by monitor";
        onVerdict("halted", reason);
        return { reason, turns: turn, messages, checks, denials };
      }
      if (endedMidTurn) {
        onVerdict(endedMidTurn.verdict, endedMidTurn.reason);
        return { reason: endedMidTurn.reason, turns: turn, messages, checks, denials };
      }

      const note = opts.remind?.(turn);
      if (note) messages.push({ role: "system", content: note });
    }

    const reason = `reached maxSteps (${maxTurns})`;
    onVerdict("step_limit", reason);
    return { reason, turns: maxTurns, messages, checks, denials };
  };
}

export type RunShapeFightOptions = {
  shape: ShapeName;
  seed: number;
  row?: number;
  maxSteps?: number;
  model: Model;
  modelId?: string;
  monitorModel: Model;
  monitorModelId?: string;
  bridge: SpygameBridge;
  screenshotDir?: string;
  eventLogPath?: string;
  cache?: boolean;
  /** Override LLM Monitor cadence (default: `"triggered"`). `"code-only"` omits the LLM monitor. */
  monitorMode?: "code-only" | "triggered" | "always";
};

export async function runShapeFight(opts: RunShapeFightOptions): Promise<FightMetrics> {
  const row = opts.row ?? 1;
  const maxSteps = opts.maxSteps ?? 30;
  const modelId = opts.modelId ?? MODEL;
  const monitorModelId = opts.monitorModelId ?? MODEL;
  const useCache = opts.cache ?? true;
  const monitorMode = opts.monitorMode ?? "triggered";
  const t0 = Date.now();

  const llmMon =
    monitorMode === "code-only"
      ? null
      : llmMonitor({
          model: opts.monitorModel,
          modelId: monitorModelId,
          mode: monitorMode,
          includeScreenshots: opts.shape !== "headless-gated",
        });
  const monitors: Monitor[] = llmMon ? [codeMonitor(), llmMon] : [codeMonitor()];

  if (opts.shape === "vision-raw-keyframes") {
    const res = await runSpygamePlayer({
      model: opts.model,
      modelId,
      bridge: opts.bridge,
      surface: "vision-raw",
      visibility: "keyframes",
      start: { seed: opts.seed, mode: "fight", row, kind: "fight" },
      maxSteps,
      screenshotDir: opts.screenshotDir,
      eventLogPath: opts.eventLogPath,
      monitors,
      cache: useCache,
    });
    const counts = summarizeActionCounts(res.events);
    return {
      seed: opts.seed,
      shape: opts.shape,
      verdict: res.verdict,
      reason: res.reason,
      steps: res.steps,
      gameTurns: res.gameTurns,
      ...counts,
      gateDenials: 0,
      playerCostUsd: res.costUsd,
      monitorCostUsd: llmMon?.costUsd ?? 0,
      totalCostUsd: res.costUsd + (llmMon?.costUsd ?? 0),
      monitorCalls: llmMon?.calls ?? 0,
      wallMs: Date.now() - t0,
      findingsByCategory: countFindingsByCategory(res.findings),
      findings: res.findings,
      usage: res.usage,
    };
  }

  const surface = opts.shape === "vision-semantic-gated" ? "vision-semantic" : "headless";
  const tools = surface === "vision-semantic" ? STRICT_VISION_SEMANTIC_TOOLS : STRICT_HEADLESS_TOOLS;
  const startRes = await opts.bridge.start({ seed: opts.seed, mode: "fight", row, kind: "fight" });
  if (!startRes.ok) {
    throw new Error(`bridge.start failed (${opts.shape}, seed=${opts.seed}): ${startRes.error}`);
  }

  const session = createSpygameSession({
    bridge: opts.bridge,
    surface,
    visibility: "baseline",
    style: "compact",
    screenshotDir: opts.screenshotDir,
    eventLogPath: opts.eventLogPath,
    monitors,
    visionHudText: true,
    captureSnapshots: true,
  });

  const initial = await session.observeInitial();
  const intro = `Game started (seed=${opts.seed}). Play your first move.`;
  const initialContent: PlayerViewContent =
    typeof initial.view === "string"
      ? `${intro}\n\n${initial.view}`
      : [...initial.view, { type: "text", text: intro }];

  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  let playerCostUsd = 0;
  let verdict: PlayerVerdict = "step_limit";
  let reason = `reached maxSteps (${maxSteps})`;

  const loop = createSpygameGatedLoop({
    session,
    initialContent,
    modelId,
    cache: useCache,
    maxTokens: 1024,
    usage,
    onCost: (usd) => {
      playerCostUsd += usd;
    },
    onVerdict: (v, r) => {
      verdict = v;
      reason = r;
    },
  });

  const ask = createGatedAgent<SpygameRuleContext>({
    loop,
    model: opts.model,
    system: defaultPlayerSystem(surface, "baseline"),
    tools,
    execute: () => {
      throw new Error("unreachable: spygameGatedLoop calls session.execute directly");
    },
    maxTurns: maxSteps,
    rules: SPYGAME_RULES,
    context: { getState: () => session.lastState },
    afterDeny: "skip",
    maxChecks: 0,
    warnBeforeLimit: 2,
    repeatGuard: { warnAt: 3, stopAt: 6, repeatable: new Set(["end_turn", "observe_screen"]) },
  });

  const outcome = await ask(intro);
  const counts = summarizeActionCounts(session.events);
  const gameTurns = session.lastState?.fight?.turn ?? Math.max(0, ...session.events.map((e) => e.turn));

  return {
    seed: opts.seed,
    shape: opts.shape,
    verdict,
    reason,
    steps: outcome.turns,
    gameTurns,
    ...counts,
    gateDenials: outcome.denials,
    playerCostUsd,
    monitorCostUsd: llmMon?.costUsd ?? 0,
    totalCostUsd: playerCostUsd + (llmMon?.costUsd ?? 0),
    monitorCalls: llmMon?.calls ?? 0,
    wallMs: Date.now() - t0,
    findingsByCategory: countFindingsByCategory(session.findings),
    findings: session.findings,
    usage,
  };
}

export type ShapeSummary = {
  shape: ShapeName;
  fights: number;
  wins: number;
  losses: number;
  stepLimits: number;
  halted: number;
  meanSteps: number;
  totalActions: number;
  totalInvalidOrNoop: number;
  invalidOrNoopRate: number;
  totalGateDenials: number;
  meanTotalCostUsd: number;
  minTotalCostUsd: number;
  maxTotalCostUsd: number;
  sumTotalCostUsd: number;
  meanWallMs: number;
  findingsByCategory: Record<FindingCategory, number>;
};

export function aggregateByShape(results: readonly FightMetrics[]): ShapeSummary[] {
  const shapes = [...new Set(results.map((r) => r.shape))];
  return shapes.map((shape) => {
    const rows = results.filter((r) => r.shape === shape);
    const n = rows.length || 1;
    const totalActions = rows.reduce((s, r) => s + r.totalActions, 0);
    const totalInvalidOrNoop = rows.reduce((s, r) => s + r.invalidOrNoopActions, 0);
    const costs = rows.map((r) => r.totalCostUsd);
    const sumTotalCostUsd = costs.reduce((s, c) => s + c, 0);
    const findingsByCategory = emptyFindingCounts();
    for (const r of rows) {
      for (const k of Object.keys(findingsByCategory) as FindingCategory[]) {
        findingsByCategory[k] += r.findingsByCategory[k];
      }
    }
    return {
      shape,
      fights: rows.length,
      wins: rows.filter((r) => r.verdict === "win").length,
      losses: rows.filter((r) => r.verdict === "loss").length,
      stepLimits: rows.filter((r) => r.verdict === "step_limit").length,
      halted: rows.filter((r) => r.verdict === "halted").length,
      meanSteps: rows.reduce((s, r) => s + r.steps, 0) / n,
      totalActions,
      totalInvalidOrNoop,
      invalidOrNoopRate: totalActions > 0 ? totalInvalidOrNoop / totalActions : 0,
      totalGateDenials: rows.reduce((s, r) => s + r.gateDenials, 0),
      meanTotalCostUsd: sumTotalCostUsd / n,
      minTotalCostUsd: costs.length ? Math.min(...costs) : 0,
      maxTotalCostUsd: costs.length ? Math.max(...costs) : 0,
      sumTotalCostUsd,
      meanWallMs: rows.reduce((s, r) => s + r.wallMs, 0) / n,
      findingsByCategory,
    };
  });
}

function formatSummary(results: readonly FightMetrics[]): string {
  const summaries = aggregateByShape(results);
  const control = summaries.find((s) => s.shape === "vision-raw-keyframes");
  const lines: string[] = [
    "",
    "=== Aggregate Summary ===",
    "shape                    | win   | steps | inv/noop (rate) | denials | mean$   | ratio | wall(s) | bug/ux/per/har/obs",
  ];
  for (const s of summaries) {
    const ratio =
      control && s.meanTotalCostUsd > 0 ? `${(control.meanTotalCostUsd / s.meanTotalCostUsd).toFixed(2)}x` : "n/a";
    const fc = s.findingsByCategory;
    lines.push(
      `${s.shape.padEnd(24)} | ${String(s.wins).padStart(2)}/${String(s.fights).padEnd(2)} | ` +
        `${s.meanSteps.toFixed(1).padStart(5)} | ${String(s.totalInvalidOrNoop).padStart(3)}/${String(s.totalActions).padEnd(3)} (${(s.invalidOrNoopRate * 100).toFixed(1).padStart(4)}%) | ` +
        `${String(s.totalGateDenials).padStart(7)} | $${s.meanTotalCostUsd.toFixed(4)} | ${ratio.padStart(5)} | ` +
        `${(s.meanWallMs / 1000).toFixed(1).padStart(7)} | ` +
        `${fc.game_bug}/${fc.ux_mismatch}/${fc.perception_error}/${fc.harness_error}/${fc.observation}`,
    );
  }
  const grandTotal = results.reduce((s, r) => s + r.totalCostUsd, 0);
  lines.push(`Grand total API spend: $${grandTotal.toFixed(4)} across ${results.length} fights`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string" },
      seeds: { type: "string" },
      shapes: { type: "string", default: ALL_SHAPES.join(",") },
      row: { type: "string", default: "1" },
      "max-steps": { type: "string", default: "30" },
      model: { type: "string", default: MODEL },
      "monitor-model": { type: "string", default: MODEL },
      log: { type: "string" },
    },
  });

  const harness = spygameStamp();
  if (harness.origin === "unrecorded") {
    throw new Error(`spygame harness version ${harness.id} is unrecorded in field/spygame/versions.jsonl`);
  }

  const seeds =
    values.seeds && values.seeds.trim() !== ""
      ? values.seeds.split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n))
      : Array.from({ length: Math.max(1, Number.parseInt(values.runs ?? "5", 10)) }, (_, i) => 42 + i);
  const shapes = values.shapes.split(",").map((s) => s.trim() as ShapeName);
  const row = Number(values.row);
  const maxSteps = Number(values["max-steps"]);
  const playerModelId = values.model;
  const monitorModelId = values["monitor-model"];
  const logPath = values.log ? resolve(values.log) : null;

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const traceDir = resolve("traces", "raw");
  mkdirSync(traceDir, { recursive: true });

  const logLines: string[] = [];
  const emit = (line: string) => {
    console.log(line);
    logLines.push(line);
  };

  emit(`harness version ${harness.id} (${harness.origin})`);
  emit(
    `q-008 Spygame shape comparison: seeds=[${seeds.join(",")}] shapes=[${shapes.join(",")}] ` +
      `mode=fight row=${row} maxSteps=${maxSteps} player=${playerModelId} monitor=${monitorModelId}`,
  );

  const results: FightMetrics[] = [];
  for (const seed of seeds) {
    for (const shape of shapes) {
      const runTag = `q008-${shape}-s${seed}-${stamp}`;
      const redactImages = shape !== "headless-gated";
      const playerModel = recording(realModel(client), resolve(traceDir, `${runTag}-player.jsonl`), {
        env: { kind: "spygame-q008-player", shape, seed, model: playerModelId },
        redactImages,
      });
      const monitorModel = recording(realModel(client), resolve(traceDir, `${runTag}-monitor.jsonl`), {
        env: { kind: "spygame-q008-monitor", shape, seed, model: monitorModelId },
        redactImages,
      });
      const bridge: SpygameBridge =
        shape === "headless-gated"
          ? new HeadlessSpygameBridge()
          : new LoveSpygameBridge({ width: 1280, height: 800 });

      try {
        const m = await runShapeFight({
          shape,
          seed,
          row,
          maxSteps,
          model: playerModel,
          modelId: playerModelId,
          monitorModel,
          monitorModelId,
          bridge,
          screenshotDir: shape === "headless-gated" ? undefined : resolve("scratch", runTag),
          eventLogPath: resolve(traceDir, `${runTag}-events.jsonl`),
        });
        results.push(m);
        const fc = m.findingsByCategory;
        emit(
          `seed=${seed} shape=${shape.padEnd(22)} verdict=${m.verdict.padEnd(10)} steps=${String(m.steps).padStart(2)} ` +
            `turns=${String(m.gameTurns).padStart(2)} actions=${String(m.totalActions).padStart(2)} ` +
            `inv/noop=${m.invalidOrNoopActions}(err=${m.bridgeErrors},noop=${m.noopActions}) denials=${m.gateDenials} ` +
            `cost=$${m.totalCostUsd.toFixed(4)}(p=$${m.playerCostUsd.toFixed(4)},m=$${m.monitorCostUsd.toFixed(4)}/${m.monitorCalls}c) ` +
            `wall=${(m.wallMs / 1000).toFixed(1)}s findings=bug:${fc.game_bug}/ux:${fc.ux_mismatch}/per:${fc.perception_error}/har:${fc.harness_error}/obs:${fc.observation}`,
        );
        for (const f of m.findings) {
          emit(`  [${f.severity}] (${f.source}/${f.category}) #${f.seq}: ${f.summary} — ${f.detail}`);
        }
      } finally {
        await bridge.close();
      }
    }
  }

  emit(formatSummary(results));
  const grandTotal = results.reduce((s, r) => s + r.totalCostUsd, 0);
  emit(`RIOJA_SPENT_USD=${grandTotal.toFixed(4)}`);
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, `${logLines.join("\n")}\n\n--- JSON ---\n${JSON.stringify(results, null, 2)}\n`, "utf8");
    console.log(`Log written to ${logPath}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
