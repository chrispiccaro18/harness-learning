# 03 · Fake models: test the harness without paying for the model

To a harness, a model is just a function: request in, message out. If the
harness takes that function as a parameter instead of calling
`client.messages.create` directly, you can hand it something else:

| model | what it is | tests | costs |
|---|---|---|---|
| `realModel(client)` | the API | the model's behavior | money and seconds; different every run |
| `scripted(steps)` | replies you write | harness logic, including rare cases you can't trigger on demand | nothing |
| `replay(trace)` | a real run's recorded replies | regressions: "does the harness still send exactly what it sent?" | nothing |
| a fake `fetch` (d) | recorded HTTP responses | the same, plus the SDK and its tool runner | nothing |

`kit/anthropic/loop.ts` is lesson 02's loop with one change: the model is a
parameter. It was written here as `loop.ts`, and graduated into the kit when
lesson 04 needed it. The fakes are in `kit/anthropic/fakes.ts`.

| file | shows |
|---|---|
| `game.ts` | The environment: a number-guessing game that knows nothing about LLMs. |
| `guess.ts` | The harness's side of the game: the `guess` tool the model sees, and `executeGuess`, which passes a call to the game. |
| `a-scripted.test.ts` | Nine loop behaviors pinned down by tests that each take about a millisecond. |
| `b-record-replay.ts` | Record one real run, then replay it with no API calls, or watch replay catch a harness change. |
| `c-golden.test.ts` | A committed real run (`traces/golden/guess-seed7.jsonl`) used as a regression test. |
| `d-fake-fetch.ts` | Fake at the HTTP layer, so the SDK's tool runner runs for real and only the network is fake. |

```bash
npm test                                                                # a + c: no API key needed
./run lessons/03-fake-model/b-record-replay.ts --record --seed 7        # about $0.001
./run lessons/03-fake-model/b-record-replay.ts --replay traces/golden/guess-seed7.jsonl
./run lessons/03-fake-model/b-record-replay.ts --replay traces/golden/guess-seed7.jsonl --tweak
./run lessons/03-fake-model/d-fake-fetch.ts --record --seed 7           # about $0.001
./run lessons/03-fake-model/d-fake-fetch.ts --replay <http trace> --no-thread
```

## What a trace needs in order to reproduce a run

Lesson 02 asked this. The answer: **the environment's config**. Every record
`b` writes carries `env: { kind, seed, max }`. Everything else is already in
the recorded requests: the prompt, the tools, the model ID, and every result
the game gave back.

That's a choice between two designs. Your `01-resume` stored a *pointer* (a
session ID) and kept the config in its own file. Here the config is
*embedded* in the trace.

| | embedded (03) | pointer (01-resume) |
|---|---|---|
| one file reproduces the run | yes | needs the state store too |
| several runs share one environment | no | yes, which is the Phase 3 customer |

## What we found

- **Replay is fast.** Recording seed 7 took 11.4s and $0.00113. Replaying
  the same 11 turns took 1ms and cost nothing.
- **Replay catches harness changes exactly.** `--tweak` changes one word of
  the tool description, and replay stops on the very first call:
  ```
  replay diverged on call #1 at request.tools[0].description
    recorded: "Guess the secret number. ..."
    now:      "Try the secret number. ..."
  ```
  Changing `"higher"` to `"go higher"` in `game.ts` fails the golden test on
  call #8 at `request.messages[14].content[0].content`, the first "higher"
  result in that run.
- **The HTTP layer shows what the runner really sends.** With its default
  thread, request #1 is `thread: {type: "create"}` with the full prompt and
  tools. Every request after that sends *one* message (the new tool result),
  no `tools`, and `thread: {type: "continue", previous_message_id}`. The whole
  game sent 3.5KB, against 31.6KB for the same game re-sending everything.
  Replaying with `--no-thread` fails on exchange #1 at `body.thread`. The same
  thing would happen if an SDK upgrade changed the runner's defaults.

## What fakes can't test

A replay locks in the model's replies. Once the harness sends something
different, the recorded reply no longer answers it, so replay can show you
*that* you changed behavior, and *where*, but not how the model would react to
the change. Only a real model can tell you that, and since it's
nondeterministic, you need many runs to tell. That's lesson 07.

Rule of thumb:
- scripted fakes for edge cases
- replay for "did I change anything?"
- real runs for "is it any good?"

## Where you fake decides which layers you test

Faking the `Model` function (a–c) tests only your harness. Faking `fetch` (d)
tests your harness, the SDK and its helpers. The lower you fake, the more of
the stack really runs. See `docs/dependency-layers.md`.

## Try

1. Run `npm test`. Then break the loop on purpose and see which tests fail:
   - In `kit/anthropic/loop.ts`, answer only the first tool call:
     `.filter(isToolUse).slice(0, 1)`.
   - Run tools even when `stop_reason` is `max_tokens`.
   - Rethrow tool errors instead of catching them.
2. **a:** Write a test for a case nobody has covered yet. For example, the
   model replies with text *and* a tool call in the same message. Or the
   "binary searcher" lies about a result. What should the loop do?
3. **b:** Record a run without `--seed`, then replay it twice. Every replay of
   one recording is identical, which a real model run never is (lesson 02's
   62-versus-63 split).
4. **b:** Record with `MODEL=claude-sonnet-5-5`, then replay with no `MODEL`
   set. The replay uses the recorded model ID, because it's part of the
   request.
5. **d:** Compare `--record` with and without `--no-thread`. Count the
   messages per request in each trace.

## Break it

- Delete the `env` field from a trace file and replay it.
- Pass `system: "Be concise."` to `runAgent` in `c-golden.test.ts` and
  `a-scripted.test.ts`, then run `npm test`.
  The scripted tests still pass. The golden test fails. Why the difference?
- Change the golden test's `guesses` assertion to 9. That's a test checking
  something replay already guarantees. What *is* worth asserting in a golden
  test?

## Persist vs. iterate in this lesson

- **Persisted:** `traces/golden/guess-seed7.jsonl` is a fixture: a fact about
  how the harness behaved, committed on purpose. The tests are durable too.
- **Iterated:** the harness code. Change it as freely as you like, as long as
  `npm test` stays green, or you decide on purpose to re-record the golden
  trace.
- **Never automatic:** updating a golden file. A failing golden test means
  "behavior changed". Only you can say whether that was the point.

## Graduate it

Done. The lesson's `shared.ts` (third copy) and `models.ts` graduated into
`kit/`:
- the fakes are `kit/anthropic/fakes.ts`
- `firstDifference` is `kit/diff.ts`, since it's provider-neutral

The loop shape is on its third build too (02b, 02d, 03), now with tests.
Lesson 04 was its fourth use, so it graduated into `kit/anthropic/loop.ts`.
That's why `templates/CANDIDATES.md` says the tool loop meets the bar for a
template.

## Journal prompts

- What could a fake model of spygame's environment, or of the player, let you
  test without playing a real game?
- Which of your harness's behaviors would you most hate to break silently?
  Is there a test for it yet?
- What surprised you?
