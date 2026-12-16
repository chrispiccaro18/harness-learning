# Long sessions: when the window fills

**The question:** a session keeps adding tool results and answers until the
prompt is too big, too slow or too expensive. What do you keep, and who
decides?

**Short answer:** manage the window at your price tier, not at the model's
context limit. Server compaction is the cheapest default. Write your own
summary when you need to control or keep it. Either way, make sure anything
dropped can be fetched again.

## Options

| | use it when | avoid it when | measured (vs. keeping everything) |
|---|---|---|---|
| **Keep everything** | Short sessions, or anything that must stay word for word. With caching, size alone is cheap. | Haiku prompts over 100K tokens: the whole request is billed at 5×. | 100%. Right every time, but 7 of 15 requests were over 100K. |
| **Server compaction** (beta) | The default for long sessions on a model that supports it. The cheapest, with the smallest window. | You need to choose, inspect or store what's kept, or the provider doesn't have it. The trigger can't be under 50K. | **25%**, with a peak of 38K tokens |
| **A summary the harness writes** | You need control: your prompt, your timing, a summary you can store, test, show a user, or use with any provider. | You'd rather not pay for, or maintain, the extra calls. | 27%, with 3 extra requests |
| **Clearing old tool results** (beta) | Tool results are big and can be fetched again, and the conversation itself is what matters. | Results can't be fetched again, or change in between. Every clear breaks the cache. | 34% |

All four got 9 of 9 questions right in both sessions measured (seen in 2 of 2
sessions per strategy), including a fact that was only in an old tool result and
an aside the user made in passing.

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

**Revisit when:** something important isn't salient (Try 13 in lesson 05),
the data changes during a session, or a session has to survive a restart
(memory files, next in lesson 05).
