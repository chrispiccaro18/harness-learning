// Runnable CLI to play PATH//HACK with any surface + real-time monitor combo.
//
// Examples:
//   ./run envs/spygame/play.ts --surface headless --format compact --monitor triggered --seed 42 --max-steps 8
//   ./run envs/spygame/play.ts --surface vision-raw --mode fresh --monitor non-wait --seed 42 --max-steps 20 --distill scratch/mental-model.md
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { realModel, recording } from "../../kit/anthropic/fakes.ts";
import { codeMonitor, type Monitor } from "./events.ts";
import type { ObservationStyle } from "./format.ts";
import { HeadlessSpygameBridge } from "./headless.ts";
import { LoveSpygameBridge } from "./love.ts";
import { llmMonitor, type MonitorMode } from "./monitor.ts";
import { distillMentalModel, runSpygamePlayer } from "./player.ts";
import type { SpygameBridge } from "./protocol.ts";
import type { PlayerSurface } from "./tools.ts";

const { values } = parseArgs({
  options: {
    surface: { type: "string", default: "headless" },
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

const surface = values.surface as PlayerSurface;
const mode = values.mode as "fight" | "run" | "fresh";
const style = values.format as ObservationStyle;
const monitorKind = values.monitor as "code" | MonitorMode;
const seed = Number(values.seed);
const row = Number(values.row);
const maxSteps = Number(values["max-steps"]);
const useCache = !values["no-cache"];
const distillPath = values.distill ? resolve(values.distill) : null;

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runTag = `spygame-${mode}-${surface}-${monitorKind}-s${seed}-${stamp}`;
const traceDir = resolve("traces", "raw");
mkdirSync(traceDir, { recursive: true });

const playerTracePath = resolve(traceDir, `${runTag}-player.jsonl`);
const monitorTracePath = resolve(traceDir, `${runTag}-monitor.jsonl`);
const eventLogPath = resolve(traceDir, `${runTag}-events.jsonl`);
const screenshotDir = surface === "headless" ? undefined : resolve("scratch", runTag);

const redactImages = surface !== "headless";
const playerModel = recording(realModel(client), playerTracePath, {
  env: { kind: "spygame-player", mode, surface, seed },
  redactImages,
});
const monitors: Monitor[] = [codeMonitor()];
let llmMon: ReturnType<typeof llmMonitor> | null = null;
if (monitorKind === "triggered" || monitorKind === "non-wait" || monitorKind === "always") {
  const monitorModel = recording(realModel(client), monitorTracePath, {
    env: { kind: "spygame-monitor", mode, surface, seed },
    redactImages,
  });
  llmMon = llmMonitor({
    model: monitorModel,
    modelId: MODEL,
    mode: monitorKind,
    includeScreenshots: surface !== "headless",
  });
  monitors.push(llmMon);
}

const bridge: SpygameBridge =
  surface === "headless" ? new HeadlessSpygameBridge() : new LoveSpygameBridge({ width: 1280, height: 800 });

try {
  console.log(
    `Playing spygame: mode=${mode} surface=${surface} format=${style} monitor=${monitorKind} ` +
      `cache=${useCache} seed=${seed} maxSteps=${maxSteps}`,
  );
  const result = await runSpygamePlayer({
    model: playerModel,
    modelId: MODEL,
    bridge,
    surface,
    style,
    cache: useCache,
    start: { seed, mode, row, kind: "fight" },
    maxSteps,
    screenshotDir,
    eventLogPath,
    monitors,
  });

  console.log(
    `Done: verdict=${result.verdict} (${result.reason}) steps=${result.steps} gameTurns=${result.gameTurns} ` +
      `events=${result.events.length} findings=${result.findings.length}`,
  );
  console.log(
    `Player usage: in=${result.usage.input_tokens} out=${result.usage.output_tokens} ` +
      `cache_read=${result.usage.cache_read_input_tokens} cache_write=${result.usage.cache_creation_input_tokens}`,
  );
  if (llmMon) {
    console.log(`LLM monitor: calls=${llmMon.calls} in=${llmMon.usage.input} out=${llmMon.usage.output}`);
  }
  for (const f of result.findings) {
    console.log(`  [${f.severity}] (${f.source}/${f.category}) #${f.seq}: ${f.summary} — ${f.detail}`);
  }
  if (distillPath) {
    console.log(`Distilling player-learned mental model -> ${distillPath}...`);
    const distilled = await distillMentalModel({
      model: playerModel,
      modelId: MODEL,
      messages: result.messages,
    });
    mkdirSync(dirname(distillPath), { recursive: true });
    writeFileSync(distillPath, distilled.markdown + "\n", "utf8");
    console.log(`Mental model written (${distilled.markdown.length} chars).`);
  }
  console.log(`Logs:\n  events:  ${eventLogPath}\n  player:  ${playerTracePath}`);
} finally {
  await bridge.close();
}
