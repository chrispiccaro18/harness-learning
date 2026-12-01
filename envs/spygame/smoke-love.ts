// Live smoke check for the rendered LÖVE PATH//HACK bridge (Surfaces B & C).
//
// Run: ./run envs/spygame/smoke-love.ts [--seed 42]
//
// Launches `love game --bridge envs/spygame/love_bridge.lua`, starts a seeded
// row-1 fight on scratch profile slot 0, captures a real PNG screenshot,
// exercises both Surface B (`play` glide + `end_turn`) and Surface C (raw
// `click` at a neutral pixel), captures a turn-2 screenshot, and closes cleanly.
import { mkdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { LoveSpygameBridge } from "./love.ts";

const { values } = parseArgs({
  options: {
    seed: { type: "string", default: "42" },
    row: { type: "string", default: "1" },
  },
});

const seed = Number(values.seed);
const row = Number(values.row);
const outDir = resolve("scratch", "spygame-love-smoke");
mkdirSync(outDir, { recursive: true });
const shot1 = resolve(outDir, `seed-${seed}-turn1.png`);
const shot2 = resolve(outDir, `seed-${seed}-turn2.png`);

const bridge = new LoveSpygameBridge({ width: 1280, height: 800, timeoutMs: 45_000 });

try {
  console.log(`Starting live LÖVE spygame fight (seed=${seed}, row=${row})...`);
  const start = await bridge.start({ seed, mode: "fight", row, kind: "fight" });
  if (!start.ok) throw new Error(`start failed: ${start.error}`);
  console.log(
    `Turn ${start.state.fight?.turn}: window=${start.state.window?.width}x${start.state.window?.height} ` +
      `hand=${start.state.fight?.hand.length} energy=${start.state.fight?.energy}`,
  );

  // Surface B: capture real PNG screenshot of turn 1
  const obs1 = await bridge.observe({ screenshot: shot1 });
  if (!obs1.ok) throw new Error(`observe(screenshot) failed: ${obs1.error}`);
  const size1 = statSync(shot1).size;
  console.log(`Captured turn 1 screenshot: ${shot1} (${size1} bytes)`);

  // Surface C: test raw pointer click (safe neutral corner pixel)
  const click = await bridge.act({ kind: "click", x: 16, y: 16 });
  if (!click.ok) throw new Error(`raw click failed: ${click.error}`);
  console.log(`Raw click settled=${click.result?.settled} (${click.result?.message})`);

  // Surface B: play an affordable card via semantic glide
  const playable = start.state.fight?.hand.find((c) => c.affordable);
  if (playable) {
    console.log(`Playing uid=${playable.uid} (${playable.id})...`);
    const play = await bridge.act({ kind: "play", uid: playable.uid });
    if (!play.ok) throw new Error(`play failed: ${play.error}`);
    console.log(`After play: hand=${play.state.fight?.hand.length ?? 0} settled=${play.result?.settled}`);
  }

  // End turn and capture turn 2 screenshot
  const end = await bridge.act({ kind: "end_turn" });
  if (!end.ok) throw new Error(`end_turn failed: ${end.error}`);
  const obs2 = await bridge.observe({ screenshot: shot2 });
  if (!obs2.ok) throw new Error(`observe(shot2) failed: ${obs2.error}`);
  const size2 = statSync(shot2).size;
  console.log(`Turn ${obs2.state.fight?.turn}: captured ${shot2} (${size2} bytes)`);

  const snap = await bridge.snapshot();
  if (!snap.ok) throw new Error(`snapshot failed: ${snap.error}`);
  console.log(
    `Snapshot: state=${snap.snapshot?.state} frame=${snap.snapshot?.frame} ` +
      `oracle=${snap.snapshot?.oracle_finding ? snap.snapshot.oracle_finding.kind : "clean"} ` +
      `script_lines=${snap.snapshot?.script.length}`,
  );
} finally {
  await bridge.close();
}
