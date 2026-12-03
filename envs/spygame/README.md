# PATH//HACK (`envs/spygame/`)

The domain for the spygame field harness: `~/projects/love/spygame` driven across three surfaces behind one JSONL `SpygameBridge` protocol (`protocol.ts`), the tools onto it (`tools.ts`) and the session that runs them (`session.ts`), the event stream and deterministic `codeMonitor` (`events.ts`), and an offline fake bridge (`fake.ts`). The harness that plays it, the Player and the LLM Monitor, is in [`field/spygame/`](../../field/spygame/README.md), along with what its runs found.

## Surfaces

- **Surface A (`headless`)**: `HeadlessSpygameBridge` + `bridge.lua` — player-visible structured state + semantic actions (`play_card`, `discard_card`, `end_turn`, `pick_node`, `pick_option`).
- **Surface B (`vision-semantic`)**: `LoveSpygameBridge` + `love_bridge.lua` — rendered `1280×800` PNGs + semantic actions.
- **Surface C (`vision-raw`)**: `LoveSpygameBridge` + `love_bridge.lua` — rendered `1280×800` PNGs + raw human-like inputs (`click`, `drag`, `press_key`, `wait_frames`).

`mode: "fresh"` resets scratch profile slot 0, in-memory `G.PROGRESS` / `G.TIPS` (`Coach.blank()`), and `intro_stage`, boots into `cold_open`, and runs through all 3 tutorial fights and the opening campaign-map coach prompt (`map_intro`). Reaching `screen === "map"` while `intro_stage !== "done"` (e.g. via Menu → New Run) records `tutorial_abandoned` rather than spoofing `tutorial_complete`.

## Animation-visibility arms

`session.ts` implements four arms for Surface C (`baseline`, `keyframes`, `what-happened`, `motion-cue`), and `keyframes.ts` builds the keyframe strips. What each arm did in the Player's runs is in [`field/spygame/README.md`](../../field/spygame/README.md).

## Bridge fixes

- **Simulation oracle fix**: winning Fight 3 before Security Response ticks up triggers PATH//HACK's `// [ SIMULATION ]` debrief while `G.STATE == "fight"` and `FightExit.is_latched()` is true (`fight_exit` sweeps board zones offstage before `on_resolved`). `love_bridge.lua` now skips `SaveFight.pack()` and `build_fight_view()` once `FightExit.is_latched()` is set.

## Running

```bash
# Live smoke checks for each bridge
./run envs/spygame/smoke.ts --seed 42
./run envs/spygame/smoke-love.ts --seed 42

# Offline tests (no API or LÖVE process)
node --test envs/spygame/spygame.test.ts
```
