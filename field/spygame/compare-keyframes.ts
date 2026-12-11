// Animation-visibility comparison for PATH//HACK Surface C (`q-026`, DECISIONS.md S-02).
//
// Compares three Surface C (`LoveSpygameBridge`, `vision-raw`) arms interleaved
// seed-by-seed in `mode: "fight"` (`row: 1`, `maxSteps: 30`):
// - `baseline-settled`: settled frame only (no keyframe strips)
// - `always-keyframes` (control): 3-panel keyframe strip on every animated step
// - `auto-triggered-keyframes`: settled frame normally, deterministically attaching
//   the 3-panel keyframe strip ONLY when a step produces a no-op drag or unexpected
//   state diff
//
// Usage:
//   ./run field/spygame/compare-keyframes.ts --seeds 42 --log scratch/q-026-smoke.log
//   ./run field/spygame/compare-keyframes.ts --seeds 42,43,44,45,46 --log field/spygame/runs/q-026-2026-12-10.log
import type Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel, recording } from "../../kit/anthropic/fakes.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import {
  codeMonitor,
  type FindingCategory,
  type Monitor,
  type MonitorFinding,
  type TurnEvent,
} from "../../envs/spygame/events.ts";
import { LoveSpygameBridge } from "../../envs/spygame/love.ts";
import type { GameObservation, SpygameBridge } from "../../envs/spygame/protocol.ts";
import { createSpygameSession } from "../../envs/spygame/session.ts";
import { type ImageBlock, toolsForSurface } from "../../envs/spygame/tools.ts";
import { countFindingsByCategory, emptyFindingCounts, isNoopAction } from "./compare-shapes.ts";
import { llmMonitor } from "./monitor.ts";
import { defaultPlayerSystem, type PlayerVerdict } from "./player.ts";
import { spygameStamp } from "./version.ts";

export type KeyframesArm = "baseline-settled" | "always-keyframes" | "auto-triggered-keyframes";

export const ALL_ARMS: readonly KeyframesArm[] = [
  "baseline-settled",
  "always-keyframes",
  "auto-triggered-keyframes",
];

export type AutoTriggerReason =
  | "bridge_error"
  | "refusal_bounce"
  | "noop_drag"
  | "noop_click_with_motion"
  | "unexpected_screen_change"
  | "unexpected_security_spike"
  | "unexpected_turn_advance_on_drag"
  | "unexpected_multi_card_drop"
  | "unexpected_coach_tip";

/**
 * Deterministic code-side trigger for `auto-triggered-keyframes`.
 * Returns a non-null reason when a step produced a no-op drag, refusal bounce,
 * or unexpected state transition; returns `null` on normal clean actions.
 */
export function detectAutoKeyframeTrigger(event: TurnEvent): AutoTriggerReason | null {
  if (event.player_surprise !== undefined || event.what_happened_reason !== undefined) {
    return null;
  }
  if (event.action.kind === "wait") return null;
  if (!event.ok) return "bridge_error";

  const tl = event.snapshot?.timeline ?? [];
  if (tl.some((line) => line.includes("present_refusal_bounce"))) {
    return "refusal_bounce";
  }

  const pre = event.pre_state;
  const post = event.post_state;
  if (event.action.kind === "drag" && isNoopAction(event)) {
    return "noop_drag";
  }
  if (event.action.kind === "click" && isNoopAction(event) && Boolean(event.keyframe_strip)) {
    return "noop_click_with_motion";
  }

  if (pre.screen !== post.screen && post.screen !== "reward" && post.screen !== "gameover") {
    return "unexpected_screen_change";
  }
  if ((post.coach_tips?.length ?? 0) > (pre.coach_tips?.length ?? 0)) {
    return "unexpected_coach_tip";
  }

  const pf = pre.fight;
  const nf = post.fight;
  if (pf && nf && event.action.kind === "drag") {
    if (nf.turn !== pf.turn) {
      return "unexpected_turn_advance_on_drag";
    }
    if (pf.hand.length - nf.hand.length > 1) {
      return "unexpected_multi_card_drop";
    }
    const secCountUp = (nf.security?.count ?? 0) > (pf.security?.count ?? 0);
    const secRespUp = nf.security_response > pf.security_response;
    if (secCountUp || secRespUp) {
      return "unexpected_security_spike";
    }
  }

  return null;
}

/** Estimate Anthropic vision tokens (`ceil(w * h / 750)`) directly from a PNG base64 block's IHDR header. */
export function estimatePngBlockTokens(block: ImageBlock): number {
  if (block.source.type !== "base64") return 0;
  try {
    const buf = Buffer.from(block.source.data, "base64");
    if (buf.length < 24) return 0;
    // PNG signature check (8 bytes) + IHDR width (bytes 16..19) and height (bytes 20..23)
    if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return 0;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width <= 0 || height <= 0) return 0;
    const scale = Math.min(1, 1568 / Math.max(width, height));
    const sw = Math.round(width * scale);
    const sh = Math.round(height * scale);
    return Math.ceil((sw * sh) / 750);
  } catch {
    return 0;
  }
}

export function autoKeyframesPlayerSystem(): string {
  const base = defaultPlayerSystem("vision-raw", "baseline");
  return [
    base,
    "You normally see only the settled screen after each action; when an action produces no board change (e.g. a snap-back drag) or an unexpected state transition, a compact chronological mid-action keyframe strip (left-to-right) is automatically attached above the settled screen.",
  ].join("\n");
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

export type KeyframesFightMetrics = {
  seed: number;
  arm: KeyframesArm;
  verdict: PlayerVerdict;
  reason: string;
  steps: number;
  gameTurns: number;
  totalActions: number;
  dragActions: number;
  noopDrags: number;
  noopDragRate: number;
  bridgeErrors: number;
  noopActions: number;
  invalidOrNoopActions: number;
  keyframeTriggers: number;
  keyframeTriggerRate: number;
  triggerBreakdown: Record<string, number>;
  settledImagesAttached: number;
  keyframeStripsAttached: number;
  settledImageTokensEst: number;
  stripImageTokensEst: number;
  totalImageTokensEst: number;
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

export type RunKeyframesFightOptions = {
  arm: KeyframesArm;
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
};

export async function runKeyframesFight(opts: RunKeyframesFightOptions): Promise<KeyframesFightMetrics> {
  const row = opts.row ?? 1;
  const maxSteps = opts.maxSteps ?? 30;
  const modelId = opts.modelId ?? MODEL;
  const monitorModelId = opts.monitorModelId ?? MODEL;
  const useCache = opts.cache ?? true;
  const t0 = Date.now();

  const sessionVisibility = opts.arm === "baseline-settled" ? "baseline" : "keyframes";
  const tools = toolsForSurface("vision-raw", "baseline");
  const system =
    opts.arm === "baseline-settled"
      ? defaultPlayerSystem("vision-raw", "baseline")
      : opts.arm === "always-keyframes"
        ? defaultPlayerSystem("vision-raw", "keyframes")
        : autoKeyframesPlayerSystem();

  const llmMon = llmMonitor({
    model: opts.monitorModel,
    modelId: monitorModelId,
    mode: "triggered",
    includeScreenshots: true,
  });
  const monitors: Monitor[] = [codeMonitor(), llmMon];

  const startRes = await opts.bridge.start({ seed: opts.seed, mode: "fight", row, kind: "fight" });
  if (!startRes.ok) {
    throw new Error(`bridge.start failed (${opts.arm}, seed=${opts.seed}): ${startRes.error}`);
  }

  const session = createSpygameSession({
    bridge: opts.bridge,
    surface: "vision-raw",
    visibility: sessionVisibility,
    screenshotDir: opts.screenshotDir,
    eventLogPath: opts.eventLogPath,
    monitors,
    captureSnapshots: true,
  });

  const initial = await session.observeInitial();
  const intro = `Game started (seed=${opts.seed}). Play your first move.`;
  const initialContent: Anthropic.MessageParam["content"] =
    typeof initial.view === "string"
      ? `${intro}\n\n${initial.view}`
      : [...initial.view, { type: "text", text: intro }];

  let settledImagesAttached = 0;
  let keyframeStripsAttached = 0;
  let settledImageTokensEst = 0;
  let stripImageTokensEst = 0;

  if (Array.isArray(initial.view)) {
    for (const block of initial.view) {
      if (block.type === "image") {
        settledImagesAttached += 1;
        settledImageTokensEst += estimatePngBlockTokens(block);
      }
    }
  }

  const messages: Anthropic.MessageParam[] = [{ role: "user", content: initialContent }];
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  let playerCostUsd = 0;
  let steps = 0;
  let verdict: PlayerVerdict = "step_limit";
  let reason = `reached maxSteps (${maxSteps})`;
  let keyframeTriggers = 0;
  const triggerBreakdown: Record<string, number> = {};

  for (let step = 1; step <= maxSteps; step++) {
    steps = step;
    const payload = useCache ? withEphemeralCache(system, tools, messages) : { system, tools, messages };
    const response = await opts.model({
      model: modelId,
      max_tokens: 1024,
      system: payload.system,
      tools: payload.tools,
      messages: payload.messages,
    });

    usage.input_tokens += response.usage.input_tokens ?? 0;
    usage.output_tokens += response.usage.output_tokens ?? 0;
    usage.cache_read_input_tokens += response.usage.cache_read_input_tokens ?? 0;
    usage.cache_creation_input_tokens += response.usage.cache_creation_input_tokens ?? 0;
    playerCostUsd += cost(response.usage, modelId) ?? 0;

    messages.push({ role: "assistant", content: response.content });
    const calls = response.content.filter(isToolUse);
    if (calls.length === 0) {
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

      const prevEvents = session.events.length;
      try {
        let out = await session.execute(call, thinkingText);
        const newEvent = session.events.length > prevEvents ? session.events[session.events.length - 1] : undefined;

        if (opts.arm === "auto-triggered-keyframes" && newEvent && call.name !== "report_surprise" && call.name !== "observe_screen") {
          const trig = detectAutoKeyframeTrigger(newEvent);
          if (trig) {
            keyframeTriggers += 1;
            triggerBreakdown[trig] = (triggerBreakdown[trig] ?? 0) + 1;
          } else {
            // Suppress keyframe strip on normal steps: return settled frame only.
            out = session.formatPlayerView(newEvent.post_state);
          }
        } else if (opts.arm === "always-keyframes" && newEvent && newEvent.keyframe_strip) {
          keyframeTriggers += 1;
          triggerBreakdown.always = (triggerBreakdown.always ?? 0) + 1;
        }

        if (Array.isArray(out)) {
          const imgs = out.filter((b): b is ImageBlock => b.type === "image");
          if (imgs.length >= 2) {
            // Image 0..n-2 are keyframe strip/panels, final image is settled screen.
            for (let i = 0; i < imgs.length - 1; i++) {
              keyframeStripsAttached += 1;
              stripImageTokensEst += estimatePngBlockTokens(imgs[i]!);
            }
            settledImagesAttached += 1;
            settledImageTokensEst += estimatePngBlockTokens(imgs[imgs.length - 1]!);
          } else if (imgs.length === 1) {
            settledImagesAttached += 1;
            settledImageTokensEst += estimatePngBlockTokens(imgs[0]!);
          }
        }

        results.push({ type: "tool_result", tool_use_id: call.id, content: out });
      } catch (err) {
        results.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: err instanceof Error ? err.message : String(err),
          is_error: true,
        });
      }

      const fin = fightEndedVerdict(session.lastState);
      if (fin) endedMidTurn = { verdict: fin, reason: `fight ended (${fin})` };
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

  let totalActions = 0;
  let dragActions = 0;
  let noopDrags = 0;
  let bridgeErrors = 0;
  let noopActions = 0;
  for (const e of session.events) {
    if (e.player_surprise !== undefined || e.what_happened_reason !== undefined) continue;
    totalActions += 1;
    if (e.action.kind === "drag") dragActions += 1;
    if (!e.ok) {
      bridgeErrors += 1;
    } else if (isNoopAction(e)) {
      noopActions += 1;
      if (e.action.kind === "drag") noopDrags += 1;
    }
  }

  const gameTurns = session.lastState?.fight?.turn ?? Math.max(0, ...session.events.map((e) => e.turn));

  return {
    seed: opts.seed,
    arm: opts.arm,
    verdict,
    reason,
    steps,
    gameTurns,
    totalActions,
    dragActions,
    noopDrags,
    noopDragRate: dragActions > 0 ? noopDrags / dragActions : 0,
    bridgeErrors,
    noopActions,
    invalidOrNoopActions: bridgeErrors + noopActions,
    keyframeTriggers,
    keyframeTriggerRate: totalActions > 0 ? keyframeTriggers / totalActions : 0,
    triggerBreakdown,
    settledImagesAttached,
    keyframeStripsAttached,
    settledImageTokensEst,
    stripImageTokensEst,
    totalImageTokensEst: settledImageTokensEst + stripImageTokensEst,
    playerCostUsd,
    monitorCostUsd: llmMon.costUsd,
    totalCostUsd: playerCostUsd + llmMon.costUsd,
    monitorCalls: llmMon.calls,
    wallMs: Date.now() - t0,
    findingsByCategory: countFindingsByCategory(session.findings),
    findings: session.findings,
    usage,
  };
}

export type ArmSummary = {
  arm: KeyframesArm;
  fights: number;
  wins: number;
  losses: number;
  stepLimits: number;
  halted: number;
  meanSteps: number;
  totalActions: number;
  totalDragActions: number;
  totalNoopDrags: number;
  noopDragRate: number;
  totalInvalidOrNoop: number;
  totalKeyframeTriggers: number;
  keyframeTriggerRate: number;
  totalStripsAttached: number;
  meanImageTokensEst: number;
  meanStripImageTokensEst: number;
  meanTotalCostUsd: number;
  minTotalCostUsd: number;
  maxTotalCostUsd: number;
  sumTotalCostUsd: number;
  sumPlayerCostUsd: number;
  sumMonitorCostUsd: number;
  meanWallMs: number;
  findingsByCategory: Record<FindingCategory, number>;
};

export function aggregateByArm(results: readonly KeyframesFightMetrics[]): ArmSummary[] {
  const arms = [...new Set(results.map((r) => r.arm))];
  return arms.map((arm) => {
    const rows = results.filter((r) => r.arm === arm);
    const n = rows.length || 1;
    const totalActions = rows.reduce((s, r) => s + r.totalActions, 0);
    const totalDragActions = rows.reduce((s, r) => s + r.dragActions, 0);
    const totalNoopDrags = rows.reduce((s, r) => s + r.noopDrags, 0);
    const totalInvalidOrNoop = rows.reduce((s, r) => s + r.invalidOrNoopActions, 0);
    const totalKeyframeTriggers = rows.reduce((s, r) => s + r.keyframeTriggers, 0);
    const totalStripsAttached = rows.reduce((s, r) => s + r.keyframeStripsAttached, 0);
    const costs = rows.map((r) => r.totalCostUsd);
    const sumTotalCostUsd = costs.reduce((s, c) => s + c, 0);
    const findingsByCategory = emptyFindingCounts();
    for (const r of rows) {
      for (const k of Object.keys(findingsByCategory) as FindingCategory[]) {
        findingsByCategory[k] += r.findingsByCategory[k];
      }
    }
    return {
      arm,
      fights: rows.length,
      wins: rows.filter((r) => r.verdict === "win").length,
      losses: rows.filter((r) => r.verdict === "loss").length,
      stepLimits: rows.filter((r) => r.verdict === "step_limit").length,
      halted: rows.filter((r) => r.verdict === "halted").length,
      meanSteps: rows.reduce((s, r) => s + r.steps, 0) / n,
      totalActions,
      totalDragActions,
      totalNoopDrags,
      noopDragRate: totalDragActions > 0 ? totalNoopDrags / totalDragActions : 0,
      totalInvalidOrNoop,
      totalKeyframeTriggers,
      keyframeTriggerRate: totalActions > 0 ? totalKeyframeTriggers / totalActions : 0,
      totalStripsAttached,
      meanImageTokensEst: rows.reduce((s, r) => s + r.totalImageTokensEst, 0) / n,
      meanStripImageTokensEst: rows.reduce((s, r) => s + r.stripImageTokensEst, 0) / n,
      meanTotalCostUsd: sumTotalCostUsd / n,
      minTotalCostUsd: costs.length ? Math.min(...costs) : 0,
      maxTotalCostUsd: costs.length ? Math.max(...costs) : 0,
      sumTotalCostUsd,
      sumPlayerCostUsd: rows.reduce((s, r) => s + r.playerCostUsd, 0),
      sumMonitorCostUsd: rows.reduce((s, r) => s + r.monitorCostUsd, 0),
      meanWallMs: rows.reduce((s, r) => s + r.wallMs, 0) / n,
      findingsByCategory,
    };
  });
}

function formatSummary(results: readonly KeyframesFightMetrics[]): string {
  const summaries = aggregateByArm(results);
  const control = summaries.find((s) => s.arm === "always-keyframes");
  const lines: string[] = [
    "",
    "=== Aggregate Summary ===",
    "arm                      | win   | steps | noop-drag (rate) | trig (rate) | strips | imgTok(strip) | mean$   | vs-ctrl | wall(s) | bug/ux/per/har/obs",
  ];
  for (const s of summaries) {
    const delta =
      control && control.meanTotalCostUsd > 0
        ? `${(((s.meanTotalCostUsd - control.meanTotalCostUsd) / control.meanTotalCostUsd) * 100).toFixed(1)}%`
        : "n/a";
    const fc = s.findingsByCategory;
    lines.push(
      `${s.arm.padEnd(24)} | ${String(s.wins).padStart(2)}/${String(s.fights).padEnd(2)} | ` +
        `${s.meanSteps.toFixed(1).padStart(5)} | ` +
        `${String(s.totalNoopDrags).padStart(2)}/${String(s.totalDragActions).padEnd(3)} (${(s.noopDragRate * 100).toFixed(1).padStart(4)}%) | ` +
        `${String(s.totalKeyframeTriggers).padStart(3)} (${(s.keyframeTriggerRate * 100).toFixed(1).padStart(4)}%) | ` +
        `${String(s.totalStripsAttached).padStart(6)} | ` +
        `${Math.round(s.meanImageTokensEst).toString().padStart(6)}(${Math.round(s.meanStripImageTokensEst).toString().padStart(5)}) | ` +
        `$${s.meanTotalCostUsd.toFixed(4)} | ${delta.padStart(7)} | ` +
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
      arms: { type: "string", default: ALL_ARMS.join(",") },
      row: { type: "string", default: "1" },
      "max-steps": { type: "string", default: "30" },
      "max-usd": { type: "string", default: "3.0" },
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
  const arms = values.arms.split(",").map((s) => s.trim() as KeyframesArm);
  const row = Number(values.row);
  const maxSteps = Number(values["max-steps"]);
  const maxUsd = Number(values["max-usd"]);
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
    `q-026 Spygame Surface C keyframes comparison: seeds=[${seeds.join(",")}] arms=[${arms.join(",")}] ` +
      `mode=fight row=${row} maxSteps=${maxSteps} maxUsd=$${maxUsd.toFixed(2)} player=${playerModelId} monitor=${monitorModelId}`,
  );

  const results: KeyframesFightMetrics[] = [];
  let spentUsd = 0;

  outer: for (const seed of seeds) {
    for (const arm of arms) {
      if (spentUsd >= maxUsd) {
        emit(`Budget cap reached ($${spentUsd.toFixed(4)} >= $${maxUsd.toFixed(2)}); stopping early.`);
        break outer;
      }
      const runTag = `q026-${arm}-s${seed}-${stamp}`;
      const playerModel = recording(realModel(client), resolve(traceDir, `${runTag}-player.jsonl`), {
        env: { kind: "spygame-q026-player", arm, seed, model: playerModelId },
        redactImages: true,
      });
      const monitorModel = recording(realModel(client), resolve(traceDir, `${runTag}-monitor.jsonl`), {
        env: { kind: "spygame-q026-monitor", arm, seed, model: monitorModelId },
        redactImages: true,
      });
      const bridge = new LoveSpygameBridge({ width: 1280, height: 800 });

      try {
        const m = await runKeyframesFight({
          arm,
          seed,
          row,
          maxSteps,
          model: playerModel,
          modelId: playerModelId,
          monitorModel,
          monitorModelId,
          bridge,
          screenshotDir: resolve("scratch", runTag),
          eventLogPath: resolve(traceDir, `${runTag}-events.jsonl`),
        });
        results.push(m);
        spentUsd += m.totalCostUsd;
        const fc = m.findingsByCategory;
        emit(
          `seed=${seed} arm=${arm.padEnd(24)} verdict=${m.verdict.padEnd(10)} steps=${String(m.steps).padStart(2)} ` +
            `turns=${String(m.gameTurns).padStart(2)} acts=${String(m.totalActions).padStart(2)} ` +
            `noopDrag=${m.noopDrags}/${m.dragActions} trig=${m.keyframeTriggers}(${(m.keyframeTriggerRate * 100).toFixed(0)}%) ` +
            `strips=${m.keyframeStripsAttached} imgTok=${m.totalImageTokensEst}(strip=${m.stripImageTokensEst}) ` +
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
  emit(`RIOJA_SPENT_USD=${spentUsd.toFixed(4)}`);
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, `${logLines.join("\n")}\n\n--- JSON ---\n${JSON.stringify(results, null, 2)}\n`, "utf8");
    console.log(`Log written to ${logPath}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
