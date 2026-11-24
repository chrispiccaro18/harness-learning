# 01-resume

Forked from lesson 02. The lesson's README is still in `lessons/02-agent-loop/`.

**Question:** How does a harness stop partway through and pick up exactly where
it left off, when some of its state lives outside the transcript?

**Guess:** Keep the environment's state separate from the transcript and link
the two with a session ID. On resume, load the transcript, use the ID to find
the environment, and continue.

**Result:** That works, with one refinement. Don't store the environment's
changing state at all. Store its config, which never changes, and rebuild the
rest by replaying the transcript's tool calls.

```bash
./run experiments/01-resume/b-loop.ts --seed 7 --max-turns 3   # new game, stops early
./run experiments/01-resume/b-loop.ts --list                   # sessions and their status
./run experiments/01-resume/b-loop.ts --resume last            # or --resume <session_id>
```

Pressing Ctrl+C partway through simulates a crash. `--list` then shows the
session as `interrupted`, and `--resume last` picks it up.

## The design

| piece | where | lifetime |
|---|---|---|
| transcript | `traces/raw/<stamp>-resume.jsonl` | append-only; each record carries `env.session_id` |
| session log | `state/games/<session_id>.jsonl` | append-only events: `started` (config) → `resumed`* → `stopped` |
| game state (guesses, solved) | memory only | **derived**: rebuilt by replay |

- **Entry points build a session, and the loop only moves it forward.**
  `start()` and `resume()` in `session.ts` each return a session. `runAgent()`
  decides what to do next purely from how the transcript ends. If it ends with
  unanswered calls, it answers them; if it ends with a user message, it calls
  the model. The loop can't tell whether a game is new or resumed.
- **The exit point writes the status.** `finish()` appends `stopped` with a
  reason. A crash can't write anything, so "no `stopped` after the last
  `started`/`resumed`" is how a crash gets detected. Possible statuses:
  `paused` (turn limit, resumable), `interrupted` (resumable), and `finished`
  (refused).
- **Replay checks itself.** `resume()` reruns every answered `guess` through
  the harness's own `execute()` and compares each result with the transcript.
  The session also records a hash of `game.ts`, which triggers a warning when
  the environment's code has changed.
- **Resuming is explicit.** The default is always a new game, and resuming is
  `--resume`, the same way Claude Code uses `--continue` and `--resume`.

## Tested

- Pause and resume: `--seed 7 --max-turns 3`, then `--resume last`. Guess
  numbering carried on from #3, and it was solved in 10 guesses, the same as
  an uninterrupted run.
- Crash: SIGINT in the middle of turn 5. The session was listed as
  `interrupted`. On resume it replayed 3 guesses, reran the pending `guess(312)`
  as #4, and was solved in 8.
- Resuming a finished session was refused.
- Changing `game.ts` under a paused session was caught on the first replayed
  guess: `the transcript says "lower (guess #1)", the game now says "go lower (guess #1)"`.

## Open questions and known gaps

- **Tool results are recorded late.** They only reach the trace inside the
  next request. A crash after a tool runs but before that request means the
  effect happened and nothing recorded it, so resume runs the tool again. Here
  that's harmless, because the game's state died with the process. For a tool
  with real side effects (sending an email, a move in spygame), you'd write
  results down as soon as they exist, and make tools safe to run twice.
  That's lesson 06.
- **`end_turn` without solving counts as finished.** To resume it you'd have
  to send a new user message ("keep going"). The API won't let the transcript
  end on an assistant message (no prefill). That could be a `--say` flag.
- **Context running out is a different problem.** The process is still
  alive, so no resume is needed. The fix is compaction, or a new transcript
  built from the environment's state. That's lesson 05.
- Old files in `state/` from the first draft (`state/*.jsonl`) are ignored
  now. Delete them whenever you like.
