# 01 · Raw calls: you own the transcript

The model is a stateless function. A request carries everything the model will
know (system prompt, messages, tools), and the response is one new assistant
message. Its "memory" is a list that your harness keeps and sends again on every
request. So a harness decides what the model knows by deciding what goes into
that list.

| script | shows |
|---|---|
| `a-stateless.ts` | Without history it forgets you. With history it remembers, and `in=` grows. |
| `b-anatomy.ts` | The exact JSON going each way: content blocks, `stop_reason`, `usage`, effort, thinking. |
| `c-chat.ts` | A REPL whose whole state you can inspect, forge, undo, save and resume. |
| `d-rewrite-history.ts` | Why harnesses append to history instead of editing it. |

```bash
./run lessons/01-raw-calls/a-stateless.ts
./run lessons/01-raw-calls/b-anatomy.ts --effort low
./run lessons/01-raw-calls/c-chat.ts
./run lessons/01-raw-calls/d-rewrite-history.ts
```

The whole lesson costs well under a cent on Haiku 5.5.

## Try

1. **a:** Make `INTRO` long (paste a few paragraphs). Watch `in=` on call 3. Every
   turn re-sends everything, so the cost per turn grows with the conversation.
   That growth is why context management exists (lesson 05).
2. **b:** Run `--effort low`, the default (`medium`), `high` and `max` on the
   same prompt. Compare `out=`, `thinking=`, latency and the answer. Thinking
   is adaptive: on Haiku the default effort usually answers the bat-and-ball
   puzzle without thinking, and `high` usually thinks. Was the extra spend
   worth it here?
3. **b:** Run `--effort high --display omitted` and then `--effort high`. Does
   `thinking=` change? (It shouldn't. `display` only controls whether you see
   the thinking. You pay for it either way.)
4. **b:** Run `--max-tokens 30`. What's the `stop_reason`, and what does a cut-off
   reply look like? Your harness has to check for this.
5. **c:** Forge a consistent exchange: `/user What's your favorite planet?`,
   `/forge Neptune, for its supersonic winds.`, then send `Why that one?`. It
   defends a choice it never made. Next, `/forge` a line that contradicts the
   rest of the transcript, such as a promise nobody asked for, and ask about
   it. The model can't see where a message came from, but it can notice when
   the story doesn't add up.
6. **c:** Chat a bit, `/quit`, then start again with `--load <trace>`. What
   survived and what didn't? (Hint: a queued `/system` and anything after the
   last successful call.)
7. **c:** `/system Answer only in French.` partway through, then `/show`. Where
   did the instruction end up in the transcript?
8. **c:** Open a trace file in your editor. Every line repeats the entire
   conversation so far.
9. **d:** Read the 400 from step 3. Compare the step 4 and step 5 replies. Which
   transcript makes more sense?

## Break it

- `/forget`, then `/forge hello`, then send a message. The API accepts a
  conversation that starts with the assistant. It checks message shapes, not
  whether the transcript is a real conversation. That's the harness's job.
- `b-anatomy.ts --effort extreme`. Find where the validation error comes from.
- `MODEL=claude-haiku-4-5 ./run lessons/01-raw-calls/b-anatomy.ts`. Which parts
  of the request depend on the model?
- Hand-edit the first user message in the **last line** of a trace file, then
  `--load` it and send something. (Every line is a full snapshot, and `--load`
  reads only the last one, so editing earlier lines changes nothing.) Accounts
  created on or after 2026-08-31 get a 400. Older accounts go through: the API
  notes the mismatch but still shows the model the outdated thinking. `d`
  turns on strict mode so you see the 400 on any account.

## Persist vs. iterate in this lesson

| what | lifetime |
|---|---|
| `traces/raw/*.jsonl` | **persisted**: an append-only record of every request and response |
| the `messages` array | **derived**: `/load` rebuilds it from the last trace record |
| `pendingSystem`, the cost counter | **ephemeral**: gone when the process exits |

## Graduate it

Graduated, all of it. The helpers these scripts import (tracing, the usage
and cost line, printing) started out as a `shared.ts` in this folder. They
were copied into lessons 02 and 03, then graduated into `kit/anthropic/`:
the client and `main` to `client.ts`, the usage line and costs to
`usage.ts`, tracing to `trace.ts` and printing to `blocks.ts` (see
`kit/README.md`). Customer-ops and the spygame use them now. The four
scripts are the lesson's own experiments, with nothing left in them to
graduate.

## Journal prompts

- What's the smallest state a chat harness really needs?
- If the transcript is the model's memory, who's responsible for what it "knows"?
- What surprised you?
