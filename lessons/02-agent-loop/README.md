# 02 · The agent loop

An agent is a loop. You call the model, and if it asked for tools, you run
them, append the results and call it again. You stop when it stops asking.
The model never executes anything. It returns a `tool_use` block saying what it
wants run, and your harness decides whether, how and when to run it.

`runAgent` in `b-loop.ts` is the entire mechanism, in about 40 lines.

| script | shows |
|---|---|
| `a-one-round-trip.ts` | One tool call by hand, with every JSON object printed: `tool_use` out, `tool_result` back. |
| `b-loop.ts` | The hand-written loop, playing a number-guessing game (`game.ts`) until it wins. |
| `c-parallel-and-errors.ts` | Several calls in one turn, run concurrently, and one of them failing. |
| `d-tool-runner.ts` | The same game as `b`, with the SDK's tool runner writing the loop for you. |

```bash
./run lessons/02-agent-loop/a-one-round-trip.ts
./run lessons/02-agent-loop/b-loop.ts --seed 7
./run lessons/02-agent-loop/c-parallel-and-errors.ts
./run lessons/02-agent-loop/d-tool-runner.ts --seed 7
```

All four together cost well under a cent on Haiku 5.5.

## The mechanics

- **A tool** is a `name`, a `description` and a JSON Schema `input_schema`.
  The description is a prompt: say *when* to call the tool, not just what it
  does. `strict: true` makes the API guarantee the input matches the schema.
- **Tools cost tokens on every request.** `a`'s first request is about 480
  input tokens for a one-sentence question. The tool definitions, plus the
  instructions for using them, are part of the prompt.
- **The model asks.** The response has one or more `tool_use` blocks (each
  with an `id`) and `stop_reason: "tool_use"`.
- **You answer.** Every `tool_use` needs a `tool_result` with the matching
  `tool_use_id`, and all of them go in one user message. Leave one out, or
  get an id wrong, and the next request is a 400.
- **Failures are results.** Set `is_error: true` and say what went wrong. The
  model reads it and adapts. A tool that throws out of your loop kills the
  whole run.
- **`stop_reason` tells you why the loop ended.**
  - `tool_use`: keep going
  - `end_turn`: the model is done
  - `max_tokens`: cut off, possibly halfway through a tool call
  - `refusal`: the model declined
  - The turn limit is your own fifth reason, and the only one the model
    doesn't choose.

## Try

1. **b:** Run `--seed 7` twice. Same game, same guesses? Then run without a
   seed a few times.
2. **b:** `--max 1000000`. Binary search needs about 20 guesses, and the
   default `--max-turns` is 20. Predict what happens, run it, then raise
   `--max-turns`.
3. **b:** `--max-turns 3`. The transcript now ends with a `tool_use` nobody
   answered. To resume this run, what would you have to send first?
4. **b:** Look at `input tokens per turn`. Add them up. Each turn re-sends
   everything, so the total grows much faster than the turn count.
5. **c:** Compare the default with `--sequential`. Watch the timing line on the
   turn with four reads.
6. **c:** `--crash-on-error`. One locked file ends the whole run. Compare that
   with the default, where the model tells you it couldn't read the budget.
7. **d:** Run it on the same seed as `b`. Count the lines of harness code in
   each. What does `b` show you that `d` doesn't?
8. **game.ts:** Change the environment. Make `guess` answer "warmer" or
   "colder" instead of higher or lower, or have it lie 10% of the time. How
   does the model cope? Designing what an agent can see and do is most of what
   Phase 2 (spygame) is about.

## Break it

- **a:** Send a plain text message instead of the `tool_result`. Then send a
  result with a made-up `tool_use_id`. Read both 400s. They name the exact
  message and block.
- **a:** Leave `tools` off the second request. It works: the API only needs
  `tools` for calls the model might make next. Changing `tools`
  mid-conversation is still a history edit, though (lesson 01d).
- **c:** Make `readFile` throw for every file. Does the model retry, give up,
  or make something up?
- **b:** Make `description` vague ("A tool."), or delete it. Does the model
  still use the tool, and still use it well?

## Persist vs. iterate in this lesson

The traces now record the model's tool calls and, one record later, your
tool results. So a trace captures the conversation between the agent and its
environment.

The environment's own state isn't in the trace. The secret number exists only
in memory. If `b` crashed on turn 6, the trace would still have the whole
transcript, but the game it was playing would be gone, and a resumed agent
would be talking to a new game with a different secret. That's why `game.ts`
takes a seed. Spygame's seeded RNG is there for the same reason.

So there are two kinds of state to persist: the transcript and the
environment.

The trace doesn't record the seed. What would you need to add so that one
trace file reproduces a run completely? Lesson 03 depends on the answer.

## Graduate it

`shared.ts` here is a copy of lesson 01's, which means it has now been written
twice. That's the trigger in the kit rule. Move tracing and the cost/usage
line into `kit/`, and import them from both lessons. (Lessons may import from
`kit/`, just not from each other.)

Things to decide before you move it:
- What should the API look like? A `createTracer(label)` that returns
  `{ file, append }`? Something else?
- This is the place to add `trace_id`, `seq` and `request_id`, the fields we
  talked about after lesson 01.

Try it in an experiment first (`npm run new -- kit-trace --from 02`), and move
it once you're happy with it.

## Journal prompts

- What does the loop own that the model doesn't?
- Where in `b` would a human approval step go?
- What surprised you?
