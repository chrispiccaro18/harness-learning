// Runnable CLI to play PATH//HACK with any surface + visibility arm + real-time monitor combo.
//
// Examples:
//   ./run field/spygame/play.ts --surface headless --format compact --monitor triggered --seed 42 --max-steps 8
//   ./run field/spygame/play.ts --surface vision-raw --visibility keyframes --mode fresh --monitor triggered --seed 42 --max-steps 80 --distill scratch/mental-model-keyframes.md
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { realModel, recording } from "../../kit/anthropic/fakes.ts";
import { codeMonitor, type Monitor, type MotionCueGenerator } from "../../envs/spygame/events.ts";
import type { ObservationStyle } from "../../envs/spygame/format.ts";
import { HeadlessSpygameBridge } from "../../envs/spygame/headless.ts";
import { LoveSpygameBridge } from "../../envs/spygame/love.ts";
import { llmMonitor, type MonitorMode, visualMotionCueGenerator } from "./monitor.ts";
import { defaultPlayerSystem, distillMentalModel, freshPlayerSystem, runSpygamePlayer } from "./player.ts";
import { spygameStamp } from "./version.ts";
import type { SpygameBridge } from "../../envs/spygame/protocol.ts";
import { type AnimationVisibility, type PlayerSurface, toolsForSurface, type WhatHappenedMode } from "../../envs/spygame/tools.ts";

const { values } = parseArgs({
  options: {
    model: { type: "string", default: MODEL },
    "monitor-model": { type: "string", default: MODEL },
    surface: { type: "string", default: "headless" },
    visibility: { type: "string" },
    "what-happened-mode": { type: "string", default: "keyframes" },
    "cue-source": { type: "string", default: "visual" },
    mode: { type: "string", default: "fight" },
    format: { type: "string", default: "compact" },
    monitor: { type: "string", default: "triggered" },
    seed: { type: "string", default: "42" },
    row: { type: "string", default: "1" },
    "max-steps": { type: "string", default: "8" },
    "no-cache": { type: "boolean", default: false },
    distill: { type: "string" },
  },
});

const playerModelId = values.model;
const monitorModelId = values["monitor-model"];
const surface = values.surface as PlayerSurface;
const visibility = (values.visibility ?? (surface === "vision-raw" ? "keyframes" : "baseline")) as AnimationVisibility;
const whatHappenedMode = values["what-happened-mode"] as WhatHappenedMode;
const cueSource = values["cue-source"] as "visual" | "diff";
const mode = values.mode as "fight" | "run" | "fresh";
const style = values.format as ObservationStyle;
const monitorKind = values.monitor as "code" | MonitorMode;
const seed = Number(values.seed);
const row = Number(values.row);
const maxSteps = Number(values["max-steps"]);
const useCache = !values["no-cache"];
const distillPath = values.distill ? resolve(values.distill) : null;

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const modelSlug = playerModelId.replace(/[^a-zA-Z0-9.-]+/g, "_");
const runTag = `spygame-${modelSlug}-${mode}-${surface}-${visibility}-${monitorKind}-s${seed}-${stamp}`;
const traceDir = resolve("traces", "raw");
mkdirSync(traceDir, { recursive: true });

const playerTracePath = resolve(traceDir, `${runTag}-player.jsonl`);
const monitorTracePath = resolve(traceDir, `${runTag}-monitor.jsonl`);
const cueTracePath = resolve(traceDir, `${runTag}-cue.jsonl`);
const eventLogPath = resolve(traceDir, `${runTag}-events.jsonl`);
const screenshotDir = surface === "headless" ? undefined : resolve("scratch", runTag);

const redactImages = surface !== "headless";
const harness = spygameStamp();
const playerModel = recording(realModel(client), playerTracePath, {
  env: { kind: "spygame-player", model: playerModelId, mode, surface, visibility, seed, harness },
  redactImages,
});

let motionCueGen: MotionCueGenerator | undefined;
const needsVisualCue =
  surface !== "headless" &&
  cueSource === "visual" &&
  (visibility === "motion-cue" || (visibility === "what-happened" && whatHappenedMode === "visual-narration"));
if (needsVisualCue) {
  const cueModel = recording(realModel(client), cueTracePath, {
    env: { kind: "spygame-motion-cue", model: monitorModelId, mode, surface, visibility, seed, harness },
    redactImages,
  });
  motionCueGen = visualMotionCueGenerator({ model: cueModel, modelId: monitorModelId });
}

const monitors: Monitor[] = [codeMonitor()];
let llmMon: ReturnType<typeof llmMonitor> | null = null;
if (monitorKind === "triggered" || monitorKind === "non-wait" || monitorKind === "always") {
  const monitorModel = recording(realModel(client), monitorTracePath, {
    env: { kind: "spygame-monitor", model: monitorModelId, mode, surface, visibility, seed, harness },
    redactImages,
  });
  llmMon = llmMonitor({
    model: monitorModel,
    modelId: monitorModelId,
    mode: monitorKind,
    includeScreenshots: surface !== "headless",
  });
  monitors.push(llmMon);
}

const bridge: SpygameBridge =
  surface === "headless" ? new HeadlessSpygameBridge() : new LoveSpygameBridge({ width: 1280, height: 800 });

try {
  console.log(
    `Playing spygame: model=${playerModelId} monitorModel=${monitorModelId} mode=${mode} surface=${surface} ` +
      `visibility=${visibility} format=${style} monitor=${monitorKind} cache=${useCache} seed=${seed} maxSteps=${maxSteps}`,
  );
  const result = await runSpygamePlayer({
    model: playerModel,
    modelId: playerModelId,
    bridge,
    surface,
    visibility,
    whatHappenedMode,
    motionCueGenerator: motionCueGen,
    style,
    cache: useCache,
    start: { seed, mode, row, kind: "fight" },
    maxSteps,
    screenshotDir,
    eventLogPath,
    monitors,
  });

  const totalInput =
    result.usage.input_tokens + result.usage.cache_read_input_tokens + result.usage.cache_creation_input_tokens;
  const cachePct = totalInput > 0 ? ((result.usage.cache_read_input_tokens / totalInput) * 100).toFixed(1) : "0.0";
  const totalCost = result.costUsd + (llmMon?.costUsd ?? 0) + (motionCueGen?.costUsd ?? 0);

  console.log(
    `Done: verdict=${result.verdict} (${result.reason}) steps=${result.steps} gameTurns=${result.gameTurns} ` +
      `events=${result.events.length} surprises=${result.surpriseCalls} what_happened=${result.whatHappenedCalls} ` +
      `findings=${result.findings.length}`,
  );
  console.log(
    `Player usage: in=${result.usage.input_tokens} out=${result.usage.output_tokens} ` +
      `cache_read=${result.usage.cache_read_input_tokens} (${cachePct}%) cache_write=${result.usage.cache_creation_input_tokens} ` +
      `cost=$${result.costUsd.toFixed(4)}`,
  );
  if (motionCueGen) {
    console.log(
      `Motion cue: calls=${motionCueGen.calls} in=${motionCueGen.usage.input} out=${motionCueGen.usage.output} ` +
        `cost=$${motionCueGen.costUsd.toFixed(4)}`,
    );
  }
  if (llmMon) {
    console.log(
      `LLM monitor: calls=${llmMon.calls} in=${llmMon.usage.input} out=${llmMon.usage.output} ` +
        `cost=$${llmMon.costUsd.toFixed(4)}`,
    );
  }
  console.log(`Total cost (player+cue+monitor): $${totalCost.toFixed(4)}`);
  for (const f of result.findings) {
    console.log(`  [${f.severity}] (${f.source}/${f.category}) #${f.seq}: ${f.summary} — ${f.detail}`);
  }
  if (distillPath) {
    console.log(`Distilling player-learned mental model -> ${distillPath}...`);
    const playerSystem =
      mode === "fresh"
        ? freshPlayerSystem(surface, visibility, whatHappenedMode)
        : defaultPlayerSystem(surface, visibility, whatHappenedMode);
    const distilled = await distillMentalModel({
      model: playerModel,
      modelId: playerModelId,
      messages: result.messages,
      system: playerSystem,
      tools: toolsForSurface(surface, visibility),
      cache: useCache,
    });
    mkdirSync(dirname(distillPath), { recursive: true });
    writeFileSync(distillPath, distilled.markdown + "\n", "utf8");
    console.log(
      `Mental model written (${distilled.markdown.length} chars, cache_read=${distilled.usage.cache_read}, cost=$${distilled.costUsd.toFixed(4)}).`,
    );
  }
  console.log(`Logs:\n  events:  ${eventLogPath}\n  player:  ${playerTracePath}`);
} finally {
  await bridge.close();
}
