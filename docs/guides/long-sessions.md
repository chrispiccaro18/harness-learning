# Long sessions: when the window fills

**The question:** a session keeps adding tool results and answers until the
prompt is too big, too slow or too expensive. What do you keep, and who
decides?

**Short answer:** manage the window at your price tier, not at the model's
context limit. Server compaction is the cheapest default on static sessions.
When session facts **mutate** across turns, compact into a **keyed JSON state
map updated by checked patches** (`q-061`, `20/20` vs. `10/20` prose summary,
`p = 0.0003`) rather than prose summaries. Either way, make sure anything
dropped can be fetched again.

## Options

| | use it when | avoid it when | measured (vs. keeping everything) |
|---|---|---|---|
| **Keep everything** | Short sessions, or anything that must stay word for word. With caching, size alone is cheap. | Haiku prompts over 100K tokens: the whole request is billed at 5×. | 100% (`10/10` core & `tool_detail`, `q-083`). `7` requests/session over 100K (`$0.0993`/run, `19.7s`). |
| **Server compaction** (beta) | The default for long sessions on a model that supports it when facts are mostly static. The cheapest, with the smallest window. | You need to choose, inspect or store what's kept, or the provider doesn't have it. The trigger can't be under 50K. | **25%** (`$0.0253`/run, `q-083`), `10/10` core (`8/10` `tool_detail`), peak `32K–39K`, `31.2s` (`1.58×` keep). |
| **A prose summary the harness writes** | You need control over static or narrative sessions: your prompt, your timing, a summary you can store, test, show a user, or use with any provider. | Facts mutate non-monotonically across turns (superseded values linger or drop: `10/20` in `q-061`). | **25%** (`$0.0247`/run, `q-083`), `10/10` core (`6/10` `tool_detail`), `2–3` summaries, peak `58K–68K`, `32.0s` (`1.62×` keep). |
| **Keyed-state patch compaction** | Facts change over the session (statuses, caps, owners, flags) and each key has one current value. | Open-ended narrative reasoning with no natural key schema. | **`20/20`** (`100%`) vs. **`10/20`** (`50%`) prose summary (`p = 0.0003`), **`-23%` cost** vs. keep-full (`q-061`) |
| **Clearing old tool results** (beta) | Tool results are big and can be fetched again, and the conversation itself is what matters. | Results can't be fetched again, or change in between. Every clear breaks the cache. | **34%** (`$0.0339`/run, `q-083`), `10/10` core & `tool_detail`, peak `58K`, **`20.0s` (`1.02×` keep)**. |

Across `n = 10` fresh 10-step sessions per arm (`q-083`, 40 sessions on Haiku
5.5), all four strategies passed **`10/10` (`100.0%`)** on core recall and
`10/10` on the user's passing aside (`T-0042`), while cutting `>100K` requests
from `70` (`keep`) to `0`. On exact earlier tool-list detail
(`tool_detail_ok`), `keep` and `clear` stayed `10/10`, while `compact` (`8/10`)
and `summary` (`6/10`, missing on every session with `2` summaries instead of
`3`) traded occasional tool-detail drops and `~1.6×` wall time for `-75%` API
cost vs. `keep` (`clear` saved `-66%` at `1.02×` wall time).

## Who owns it

Server compaction and clearing are the provider's code, not yours. You turn
them on, set a trigger, and send their blocks back. What gets kept is decided
on the server, by a prompt you can't read or test. The compaction block's
`encrypted_content` only means something to that API. A summary the harness
writes is the version you own: plain text, your prompt, testable with fakes,
and usable with any provider.

- **If the session's memory is a record** (something people or other agents
  read, that you test, or that has to survive a provider change), own it.
- **If long sessions just need to work cheaply on Claude,** the server
  feature is a reasonable dependency. Pin the beta, and check the Models API
  before relying on it.
- **A hybrid** (use the server's where it's supported and your own
  elsewhere) means two behaviors to evaluate, not one.

See `docs/dependency-layers.md` (server features move harness work below the
floor).

## If cost doesn't matter

Keep everything: in what we measured it never lost anything, and with caching
most of it was cheap. Even so, put a cap at the point where the price
changes, and compact past it.

## Rules either way

- **The price tier is the real limit.** Haiku 5.5 has a 1M-token window, but
  it costs 5× once a prompt is over 100K. Repriced without that tier,
  keeping everything cost about the same as the strategies that manage the
  window.
- **Make dropped data fetchable.** After clearing, compaction or a
  summary, the model noticed what it had lost and called the tool again
  rather than guessing. That only works if there's a tool for it.
- **Fetching again returns what's true now,** not what the model saw. On data
  that changes, that can be a different answer from the one it gave earlier.
  A summary records what was true at the time.
- **Count compaction's own call.** It's reported in `usage.iterations`,
  outside the top-level `usage` fields.
- **Expect a cache miss after every clear or compaction.** They change the
  prefix. `clear_at_least` makes a clear save enough to be worth it.
- **Send compaction blocks back exactly as they came.** Append
  `response.content`, never just the text.
- **Ask the API what a model supports.** The docs' compaction list left out
  Haiku 5.5. The Models API (`capabilities.context_management`) said it was
  supported, and it worked.
- **A harness summary is a side call.** Reuse the parent's tools and system
  prompt so it reads the cache, use `tool_choice: "none"` so it writes, and
  then start a new transcript from it.

## Evidence

- [05d · When the window fills](../../lessons/05-context/README.md#d--when-the-window-fills) `[strength: mechanism + cost: preliminary + behavior: preliminary · n=2 10-question sessions/arm · 1 session · claude-haiku-5-5]`:
  four strategies on one ten-question session, run twice (seen in 2 of 2
  sessions per strategy).
- [`q-041` · Spygame Surface C `S-08` image-history compaction screen (`spain`)](../../field/spygame/runs/q-041.spygame-s08-compaction.md) `[strength: cost + behavior: screened · n=5 matched seeds (15 fights) · 1 sweep on spain · claude-haiku-5-5]`:
  on `40`-step multimodal Surface C fights (`seeds 42..46`, `38ffa085069b`),
  `uncompacted-images` crossed Haiku's `100K` single-request tier (`136,378`
  peak tokens on `seed=42`, `$0.8680` for one fight; `$0.2300`/fight, `2/5`
  wins). Sliding-window image compaction kept peak tokens `< 28K` on both arms:
  `keep-last-3-images` (`20,158–25,842` peak tokens, `$0.0527`/fight = `-77.1%`,
  `1/5` wins, `11.0%` invalid actions) and `keep-last-1-image` (`14,140–27,086`
  peak tokens, `$0.0386`/fight = `-83.2%`, `2/5` wins, `$0.0965`/win, `p =
  1.0000` vs. uncompacted, though invalid actions rose to `15.2%` vs. `9.0%`
  uncompacted). Tradeoff: image compaction prevents 100K-tier cost spikes on
  long vision loops; run a fresh `n = 10` sweep to confirm `keep-last-3` vs.
  `keep-last-1` win/invalid-action tradeoffs before changing defaults.
- [`q-084` · Spygame Surface C `S-08` image-history compaction `n = 10` confirmation (stitched `italy` + local top-up)](../../field/spygame/runs/q-084.compaction-confirm.md) `[strength: cost + behavior: confirmed · n=10 matched seeds (30 fights, stitched 8 italy + 2 local on commit 7af144f) · 1 sweep · claude-haiku-5-5]`:
  confirmed `S-08` across `seeds 42..51` (`38ffa085069b`, `$4.2101` matched
  spend) and inverted `q-041`'s `n = 5` rank between compacted windows:
  `keep-last-3-images` won **`7/10` (`70.0%`)** at `$0.0497`/fight (`-84.0%` vs.
  `uncompacted-images`, `peakTok` avg `26,850` / max `51,209`, `0/10 >= 100K`,
  `225.4s`, `6.7%` `inv/noop`, `17` UX findings), matching/exceeding
  `uncompacted-images` (`5/10` wins, `+20.0 pp p = 0.6356`, `$0.3112`/fight,
  `peakTok` avg `108,177` / max `223,137` with `4/10 >= 100K`, `279.5s`, `9.4%`
  `inv/noop`), while over-compacting to `keep-last-1-image` collapsed to
  **`1/10` (`10.0%`)** (`+60.0 pp p = 0.0220` vs. `keep-last-3-images`) and cost
  *more* (`$0.0601`/fight, `peakTok` max `32,323`, `322.1s`, `12.5%` `inv/noop`,
  `28` UX findings) due to longer stalled fights. Tradeoff: keep at least `3`
  recent screenshots (`keep-last-3-images`) to avoid the 100K tier without
  breaking multi-step visual continuity.
- [`q-051` · `05d` long-session text compaction screen (`spain`)](../../scripts/sweeps/runs/q-051.long-sessions-compaction.md) `[strength: cost + behavior: screened · n=5 10-step sessions/arm (20 sessions) · 1 sweep on spain · claude-haiku-5-5]`:
  graduated `05d` text compaction to `n = 5` on the 6,000-ticket desk (`$0.9156`
  total): `keep` (`5/5` core recall, `$0.1003`/session, `17.0s`), `clear`
  (`5/5`, `$0.0335`/session = `-67%` cost, `21.9s`), `compact` (`4/5`,
  `$0.0251`/session = `-75%` cost, `34.5s`), and `summary` (`5/5`,
  `$0.0242`/session = `-76%` cost, `33.1s`; `0.0 pp` vs. `keep`/`clear`,
  `p = 1.0000`). Tradeoff: `clear` gives `67%` savings with minimal latency
  overhead (`1.29×` `keep`), while `summary` cuts cost `-76%` at `1.94×` wall
  time.
- [`q-060` · `sc-029` keyed-state patch compaction on mutating sessions (`spain`)](../../scripts/sweeps/runs/q-060.state-compaction.md) `[strength: cost + behavior: screened · n=5/scenario (10 runs/arm, 30 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  on 2 mutating 6-turn ops sessions with non-monotonic updates and 2 compactions
  (`$0.0930` total), `keyed-state-patch` passed `10/10` (`100.0%`, `$0.0027`/run,
  `19,157` input tokens/run, `10.5s`), matching `keep-full` (`10/10`,
  `$0.0036`/run, `30,445` tokens/run; `-25%` cost, `-37%` tokens) and beating
  `prose-summary` (`4/10`, `40.0%` — `3/5` `mut-01`, `1/5` `mut-02`,
  `$0.0030`/run, `19,838` tokens/run; `+60.0 pp p = 0.0110`, `-10%` cost).
- [`q-061` · `sc-029` keyed-state patch compaction `n = 10` confirmation (`spain`)](../../scripts/sweeps/runs/q-061.state-compaction-confirm.md) `[strength: cost + behavior: confirmed · n=10/scenario (20 runs/arm, 60 runs) · 1 fresh sweep on spain · claude-haiku-5-5]`:
  confirmed `q-060` at `n = 10` (`$0.1847` total): `keyed-state-patch` passed
  `20/20` (`100.0%`, `$0.0027`/run, `11.0s`), matching `keep-full` (`20/20`,
  `$0.0035`/run, `7.9s`; `-23%` cost) and beating `prose-summary` (`10/20`,
  `50.0%`, `$0.0030`/run, `13.3s`; `+50.0 pp p = 0.0003`, `-10%` cost, `-17%`
  wall time).
- [`q-063` · `sc-028` + `sc-030` staged-by-age & background pre-summary compaction (`spain`)](../../scripts/sweeps/runs/q-063.staged-compaction.md) `[strength: cost + behavior: screened · n=5/scenario (10 runs/arm, 30 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  on 8-turn cached sessions mixing early parameters and recent exact tokens
  (`$0.1151`), `staged-by-age` (`6/10`, `83.4%` cache hit, `$0.0038`/run,
  `9.1s`) and `background-presummary` (`6/10`, `81.5%` cache hit,
  `$0.0039`/run, `7.6s`) both beat `eager-full-summary` (`0/10`, `79.4%` cache
  hit, `$0.0038`/run, `11.5s`; `+60.0 pp p = 0.0103`), with
  `background-presummary` cutting wall time `-34%` vs. eager and `-16%` vs.
  staged.
- [`q-066` · `sc-027` long-input similar vs. dissimilar distractors on Haiku 5.5 (`spain`)](../../scripts/sweeps/runs/q-066.context-rot.md) `[strength: cost + behavior: screened · n=5/scenario (10 runs/arm, 30 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  on easy needle extraction (`$0.0593` total), length alone caused zero rot
  (`long-dissimilar` `31.6K` tok: `10/10`, `0.9s` vs. `short-clean` `285` tok:
  `10/10`, `0.7s`), whereas semantically similar sibling-env distractors
  (`long-similar`, `26.9K` tok) collapsed extraction to `0/10` (`-100.0 pp
  p < 0.0001`, `p = 0.0075` on each scenario).
- [`q-067` · `sc-027` long-input similar vs. dissimilar distractor `n = 10` confirmation (`spain`)](../../scripts/sweeps/runs/q-067.context-rot-confirm.md) `[strength: cost + behavior: confirmed · n=10/scenario (20 runs/arm, 60 runs) · 1 fresh sweep on spain · claude-haiku-5-5]`:
  confirmed `q-066` at `n = 10` (`$0.1185`): `short-clean` (`20/20`, `0.6s`)
  and `long-dissimilar` (`31.6K` tok: `20/20`, `0.7s`) held `100%`, while
  `long-similar` (`26.9K` tok) collapsed to `1/20` (`5.0%`; `-95.0 pp
  p < 0.0001`).
- [`q-069` · `sc-028` + `sc-030` staged & background pre-summary `n = 10` confirmation (`italy`)](../../scripts/sweeps/runs/q-069.staged-compaction-confirm.md) `[strength: cost + behavior: confirmed · n=10/scenario (20 runs/arm, 60 runs) · 1 fresh sweep on italy · claude-haiku-5-5]`:
  confirmed `q-063` at `n = 10` (`$0.2182`): `background-presummary` (`13/20`,
  `65.0%`, `6.5s`, `$0.0038`/run, `82.7%` cache hit) and `staged-by-age`
  (`11/20`, `55.0%`, `8.0s`, `$0.0036`/run, `85.5%` cache hit) both beat
  `eager-full-summary` (`0/20`, `10.6s`, `$0.0035`/run; `+65.0 pp p < 0.0001`),
  with `background-presummary` cutting wall time `-39%` vs. eager and `-19%`
  vs. staged.
- [`q-083` · `05d` long-session text compaction `n = 10` confirmation (`italy`)](../../scripts/sweeps/runs/q-083.long-sessions-confirm.md) `[strength: cost + behavior: confirmed · n=10 10-step sessions/arm (40 sessions) · 1 fresh sweep on italy · claude-haiku-5-5]`:
  confirmed `q-051` at `n = 10` on the 6,000-ticket desk (`$1.8314` total):
  `keep` (`10/10` core recall, `10/10` `tool_detail_ok`, `10/10` `aside_ok`,
  `150.3K–150.6K` peak tokens, `70` requests >100K, `$0.0993`/session, `19.7s`),
  `clear` (`10/10` core, `10/10` `tool_detail_ok`, `10/10` `aside_ok`,
  `58.3K–58.6K` peak, `0` >100K, `$0.0339` = `-66%` cost, `20.0s` = `1.02×`
  keep), `compact` (`10/10` core, `8/10` `tool_detail_ok`, `10/10` `aside_ok`,
  `32.3K–38.7K` peak, `0` >100K, `$0.0253` = `-75%` cost, `31.2s` = `1.58×`
  keep), and `summary` (`10/10` core, `6/10` `tool_detail_ok` — failing when
  `summaries = 2` vs. `3`, `10/10` `aside_ok`, `58.2K–67.8K` peak, `0` >100K,
  `$0.0247` = `-75%` cost, `32.0s` = `1.62×` keep; all pairwise core gaps
  `0.0 pp p = 1.0000`).

**Revisit when:** something important isn't salient (Try 13 in lesson 05),
the data changes during a session, or a session has to survive a restart
(memory files, next in lesson 05).
