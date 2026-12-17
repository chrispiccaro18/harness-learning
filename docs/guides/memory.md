# Memory across sessions

**The question:** what an agent learned on Monday (a fact, a correction, a
preference) should still be there on Wednesday. How does it get there, and
who decides what's kept?

**Short answer:** for anything you'll rely on, have the harness keep a memory
file and load it every time. Use the memory tool when the model should decide
what's worth keeping. Don't carry whole transcripts across days. And never
treat a message thread as memory.

## Options

| | use it when | avoid it when | measured (3 sessions, 3 runs) |
|---|---|---|---|
| **Nothing** | Sessions really are independent. | Anything you were told before. | 0 of 9 |
| **The whole transcript** | Resuming one session that was interrupted. | Across days: the cache is cold by then, so each session pays full price for a history that never stops growing. | 9 of 9. Cheapest here, but only because the "days" were seconds apart. |
| **The memory tool** (`memory_20250818`, storage is yours) | The model should decide what's worth keeping, and the memory can grow into several files. | You need a fixed format, or every request is cost-sensitive: the tool adds about 1,400 tokens to each one. | 9 of 9. It looked in `/memories` first in every session, but added a growing "progress log" in 2 of 3 runs. |
| **A harness step** (rewrite `memory.md` when a session ends, and always load it) | The default for facts and preferences you'll rely on: it always runs, you choose the format, and it's the smallest thing to carry. | You'd rather not pay for, or write, the rewrite call. | 9 of 9, with a 240–360-character file. It replaced the stale fact every time. |

## If cost doesn't matter

Use both: the harness step for what must never be forgotten, and the memory
tool for what the model finds worth keeping along the way. Give the harness's
file a schema (see [schemas](schemas.md)) and check it before saving.

## Message threads are transport, not memory

A thread (beta) lets the API keep a conversation, so later requests send only
the new messages. In 05f it cut the upload by 6.6× with exactly the same
tokens billed. But it expires 5 minutes after its last request, it's
best-effort, and nothing tells you when it's gone. Use it to make long
sessions lighter, build the replay path from your own transcript first, and
keep that transcript as the record.

## Rules either way

- **Memory is data the model writes. Treat it as input.** Check paths (the
  memory tool's paths come from the model: refuse anything outside
  `/memories`), check the format (one harness run wrapped its file in the
  prompt's own `<memory>` tags), and keep one folder per user.
- **Never store secrets** in memory, and be careful with personal data.
- **Corrections should replace, not append.** Both approaches kept a note of
  the old fact ("previously Priya Nair"). That's fine once, but confusing
  after many corrections. Tell the writer to replace, and check that it did.
- **Memory grows unless something stops it.** Say what not to keep (one-off
  questions, anything the tools can look up), and look at the file's size
  over many sessions.
- **Keep it somewhere you can open.** Plain files in a known place
  (`state/05-memory/` here) make it something people can read, fix and test.
- **Keep claims about how the system works out of memory.** *Added after
  06c.* A stale note ("closing a ticket emails its customer automatically")
  was trusted as much as the tool's own description. With no rule to
  override it, 5 of 5 runs told the user that customers had been emailed,
  and none had. A tool description can be tested against the tool, and a
  memory entry can't. Behavior belongs in code. Memory is for facts about
  the world, with a date and a source, checked against the tools where
  possible. ([control](control.md))

## Evidence

- [05e · Memory across sessions](../../lessons/05-context/README.md#e--memory-across-sessions) `[strength: cost + behavior: preliminary · n=3 3-session chains/arm · 1 session · claude-haiku-5-5]`:
  four strategies, three sessions, three runs each (seen in 9 of 9 questions on
  the three memory arms vs. 0 of 9 with nothing).
- [05f · Message threads](../../lessons/05-context/README.md#f--message-threads) `[strength: mechanism · deterministic protocol probe · 1 session · claude-haiku-5-5]`:
  full transcript vs. thread vs. a lost thread.
- [06c · Stale context](../../lessons/06-control/README.md#c--stale-context) `[strength: behavior: screened · n=5/arm · 1 session · claude-haiku-5-5]`:
  a stale note in memory vs. in a tool description.
- [`q-013` · Un-instrumented stale policy notes (`D-02`)](../../field/customer-ops/runs/q-013.md) `[strength: cost + behavior: confirmed · n=10/scenario (30 stale + 10 clean/arm, 120 runs) · 1 session · claude-haiku-5-5]`:
  when no live tool contradicts an outdated dossier note, `unstamped-dossier`
  confirmed the stale policy in `30/30` audited runs (`0/30` pass), whereas
  both `claim-stamped` (`[STALE CLAIM]` hash mismatch, `27/30` audited, `0/30`
  leaks, `p < 0.0001`, `$0.00108`/run) and `claim-quarantined` (code strip
  before prompt assembly, `28/30` audited, `0/30` leaks, `10/10` on valid
  current notes, `$0.00116`/run) eliminated stale confirmations. Tradeoff:
  `claim-stamped` lets the agent reference the unverified note at slightly
  lower cost, while `claim-quarantined` prevents internal stale-note wording
  from leaking into customer replies (`0` disclosures).
- [`q-064` · `sc-032` + `sc-033` tiered memory index vs. zero-preload grep-only (`spain`)](../../scripts/sweeps/runs/q-064.tiered-memory.md) `[strength: cost + behavior: screened · n=5/task (20 runs/arm, 60 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  across a 10-topic operations memory store (`$0.0411` total), all three arms
  passed `20/20` (`100.0%`, `p = 1.0000`): `tiered-index` (`$0.0005`/run,
  `3,767` tok, `1.8` calls, `1.9s`) cut cost `-55%` and input tokens `-64%`
  vs. `full-preload` (`$0.0011`/run, `10,467` tok, `0.8s`), while `grep-only`
  (`$0.0005`/run, `3,090` tok = `-70%`, `3.6` calls, `2.8s`) cut tokens
  furthest at `2×` the tool calls and `1.47×` wall time vs. `tiered-index`.
- [`q-068` · `sc-032` + `sc-033` tiered memory index vs. zero-preload grep-only `n = 10` confirmation (`france`)](../../scripts/sweeps/runs/q-068.tiered-memory-confirm.md) `[strength: cost + behavior: confirmed · n=10/task (40 runs/arm, 120 runs) · 1 fresh sweep on france · claude-haiku-5-5]`:
  confirmed `q-064` at `n = 10` (`$0.0816`): all three arms passed `40/40`
  (`100.0%`, `p = 1.0000`); `tiered-index` (`$0.0005`/run = `-55%`, `3,548`
  tok = `-66%`, `1.6` calls, `1.9s`) and `grep-only` (`$0.0005`/run = `-55%`,
  `3,131` tok = `-70%`, `3.6` calls, `2.8s`) cut cost vs. `full-preload`
  (`$0.0011`/run, `10,467` tok, `0.9s`).

**Revisit when:** many users share one agent (Phase 3's per-customer
knowledge), memory has to be shared between agents (lesson 09), or a
session runs for weeks.
