// Runnable CLI to play PATH//HACK with any surface + real-time monitor combo.
//
// Examples:
//   ./run envs/spygame/play.ts --surface headless --format compact --monitor code --seed 42 --max-steps 8
//   ./run envs/spygame/play.ts --surface headless --monitor triggered --seed 42 --max-steps 8
//   ./run envs/spygame/play.ts --surface vision-semantic --monitor triggered --seed 42 --max-steps 6
//   ./run envs/spygame/play.ts --surface vision-raw --monitor always --seed 42 --max-steps 6
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { realModel, recording } from "../../kit/anthropic/fakes.ts";
import { codeMonitor, type Monitor } from "./events.ts";
import type { ObservationStyle } from "./format.ts";
import { HeadlessSpygameBridge } from "./headless.ts";
import { LoveSpygameBridge } from "./love.ts";
import { llmMonitor } from "./monitor.ts";
import { runSpygamePlayer } from "./player.ts";
import type { SpygameBridge } from "./protocol.ts";
import type { PlayerSurface } from "./tools.ts";

const { values } = parseArgs({
  options: {
    surface: { type: "string", default: "headless" },
    format: { type: "string", default: "compact" },
    monitor: { type: "string", default: "triggered" },
    seed: { type: "string", default: "42" },
    row: { type: "string", default: "1" },
    "max-steps": { type: "string", default: "8" },
  },
});

const surface = values.surface as PlayerSurface;
const style = values.format as ObservationStyle;
const monitorKind = values.monitor as "code" | "triggered" | "always";
const seed = Number(values.seed);
const row = Number(values.row);
const maxSteps = Number(values["max-steps"]);

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runTag = `spygame-${surface}-${monitorKind}-s${seed}-${stamp}`;
const traceDir = resolve("traces", "raw");
mkdirSync(traceDir, { recursive: true });

const playerTracePath = resolve(traceDir, `${runTag}-player.jsonl`);
const monitorTracePath = resolve(traceDir, `${runTag}-monitor.jsonl`);
const eventLogPath = resolve(traceDir, `${runTag}-events.jsonl`);
const screenshotDir = surface === "headless" ? undefined : resolve("scratch", runTag);

const playerModel = recording(realModel(client), playerTracePath, { env: { kind: "spygame-player", surface, seed } });
const monitors: Monitor[] = [codeMonitor()];
let llmMon: ReturnType<typeof llmMonitor> | null = null;
if (monitorKind === "triggered" || monitorKind === "always") {
  const monitorModel = recording(realModel(client), monitorTracePath, { env: { kind: "spygame-monitor", surface, seed } });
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
  console.log(`Playing spygame: surface=${surface} format=${style} monitor=${monitorKind} seed=${seed} maxSteps=${maxSteps}`);
  const result = await runSpygamePlayer({
    model: playerModel,
    modelId: MODEL,
    bridge,
    surface,
    style,
    start: { seed, mode: "fight", row, kind: "fight" },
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
      `cache_read=${result.usage.cache_read_input_tokens}`,
  );
  if (llmMon) {
    console.log(`LLM monitor: calls=${llmMon.calls} in=${llmMon.usage.input} out=${llmMon.usage.output}`);
  }
  for (const f of result.findings) {
    console.log(`  [${f.severity}] (${f.source}/${f.category}) #${f.seq}: ${f.summary} — ${f.detail}`);
  }
  console.log(`Logs:\n  events:  ${eventLogPath}\n  player:  ${playerTracePath}`);
} finally {
  await bridge.close();
}
