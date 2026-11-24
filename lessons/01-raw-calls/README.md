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
2. **b:** Run `--effort low` and then `--effort max` on the same prompt. Compare
   `out=`, latency and the answer. Was the extra spend worth it here?
3. **b:** Run `--display omitted` and then `summarized`. Does `out=` change? (It
   shouldn't. `display` only controls whether you see the thinking. You pay for
   it either way.)
4. **b:** Run `--max-tokens 30`. What's the `stop_reason`, and what does a cut-off
   reply look like? Your harness has to check for this.
5. **c:** Tell it a fact. `/forge` a reply where it agreed to something absurd,
   then ask about it. The model can't tell history you saved from history you
   made up.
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

- `/forget`, then `/forge hello`, then send a message. What does the API say about
  who has to speak first?
- `b-anatomy.ts --effort extreme`. Find where the validation error comes from.
- `MODEL=claude-haiku-4-5 ./run lessons/01-raw-calls/b-anatomy.ts`. Which parts
  of the request depend on the model?
- Hand-edit an early user message in a trace file, then `--load` it and send
  something. Depending on how old your account is you'll get a 400 or nothing
  at all. `d` shows why.

## Persist vs. iterate in this lesson

| what | lifetime |
|---|---|
| `traces/raw/*.jsonl` | **persisted**: an append-only record of every request and response |
| the `messages` array | **derived**: `/load` rebuilds it from the last trace record |
| `pendingSystem`, the cost counter, `shared.ts` | **ephemeral**: gone when the process exits |

Candidates for `kit/`: writing traces and the usage/cost line. Leave them here
for now. They graduate when you catch yourself writing them a second time.

## Journal prompts

- What's the smallest state a chat harness really needs?
- If the transcript is the model's memory, who's responsible for what it "knows"?
- What surprised you?
