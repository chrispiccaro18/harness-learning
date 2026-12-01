// Live smoke check for the headless PATH//HACK bridge (Surface A).
//
// Run: ./run envs/spygame/smoke.ts [--seed 42]
//
// Starts a seeded row-1 fight via `bridge.lua`, observes turn 1, plays (or
// discards) one card, ends the turn, observes turn 2, prints a snapshot, and
// shuts down cleanly.
import { parseArgs } from "node:util";
import { HeadlessSpygameBridge } from "./headless.ts";

const { values } = parseArgs({
  options: {
    seed: { type: "string", default: "42" },
    row: { type: "string", default: "1" },
  },
});

const seed = Number(values.seed);
const row = Number(values.row);

const bridge = new HeadlessSpygameBridge({ timeoutMs: 30_000 });

try {
  console.log(`Starting headless spygame fight (seed=${seed}, row=${row})...`);
  const start = await bridge.start({ seed, mode: "fight", row, kind: "fight" });
  if (!start.ok) throw new Error(`start failed: ${start.error}`);

  const f1 = start.state.fight;
  if (!f1) throw new Error(`Expected fight state, got screen=${start.state.screen}`);
  console.log(
    `Turn ${f1.turn}: energy=${f1.energy} hand=${f1.hand.length} ` +
      `progress=${f1.progress_pool?.count}/${f1.progress_pool?.max} ` +
      `threat=${f1.threat_pool?.count}/${f1.threat_pool?.max} ` +
      `hack=${f1.hack?.count}/${f1.hack?.max} sr=${f1.security?.count}/${f1.security?.max}`,
  );
  for (const c of f1.hand) {
    const playStr = c.play.map((t) => `${t.type}:${t.value}`).join(",");
    const queueStr = c.queue.map((t) => `${t.type}:${t.value}`).join(",");
    console.log(
      `  uid=${c.uid} id=${c.id} cost=${c.top_energy} affordable=${c.affordable} play=[${playStr}] queue=[${queueStr}]`,
    );
  }

  const playable = f1.hand.find((c) => c.affordable);
  if (playable) {
    console.log(`Playing uid=${playable.uid} (${playable.id})...`);
    const act = await bridge.act({ kind: "play", uid: playable.uid });
    if (!act.ok) throw new Error(`play failed: ${act.error}`);
    console.log(
      `After play: screen=${act.state.screen} energy=${act.state.fight?.energy ?? "n/a"} ` +
        `hand=${act.state.fight?.hand.length ?? 0} settled=${act.result?.settled}`,
    );
  }

  const obs = await bridge.observe();
  if (obs.ok && obs.state.screen === "fight") {
    console.log("Ending turn...");
    const end = await bridge.act({ kind: "end_turn" });
    if (!end.ok) throw new Error(`end_turn failed: ${end.error}`);
    console.log(
      `After end_turn: screen=${end.state.screen} turn=${end.state.fight?.turn ?? "n/a"} ` +
        `energy=${end.state.fight?.energy ?? "n/a"} hand=${end.state.fight?.hand.length ?? 0}`,
    );
  }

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
