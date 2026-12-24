# Prompt caching

**The question:** the same large prompt goes out on every request (a system
prompt, a glossary, tool definitions). How do you pay for it once, and what
breaks that without telling you?

**Short answer:** put one cache marker at the end of the part that's shared
(usually the system prompt), keep everything that changes per request at
the end of the prompt, and test that the prefix never changes.

## Options

| | use it when | avoid it when | measured (vs. no caching) |
|---|---|---|---|
| **A marker on the system prompt** | The default: a prefix of 512+ tokens shared by requests less than 5 minutes apart, whether they're one conversation or many. | The prefix changes per request, or is under 512 tokens (no error, it just never caches). | **29%**. Written once, read on every later request. |
| **Automatic caching only** (top-level `cache_control`) | One long conversation, like an agent loop, where the transcript is the big part. | Many short conversations sharing a system prompt. The marker lands on the question, so each new question writes the whole prompt again. | 69% |
| **Both** | Long agent loops that share a big system prompt: the system marker gives every conversation a read point, and automatic caching covers the growing transcript. | Never worse in what we measured, but no better in 2-turn conversations. | 29% |
| **No caching** | The prompt differs from the first token every time, or requests are more than 5 minutes apart (unless you use the 1-hour TTL). | Anything with a big shared prefix. | 100% |

## If cost doesn't matter

Cache anyway: it's also faster, and it's what makes a big glossary in the
prompt practical ([vocabulary](vocabulary.md)). Use both markers, and the
1-hour TTL if traffic has gaps.

## Rules either way

- **Order the prompt by how often things change.** Tools, then system, then
  messages, and the stable parts first. A time, a request ID or a user name
  in the system prompt invalidates everything after it. If the model needs
  the time, send it at the end (a `role: "system"` message after the
  question).
- **Serialize deterministically.** The tools come first, so their order
  decides everything. Sort them, and never build them from something whose
  order varies.
- **A broken cache costs more than no cache.** A timestamp at the top cost
  123% of uncached: every request paid the 1.25× write price and none read.
  Nothing errored, and every answer was right.
- **A partial hit rate is a symptom too.** A tool order with four
  possibilities hit 6 of 10 times. That's easier to miss than zero.
- **Test the prefix, don't hope.** A fake-model test that the tools and
  system are byte-identical on every request, and that the history only
  grows, catches both invalidators for free (`lessons/05-context/context.test.ts`).
- **When reads drop, diff consecutive requests** in render order (tools,
  system, messages). The first difference is the invalidator.
- **Across multiple specialist roles, `tools` splits a shared `system` cache
  (`q-002`, `q-005`).** Because the cache prefix starts at `tools` before
  `system`, giving three specialist roles three different `tools` lists wrote a
  shared 19.8k-token `system` glossary to cache three times (`56,785` cold
  `cacheWrite` tokens in `q-005`). Giving all roles one union `tools` list and
  enforcing role subsets in a `before` hook cut cold `cacheWrite` `2.86×`
  (`19,869` tokens, `-26.9%` cold Batch 1 spend, `0/260` out-of-role calls, and
  `-7.1%` over 10 batches), while adding `~1,045` extra schema/scope tokens per
  turn (`+4.5%` on warm 3-turn runs, crossing over around `~65–75` warm runs per
  5-minute TTL). Moving the large glossary behind on-demand retrieval
  (`fts5-claims`) beat both (`-21.3%` vs. per-role, `-15.3%` vs. shared-tools).
- **Read the usage fields.** Total prompt = `input_tokens` +
  `cache_creation_input_tokens` + `cache_read_input_tokens`. `input_tokens`
  alone is only the uncached part.

## Evidence

- [05b · Caching](../../lessons/05-context/README.md#b--caching) `[strength: mechanism + cost · 6 variants × 5 questions · 1 session · claude-haiku-5-5]`:
  six variants on an 11k-token prefix, five questions each, with per-request
  detail.
- [08a · Mid-conversation `role: "system"`](../../lessons/08-providers/README.md#mid-conversation-role-system-485-token-primed-prefix) `[strength: mechanism · deterministic renderer probe · 1 session · gemma4:e2b, qwen3:4b]`:
  Ollama KV-cache retention in place vs. rewritten as `role: "user"`.
- [09c · Is a fork free?](../../lessons/09-composition/README.md#c--is-a-fork-free-n--1-batch-of-3-parallel-workers) `[strength: mechanism + cost: preliminary · n=1 batch of 3 parallel workers · 1 session · claude-haiku-5-5]`:
  cached-prefix forks vs. fresh subagents (96.8% cache reads, output-token share
  of the bill).
- [`q-005` · Shared `tools` prefix across specialist roles](../../field/customer-ops/runs/q-005.md) `[strength: mechanism + cost + behavior: confirmed · n=10/scenario (60/arm, 180 runs) · 1 session · claude-haiku-5-5]`:
  `per-role-tools` (`60/60`, `$0.1181`) vs. `shared-tools-gated` (`59/60`,
  `$0.1097`, `-26.9%` cold, `+4.5%` warm non-retry, `0/260` out-of-role calls)
  vs. `fts5-claims` (`60/60`, `$0.0930`) on a 346-term glossary.
- [`q-026` · Spygame Surface C `auto-triggered-keyframes` cache & image-token cost](../../field/spygame/runs/q-026.md) `[strength: cost + behavior: screened · n=5 matched seeds (15 fights) · 1 session · claude-haiku-5-5]`:
  conditionally attaching keyframe strips held `91.2%` cache read rate (matching
  `always-keyframes` and `baseline-settled`) and cut strip image tokens
  `-87.2%` (`1,032` vs. `8,052`/fight), while showing that settled frames
  (`1,366` tokens/step) and Haiku's 100K long-context tier (`seed=46`,
  `74` actions, `$0.0646` alone) dominate total multimodal fight spend.
- [`q-040` · Spygame Surface C `auto-triggered-keyframes` `n = 10` image-token & cost confirmation (`spain`)](../../field/spygame/runs/q-040.spygame-s02-keyframes.md) `[strength: cost + behavior: confirmed · n=10 matched seeds (30 fights) · 1 sweep on spain · claude-haiku-5-5]`:
  across `seeds 42..51` (`38ffa085069b`), `auto-triggered-keyframes` cut strip
  image tokens `-91.1%` (`8,652` across `20` strips vs. `97,641` across `199`
  strips on `always-keyframes`), cut total image tokens `-23.3%` (`518,170` vs.
  `675,459`), lowered mean cost/fight `-42%` (`$0.0181` vs. `$0.0311`), and cut
  cost/win `-78.2%` (`$0.0226` vs. `$0.1037`, `8/10` vs. `3/10` wins;
  `baseline-settled` `$0.0200`/fight, `$0.1997`/win, `1/10`).
- [`q-041` · Spygame Surface C `S-08` image-history compaction screen (`spain`)](../../field/spygame/runs/q-041.spygame-s08-compaction.md) `[strength: cost + behavior: screened · n=5 matched seeds (15 fights) · 1 sweep on spain · claude-haiku-5-5]`:
  replacing older screenshots with compact placeholders kept peak single-request
  tokens far below Haiku's `100K` tier (`20,158–25,842` on
  `keep-last-3-images` and `14,140–27,086` on `keep-last-1-image` vs. up to
  `136,378` on `uncompacted-images`, where `seed=42` alone cost `$0.8680`),
  cutting mean cost/fight `-77.1%` (`$0.0527` vs. `$0.2300`) for
  `keep-last-3-images` and `-83.2%` (`$0.0386`) for `keep-last-1-image`.
- [`q-084` · Spygame Surface C `S-08` image-history compaction `n = 10` confirmation (stitched `italy` + local top-up)](../../field/spygame/runs/q-084.compaction-confirm.md) `[strength: cost + behavior: confirmed · n=10 matched seeds (30 fights, stitched 8 italy + 2 local on commit 7af144f) · 1 sweep · claude-haiku-5-5]`:
  across `seeds 42..51` (`38ffa085069b`), `uncompacted-images` crossed Haiku's
  `100K` tier in `4/10` fights (`peakTok` avg `108,177` / max `223,137`,
  `$0.3112`/fight, `5/10` wins), whereas `keep-last-3-images` held `0/10 >= 100K`
  (`peakTok` avg `26,850` / max `51,209`) and cut API spend **`-84.0%`**
  (`$0.0497`/fight, `7/10` wins, `225.4s`). Over-compacting to `keep-last-1-image`
  also stayed below `100K` (`peakTok` max `32,323`) but collapsed to `1/10`
  (`+60.0 pp p = 0.0220` vs. `keep-last-3-images`) and cost *more* (`$0.0601`/fight,
  `322.1s`) from stalled fights.
- [`q-063` · `sc-028` + `sc-030` staged & background pre-summary compaction (`spain`)](../../scripts/sweeps/runs/q-063.staged-compaction.md) `[strength: cost + behavior: screened · n=5/scenario (10 runs/arm, 30 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  holding a background pre-summary until compaction is due (`background-presummary`:
  `6/10`, `81.5%` cache hit, `$0.0039`/run, `7.6s`) and staged-by-age compaction
  (`staged-by-age`: `6/10`, `83.4%` cache hit, `$0.0038`/run, `9.1s`) both beat
  `eager-full-summary` (`0/10`, `79.4%` cache hit, `$0.0038`/run, `11.5s`;
  `+60.0 pp p = 0.0103`), with `background-presummary` cutting wall time `-34%`
  vs. eager and `-16%` vs. staged by computing the summary off the critical path.
- [`q-069` · `sc-028` + `sc-030` staged & background pre-summary `n = 10` confirmation (`italy`)](../../scripts/sweeps/runs/q-069.staged-compaction-confirm.md) `[strength: cost + behavior: confirmed · n=10/scenario (20 runs/arm, 60 runs) · 1 fresh sweep on italy · claude-haiku-5-5]`:
  confirmed `q-063` at `n = 10` (`$0.2182`): `background-presummary` (`13/20`,
  `82.7%` cache hit, `6.5s`) and `staged-by-age` (`11/20`, `85.5%` cache hit,
  `8.0s`) beat `eager-full-summary` (`0/20`, `83.5%` cache hit, `10.6s`;
  `+65.0 pp p < 0.0001`), with `background-presummary` cutting wall time `-39%`
  vs. eager and `-19%` vs. staged.
- [`q-083` · `05d` long-session text compaction & 100K-tier avoidance `n = 10` confirmation (`italy`)](../../scripts/sweeps/runs/q-083.long-sessions-confirm.md) `[strength: cost + behavior: confirmed · n=10 10-step sessions/arm (40 sessions) · 1 fresh sweep on italy · claude-haiku-5-5]`:
  across 40 sessions on the 6,000-ticket desk (`$1.8314`), `keep` crossed
  Haiku's `100K` tier `7` requests/session (`70` total, `150.3K–150.6K` peak,
  `$0.0993`/session, `19.7s`), whereas `clear` (`58.3K–58.6K` peak, `$0.0339` =
  `-66%`, `20.0s`), `compact` (`32.3K–38.7K` peak, `$0.0253` = `-75%`, `31.2s`),
  and `summary` (`58.2K–67.8K` peak, `$0.0247` = `-75%`, `32.0s`) kept
  `>100K` requests at `0` while matching `keep`'s `10/10` core recall
  (`0.0 pp p = 1.0000`).
- [`q-092` · `sc-031` gated cache-warming screen (`spain`)](../../scripts/sweeps/runs/q-092.cache-warming.md) `[strength: cost + behavior: screened · n=5/scenario (15 runs/arm, 60 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  across 3 multi-turn SRE scenarios with a `>5.5k`-token runbook and 1-slot
  request gate (`$0.3728` total), all 4 arms tied at `15/15` (`100.0%`, `0.0 pp
  p = 1.0000`). `gated-warming` (skipping pings while `inFlightRequests > 0`
  and stopping after any ping with `cache_creation > cache_read`, firing
  `10/10` early stops across `cw-02` prefix drift and `cw-03` mid-idle eviction)
  cost `$0.0054`/run (`5.7s` wall / `4.74s` foreground, `$0.001095` ping USD,
  `0ms` slot wait), cutting API spend `-26%` vs. `no-stop-warming` (`$0.0073`/run,
  `6.7s`, `$0.003516` ping USD) and `-32%` vs. `blind-ping` (`$0.0079`/run,
  `7.7s` wall / `5.80s` foreground, `1.33` in-flight pings, `891ms` avg slot
  wait). Tradeoff: `no-warming` stayed cheapest (`$0.0042`/run, `4.9s` wall)
  because runs finished inside `<10s` (well under Anthropic's 5-minute TTL) and
  `cw-03` simulated eviction via `epoch += 1` without real TTL expiry.
- [`q-093` · `sc-031` gated cache-warming `n = 10` confirmation (`spain`)](../../scripts/sweeps/runs/q-093.cache-warming-confirm.md) `[strength: cost + behavior: confirmed · n=10/scenario (30 runs/arm, 120 runs) · 1 fresh sweep on spain · claude-haiku-5-5]`:
  confirmed `q-092`'s guard-rail savings at `n = 10` (`$0.7399` total) while
  keeping the 4-way `30/30` (`100.0%`, `0.0 pp p = 1.0000`) accuracy ceiling on
  `<10s` cloud runs: `gated-warming` (`$0.0052`/run, `5.6s` wall / `4.70s`
  foreground, `1.67` pings/run, `0` in-flight pings, `0ms` slot wait,
  `$0.001095` ping USD, `20/20` early stops across `cw-02` & `cw-03`) cut API
  spend `-28%` vs. `no-stop-warming` (`$0.0073`/run, `6.5s`, `3.33` pings,
  `$0.003517` ping USD) and `-34%` vs. `blind-ping` (`$0.0079`/run, `7.4s` wall /
  `5.54s` foreground, `4.67` pings, `1.33` in-flight pings, `735.6ms` avg 1-slot
  wait, `$0.004127` ping USD). Because `q-093` ran the unmodified `<10s` script,
  `no-warming` remained cheapest (`$0.0042`/run, `4.8s` wall, `0` pings) and
  positive payback under actual `>5m` TTL expiry or single-slot local Ollama
  remains open.

**Revisit when:** conversations get long (lesson 05's window-filling script),
cache-warming is tested across real `>5m` TTL expiry or on a single-slot local
Ollama server (`08a`) where warming can pay back ping spend (`q-092`, `q-093`),
or a second cloud provider with different caching semantics enters the picture.

*Updated after 08:* local models through Ollama (`/v1/messages`) ignore
`cache_control` markers and prefix-cache KV state automatically, reporting
`cache_read_input_tokens` ([08a](../../lessons/08-providers/README.md#mid-conversation-role-system-485-token-primed-prefix)).
Because of that, the "send mid-conversation `role: "system"` at the end" rule
above is **renderer-dependent** on Ollama: on `qwen3:4b`, sending a
mid-conversation `role: "system"` in-place caused the renderer to hoist it to
the top of the prompt, blowing away the KV cache (`cache_read` fell from
449/486 to 13/482 tokens). Rewriting it as `role: "user"` (`as-user`) kept
92% cached, while `gemma4:e2b` kept 92% cached in place (`448/489`). See
[providers](providers.md).

*Updated after 09:* cached-prefix subagent forks are discounted, not free
([09c](../../lessons/09-composition/README.md#c--is-a-fork-free-n--1-batch-of-3-parallel-workers)).
Even with 96.8% cache reads (`16,664/17,216` input tokens across 3 parallel
forks), fork-only cost was `$0.00085` (79% of 3 fresh subagents at `$0.00107`)
because cached reads still bill at 0.1× and output tokens are never cached
(1,248 output tokens accounted for 74% of the unrounded fork bill). See
[composition](composition.md).
