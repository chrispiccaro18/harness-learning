# PATH//HACK (`envs/spygame/`)

Phase 2 verification environment driving `~/projects/love/spygame` across three surfaces behind one JSONL `SpygameBridge` protocol (`protocol.ts`), with a single-writer Player (`player.ts`) and read-only real-time Monitors (`events.ts`, `monitor.ts`).

## Surfaces

- **Surface A (`headless`)**: `HeadlessSpygameBridge` + `bridge.lua` — player-visible structured state + semantic actions (`play_card`, `discard_card`, `end_turn`, `pick_node`, `pick_option`).
- **Surface B (`vision-semantic`)**: `LoveSpygameBridge` + `love_bridge.lua` — rendered `1280×800` PNGs + semantic actions.
- **Surface C (`vision-raw`)**: `LoveSpygameBridge` + `love_bridge.lua` — rendered `1280×800` PNGs + raw human-like inputs (`click`, `drag`, `press_key`, `wait_frames`).

`mode: "fresh"` resets scratch profile slot 0, in-memory `G.PROGRESS` / `G.TIPS` (`Coach.blank()`), and `intro_stage`, boots into `cold_open`, and runs through all 3 tutorial fights and the opening campaign-map coach prompt (`map_intro`). Reaching `screen === "map"` while `intro_stage !== "done"` (e.g. via Menu → New Run) records `tutorial_abandoned` rather than spoofing `tutorial_complete`.

## Animation-Visibility Arms (Surface C, `mode: "fresh"`)

Static post-settle screenshots hide transient animations (card snap-backs, token flights, EYE countermeasures, queue pops). `play.ts` compares four arms (`--visibility`), defaulting to `keyframes` on `vision-raw` and `baseline` elsewhere:

- **`baseline`**: single settled `1280×800` PNG per action.
- **`keyframes`**: pre-release `hover` + geometric settle samples (`6, 18, 42, 90, 160` frames), deduplicated and stitched into a compact `~1280×270` 3-panel strip (`keyframes.ts`) above the full-resolution settled PNG (omitted when an action has no visible motion).
- **`what-happened`**: settled PNG by default, plus an on-demand `what_happened({ reason })` tool returning the preceding action's keyframe strip (or `--what-happened-mode visual-narration`). Calls also log UX legibility telemetry in `codeMonitor`.
- **`motion-cue`**: settled PNG plus a factual 1-line motion summary (`--cue-source visual` for a strictly pixel-based LLM observer, or `--cue-source diff` for deterministic `$0` state/timeline diffs).

### Measured Tradeoffs (`seed=42`, Haiku 5.5, `--monitor triggered`)

| Arm | Verdict | Steps / Events | No-op drags | Cache read | Cost (+ distill) | Key tradeoff |
|---|---|---|---|---|---|---|
| `baseline` | `tutorial_complete` *(pre-coach fix)* | 61 / 120 | 4 / 30 | 96.7% | \$0.3097 (+\$0.0148) | Lowest image tokens per turn; missed card-cost rule and drop-zone feedback |
| `keyframes` (v1) | `tutorial_complete` *(pre-coach fix)* | 62 / 125 | 5 / 31 | 96.8% | \$0.3950 (+\$0.0176) | +27.5% cost; caught card-cost rule + `y ≈ 510` queue snap-back zone (`#76`), F3 in 4T |
| `keyframes` (v2, + `map_intro`) | `tutorial_complete` | 69 / 139 | 8 / 35 | 97.1% | \$0.4973 (+\$0.0177) | Read & dismissed `map_intro` (`#137 → #139`); distilled fixture in [mental-model-haiku-keyframes-s42.md](fixtures/mental-model-haiku-keyframes-s42.md) |
| `what-happened` | `tutorial_complete` *(now `tutorial_abandoned`)* | 39 / 77 | 9 / 16 | 95.0% | \$0.0840 (+\$0.0115) | Called `what_happened` **0** times despite 3 `report_surprise` calls; escaped via Menu → New Run |
| `motion-cue` (`visual`) | `tutorial_complete` *(pre-coach fix)* | 73 / 146 | 15 / 40 | 97.3% | \$0.5017 (+\$0.0166) | Visual Haiku cue hallucinated success on snap-backs (`#73`, `#75`), tripling no-op drags |
| `motion-cue` (`diff`, \$0) | `halted` (F2 T3) | 42 / 84 | 7 / 21 | 95.3% | \$0.1176 (+\$0.0111) | No hallucination, but text-only snap-back note couldn't reveal the upper `QUEUE >>` drop highlight (`y = 580..610` retries) |

**When each option can still fit:**
- **`keyframes`**: best default on Surface C when spatial drop targets and transient motion matter; pure visual with zero narration bias.
- **`baseline`**: still useful on very long sessions where image tokens push toward Haiku's 100K long-prompt pricing tier and spatial targeting is already solved.
- **`what-happened`**: *revisit when* testing stronger models (Sonnet/Opus) or auto-prompting after a no-op drag — Haiku forgot to call it even when explicitly confused.
- **`motion-cue` (`diff`)**: *revisit when* running tight-context local models (Ollama `/v1/messages` 4,096 `num_ctx`) on Surface B where semantic actions don't need pixel drop-zone highlights.

Across all Haiku arms, `drawPileClicks = 0`: none organically discovered the viewable, ordered draw pile or queue.

### Model Comparison: Haiku 5.5 vs. Opus 5.5 (`seed=42`, Haiku `triggered` Monitor)

| Model + Arm | Verdict | Steps / Events | No-op drags | `surprises` / `what_happened` | Cache write / read % | Cost (+ distill) |
|---|---|---|---|---|---|---|
| Haiku 5.5 · `keyframes` (v2) | `tutorial_complete` | 69 / 139 | 8 / 35 | 2 / 0 | 245K / 97.1% | \$0.4973 (+\$0.0177) |
| Opus 5.5 · `keyframes` | `tutorial_complete` | 79 / 85 | 2 / 28 | 5 / 0 | 149K / 97.5% | \$2.1279 (+\$0.0707) |
| Haiku 5.5 · `what-happened` | `tutorial_complete` *(now `tutorial_abandoned`)* | 39 / 77 | 9 / 16 | 3 / 0 | 116K / 95.0% | \$0.0840 (+\$0.0115) |
| Opus 5.5 · `what-happened` | `halted` on F3 untouched win *(pre-`FightExit` oracle fix)* | 55 / 87 | 3 / 30 | 4 / 0 | 130K / 96.5% | \$1.5729 (+\$0.0687) |

- **On-demand `what_happened` failed on Opus too (`0` calls)**: even Opus 5.5 forgot to invoke `what_happened` across 4 `report_surprise` moments, confirming that always-on `keyframes` outperforms an optional inspection tool across model tiers.
- **`keyframes` prevented a false rule on Opus**: with the `hover` frame on its first drag (`#7`), Opus diagnosed the hidden upper-left `<< PLAY` drop zone immediately; without it on `what-happened` (`#9`), Opus wrongly concluded no drop zone existed until later turns.
- **Play efficiency & UX signal (~4.3× cost)**: Opus cut total events by 39% (`85` vs. `139`), cut no-op drags 4× (`2/28` vs. `8/35`), avoided Haiku's false softlocks, and spotted a real card-art vs. tutorial-tip contradiction (`push_4` shows 1 empty top slot while costing 2 dark pips). Draw pile inspection stayed `0` on Opus as well. Distilled Opus fixture saved in [mental-model-opus-keyframes-s42.md](fixtures/mental-model-opus-keyframes-s42.md).
- **Simulation oracle fix**: winning Fight 3 before Security Response ticks up triggers PATH//HACK's `// [ SIMULATION ]` debrief while `G.STATE == "fight"` and `FightExit.is_latched()` is true (`fight_exit` sweeps board zones offstage before `on_resolved`). `love_bridge.lua` now skips `SaveFight.pack()` and `build_fight_view()` once `FightExit.is_latched()` is set.

## Running

```bash
# Default Surface C fresh tutorial (uses keyframes visibility + Haiku 5.5)
./run envs/spygame/play.ts --surface vision-raw --mode fresh --monitor triggered --seed 42 --max-steps 85 --distill scratch/mental-model.md

# Compare a stronger player model while keeping the monitor on Haiku
./run envs/spygame/play.ts --model claude-opus-5-5 --surface vision-raw --visibility keyframes --mode fresh --monitor triggered --seed 42 --max-steps 85 --distill scratch/mental-model-opus.md

# Offline unit + scripted-model tests (no API or LÖVE process)
node --experimental-strip-types --test envs/spygame/spygame.test.ts kit/kit.test.ts
```
