// Image-history compaction comparison for PATH//HACK Surface C (`DECISIONS.md` S-08).
//
// Compares three image-retention policies interleaved seed-by-seed on Surface C
// (`LoveSpygameBridge`, `vision-raw`, `auto-triggered-keyframes`) to test whether
// dropping older screenshot blocks keeps long fights under Haiku's 100K context
// tier without hurting win rate or spatial UX detection:
// - `uncompacted-images` (control): retain every historical screenshot block
// - `keep-last-3-images`: replace image blocks older than the 3 most recent user turns
// - `keep-last-1-image`: retain only the latest user turn's screenshot(s)
//
// Usage:
//   ./run field/spygame/compare-compaction.ts --runs 5 --log field/spygame/runs/q-NNN-spain.log
import type Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { codeMonitor, type FindingCategory, type Monitor, type MonitorFinding } from "../../envs/spygame/events.ts";
import { LoveSpygameBridge } from "../../envs/spygame/love.ts";
import type { GameObservation, SpygameBridge } from "../../envs/spygame/protocol.ts";
import { createSpygameSession } from "../../envs/spygame/session.ts";
import { toolsForSurface } from "../../envs/spygame/tools.ts";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel, recording } from "../../kit/anthropic/fakes.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { autoKeyframesPlayerSystem, detectAutoKeyframeTrigger } from "./compare-keyframes.ts";
import { seedsFromArgs } from "./compare-monitor.ts";
import { countFindingsByCategory, isNoopAction } from "./compare-shapes.ts";
import { llmMonitor } from "./monitor.ts";
import type { PlayerVerdict } from "./player.ts";
import { spygameStamp } from "./version.ts";

export type CompactionArm = "uncompacted-images" | "keep-last-3-images" | "keep-last-1-image";

export const COMPACTION_ARMS: readonly CompactionArm[] = [
  "uncompacted-images",
  "keep-last-3-images",
  "keep-last-1-image",
];

const PLACEHOLDER_TEXT = "[earlier screenshot omitted to stay under context window]";

/**
 * Pure image-history compactor: replaces `image` blocks in user messages (and
 * nested `tool_result.content` arrays) older than the most recent `keepRecentUserTurns`
 * user turns with a short text placeholder. Returns a new message array and the
 * count of omitted image blocks.
 */
export function compactImageHistory(
  messages: readonly Anthropic.MessageParam[],
  keepRecentUserTurns: number | null,
): { messages: Anthropic.MessageParam[]; omittedImages: number } {
  if (keepRecentUserTurns === null) {
    return { messages: [...messages], omittedImages: 0 };
  }

  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.role === "user") userIndices.push(i);
  }
  const keepSet = new Set(userIndices.slice(-Math.max(1, keepRecentUserTurns)));
  let omittedImages = 0;

  const compacted = messages.map((msg, idx) => {
    if (msg.role !== "user" || keepSet.has(idx) || typeof msg.content === "string") {
      return msg;
    }
    const newBlocks = msg.content.map((block): Anthropic.ContentBlockParam => {
      if (block.type === "image") {
        omittedImages += 1;
        return { type: "text", text: PLACEHOLDER_TEXT };
      }
      if (block.type === "tool_result" && Array.isArray(block.content)) {
        const nextInner = block.content.map((inner) => {
          if (inner.type === "image") {
            omittedImages += 1;
            return { type: "text" as const, text: PLACEHOLDER_TEXT };
          }
          return inner;
        });
        return { ...block, content: nextInner };
      }
      return block;
    });
    return { role: "user" as const, content: newBlocks };
  });

  return { messages: compacted, omittedImages };
}

function keepTurnsForArm(arm: CompactionArm): number | null {
  if (arm === "keep-last-3-images") return 3;
  if (arm === "keep-last-1-image") return 1;
  return null;
}

function fightEndedVerdict(obs: GameObservation | null): "win" | "loss" | null {
  if (!obs) return null;
  if (obs.run_result === "loss" || obs.screen === "gameover") return "loss";
  if (obs.run_result === "run_complete" || obs.screen === "reward") return "win";
  return null;
}

export type CompactionFightMetrics = {
  seed: number;
  arm: CompactionArm;
  verdict: PlayerVerdict;
  reason: string;
  steps: number;
  gameTurns: number;
  totalActions: number;
  invalidOrNoopActions: number;
  omittedImagesMax: number;
  peakRequestInputTokens: number;
  playerCostUsd: number;
  monitorCostUsd: number;
  totalCostUsd: number;
  monitorCalls: number;
  wallMs: number;
  findingsByCategory: Record<FindingCategory, number>;
  findings: MonitorFinding[];
};

export async function runCompactionFight(opts: {
  arm: CompactionArm;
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
}): Promise<CompactionFightMetrics> {
  const row = opts.row ?? 1;
  const maxSteps = opts.maxSteps ?? 40;
  const modelId = opts.modelId ?? MODEL;
  const monitorModelId = opts.monitorModelId ?? MODEL;
  const keepRecent = keepTurnsForArm(opts.arm);
  const t0 = Date.now();

  const tools = toolsForSurface("vision-raw", "baseline");
  const system = autoKeyframesPlayerSystem();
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
    visibility: "keyframes",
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

  const messages: Anthropic.MessageParam[] = [{ role: "user", content: initialContent }];
  let playerCostUsd = 0;
  let steps = 0;
  let verdict: PlayerVerdict = "step_limit";
  let reason = `reached maxSteps (${maxSteps})`;
  let omittedImagesMax = 0;
  let peakRequestInputTokens = 0;

  for (let step = 1; step <= maxSteps; step++) {
    steps = step;
    const { messages: reqMessages, omittedImages } = compactImageHistory(messages, keepRecent);
    if (omittedImages > omittedImagesMax) omittedImagesMax = omittedImages;

    const response = await opts.model({
      model: modelId,
      max_tokens: 1024,
      system,
      tools,
      messages: reqMessages,
    });
    const reqTokens =
      (response.usage.input_tokens ?? 0) +
      (response.usage.cache_read_input_tokens ?? 0) +
      (response.usage.cache_creation_input_tokens ?? 0);
    if (reqTokens > peakRequestInputTokens) peakRequestInputTokens = reqTokens;
    playerCostUsd += cost(response.usage, modelId) ?? 0;

    messages.push({ role: "assistant", content: response.content });
    const calls = response.content.filter(isToolUse);
    if (calls.length === 0) {
      verdict = "end_turn";
      reason = response.stop_reason ?? "end_turn";
      break;
    }

    const results: Anthropic.ToolResultBlockParam[] = [];
    let endedMidTurn: { verdict: PlayerVerdict; reason: string } | null = null;
    for (const call of calls) {
      if (session.halted || endedMidTurn) {
        results.push({ type: "tool_result", tool_use_id: call.id, content: "Skipped: run ended.", is_error: true });
        continue;
      }
      const prevEvents = session.events.length;
      try {
        let out = await session.execute(call);
        const newEvent = session.events.length > prevEvents ? session.events[session.events.length - 1] : undefined;
        if (newEvent && call.name !== "report_surprise" && call.name !== "observe_screen") {
          if (!detectAutoKeyframeTrigger(newEvent)) {
            out = session.formatPlayerView(newEvent.post_state);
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
  let invalidOrNoopActions = 0;
  for (const e of session.events) {
    if (e.player_surprise !== undefined || e.what_happened_reason !== undefined) continue;
    totalActions += 1;
    if (!e.ok || isNoopAction(e)) invalidOrNoopActions += 1;
  }

  return {
    seed: opts.seed,
    arm: opts.arm,
    verdict,
    reason,
    steps,
    gameTurns: session.lastState?.fight?.turn ?? 0,
    totalActions,
    invalidOrNoopActions,
    omittedImagesMax,
    peakRequestInputTokens,
    playerCostUsd,
    monitorCostUsd: llmMon.costUsd,
    totalCostUsd: playerCostUsd + llmMon.costUsd,
    monitorCalls: llmMon.calls,
    wallMs: Date.now() - t0,
    findingsByCategory: countFindingsByCategory(session.findings),
    findings: session.findings,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string" },
      seeds: { type: "string" },
      arms: { type: "string", default: COMPACTION_ARMS.join(",") },
      row: { type: "string", default: "1" },
      "max-steps": { type: "string", default: "40" },
      "max-usd": { type: "string", default: "3.0" },
      model: { type: "string", default: MODEL },
      "monitor-model": { type: "string", default: MODEL },
      log: { type: "string" },
    },
  });

  const stamp = spygameStamp();
  if (stamp.origin === "unrecorded") {
    throw new Error(`spygame harness version ${stamp.id} is unrecorded in field/spygame/versions.jsonl`);
  }

  const seeds = seedsFromArgs(values.seeds, values.runs);
  const arms = values.arms.split(",").map((s) => s.trim() as CompactionArm);
  const row = Number(values.row);
  const maxSteps = Number(values["max-steps"]);
  const maxUsd = Number(values["max-usd"]);
  const playerModelId = values.model;
  const monitorModelId = values["monitor-model"];
  const logPath = values.log ? resolve(values.log) : null;

  const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
  const traceDir = resolve("traces", "raw");
  mkdirSync(traceDir, { recursive: true });

  const logLines: string[] = [];
  const emit = (line: string) => {
    console.log(line);
    logLines.push(line);
  };

  emit(`harness version ${stamp.id} (${stamp.origin})`);
  emit(
    `S-08 Spygame Surface C image compaction: seeds=[${seeds.join(",")}] arms=[${arms.join(",")}] ` +
      `mode=fight row=${row} maxSteps=${maxSteps} maxUsd=$${maxUsd.toFixed(2)} player=${playerModelId} monitor=${monitorModelId}`,
  );

  let spentUsd = 0;
  let fights = 0;

  outer: for (const seed of seeds) {
    for (const arm of arms) {
      if (spentUsd >= maxUsd) {
        emit(`Budget cap reached ($${spentUsd.toFixed(4)} >= $${maxUsd.toFixed(2)}); stopping early.`);
        break outer;
      }
      const runTag = `s08-${arm}-s${seed}-${runStamp}`;
      const playerModel = recording(realModel(client), resolve(traceDir, `${runTag}-player.jsonl`), {
        env: { kind: "spygame-s08-player", harness: stamp.id, arm, seed, model: playerModelId },
        redactImages: true,
      });
      const monitorModel = recording(realModel(client), resolve(traceDir, `${runTag}-monitor.jsonl`), {
        env: { kind: "spygame-s08-monitor", harness: stamp.id, arm, seed, model: monitorModelId },
        redactImages: true,
      });
      const bridge = new LoveSpygameBridge({ width: 1280, height: 800 });

      try {
        const m = await runCompactionFight({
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
        spentUsd += m.totalCostUsd;
        fights += 1;
        const fc = m.findingsByCategory;
        emit(
          `seed=${seed} arm=${arm.padEnd(18)} verdict=${m.verdict.padEnd(10)} steps=${String(m.steps).padStart(2)} ` +
            `turns=${String(m.gameTurns).padStart(2)} acts=${String(m.totalActions).padStart(2)} ` +
            `invalid=${m.invalidOrNoopActions}/${m.totalActions} omit=${m.omittedImagesMax} peakTok=${m.peakRequestInputTokens} ` +
            `cost=$${m.totalCostUsd.toFixed(4)}(p=$${m.playerCostUsd.toFixed(4)},m=$${m.monitorCostUsd.toFixed(4)}/${m.monitorCalls}c) ` +
            `wall=${(m.wallMs / 1000).toFixed(1)}s findings=bug:${fc.game_bug}/ux:${fc.ux_mismatch}/per:${fc.perception_error}/har:${fc.harness_error}/obs:${fc.observation}`,
        );
      } finally {
        await bridge.close();
      }
    }
  }

  emit(`Grand total API spend: $${spentUsd.toFixed(4)} across ${fights} fights`);
  emit(`RIOJA_SPENT_USD=${spentUsd.toFixed(4)}`);
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, `${logLines.join("\n")}\n`, "utf8");
    console.log(`Log written to ${logPath}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
