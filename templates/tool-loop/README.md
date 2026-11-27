# Template: tool loop

The basic agent. Call the model. If it asked for tools, run them, append the
results and call it again. Stop when it answers, when the turn limit is hit,
or when the harness decides to.

```bash
npm run new -- my-agent --from tool-loop                   # fork it into experiments/NN-my-agent/
./run experiments/NN-my-agent/examples/ask.ts "a question"   # the example, against the real model
node --test experiments/NN-my-agent/                        # every test, no API calls
```

## When to use it, and when not

- **Use it** for an agent that answers one question at a time with tools,
  or a chat that continues from `history`. It's the starting point for
  everything else.
- **Don't use it** when a session must survive a crash or a restart (that's
  the resumable environment agent, candidate 2), when it will outgrow the
  window (add compaction or a summary: `docs/guides/long-sessions.md`), or
  when tools change things and need approval (lesson 06).

## What's in it

The template has three parts: a core that only knows types, one file that
wires in real implementations, and examples you delete.

| file | what it is | runtime imports |
|---|---|---|
| `agent.ts` | **The core.** `createAgent(config)` builds an agent from parts you pass in: the loop, the model, the system prompt, tools, an executor, a turn limit. Every part is required and strictly typed, so the types are the template's contract. | none (`import type` only) |
| `caching.ts` | `withCaching(model)`: wraps any model so every request is marked for caching (05b). | none |
| `checks.ts` | `toolProblems(tools)`: the tool rules lesson 04 measured, as a check your tests can run. | none |
| `anthropic.ts` | `claudeAgent(config)`: the usual wiring. The real API, every request recorded to `traces/raw/`, caching on, and the kit's loop. | the SDK and the kit |
| `agent.test.ts` | Tests for the core, with their own fixture tool. One of them fails if a core file gets a runtime import. | |
| `examples/notes.ts` | **An example domain:** a prompt, one tool (`lookup_note`), and its executor. | |
| `examples/ask.ts` | **An example entry point:** the notes domain wired up with `claudeAgent`, printing each call, the answer, the cost and the trace. | |
| `examples/notes.test.ts` | **An example domain's tests:** `toolProblems` on its tools, plus scripted runs. | |

It's thin on purpose. The loop, tracing, fakes and cost are in `kit/`, where
fixes reach every user. The core holds the shape, `anthropic.ts` holds the
concrete choices, and a fork adds only its domain.

**Why the core uses the SDK's types instead of its own.** The core has no
runtime dependency on the SDK or the kit, but its parameters are typed with
their shapes (`Anthropic.ToolUnion`, the kit's `Model` and `Execute`).
Types of its own would be the provider-agnostic layer this repo decided
against (see `kit/README.md`): thinking signatures and cache prefixes need
Anthropic's exact shapes, and until a second provider exists, a neutral
format is a guess. Lesson 08 is where that gets tested. Because the imports
are type-only, changing them is one line per file.

## Make it yours

1. Fork it: `npm run new -- my-agent --from tool-loop`.
2. Write your domain like `examples/notes.ts`: a system prompt, tools and an
   executor. Put it in your fork, or in `envs/<your-domain>/` once a second
   agent needs it.
3. Write its tests like `examples/notes.test.ts`, starting with
   `assert.deepEqual(toolProblems(YOUR_TOOLS), [])`.
4. Write an entry point like `examples/ask.ts`.
5. Delete `examples/`. The core's tests don't depend on it.

## The loop

```
prompt ─► model ─► stop_reason
            ▲         ├─ tool_use ─► stopWhen? ─► run the tools ─► results ─┐
            │         │                 └─ yes: stop, the call never runs   │
            │         ├─ end_turn, max_tokens, refusal ─► stop              │
            └─────────┴──────────────────────────────── turn limit? ◄──────┘
```

With `claudeAgent`, every request goes through `withCaching` (a marker on
the system prompt, plus automatic caching of the conversation) and is
recorded to `traces/raw/`. With `createAgent`, you choose.

## What persists

| | |
|---|---|
| **Persisted** | The trace: every request and response, with `env`. Replay it in a test (lesson 03). |
| **Derived** | Nothing: the template has no environment state of its own. Your domain may. |
| **Ephemeral** | The transcript in memory (pass `outcome.messages` back as `history` to continue), and the cache entries. |

## Defaults it encodes, from the lessons

| default | why | from |
|---|---|---|
| Caching on, prefix tested | A missing marker costs 3.4× more. A broken one costs more than none, silently. | 05b |
| Strict tools, every field required and nullable | Optional fields under strict can be dropped or replaced by fields nobody asked for. | 04e |
| Errors that say what to try | A helpful error got 4 of 4 right where "not found" got 0 of 4. | 04b |
| `stopWhen` for output-channel tools | A `final_answer` tool should end the run, not cost another turn. | 05c |
| `history` to continue | A conversation is your transcript, not the API's. | 05e, 05f |

The core's tests check the caching (the prefix never changes), and
`toolProblems` checks the strict-tool rule on whatever tools you pass it.

## Tradeoffs

| choice | this template | the alternative | when to switch |
|---|---|---|---|
| The loop | hand-written (`kit/anthropic/loop.ts`), passed in as `loop` | the SDK's tool runner (02d), or your own loop | Rarely. The runner's behavior belongs to the SDK version, and it uses a message thread by default. A gated loop (lesson 06) would plug in the same way. |
| Parallel tool calls | runs every call in one turn | one at a time | When tools change state and order matters (02c, lesson 06). |
| A tool that throws | an `is_error` result, and the run goes on | crash the run | Almost never: the model adapts to an error (02c). |
| Ending a run | `end_turn`, the turn limit, `stopWhen` | budgets in tokens or dollars | Lesson 06. |
| Trace format | the full request on every line | one record per message | When conversations get long. Full requests stand alone, while threads need your own transcript (05f). |
| The final answer | text | `output_config.format` | When code reads the answer (05c, `docs/guides/schemas.md`). |

## Known failure modes

- **Words that don't match the data.** The model searches for its own
  wording. Add a glossary or forgiving tools (05a,
  `docs/guides/vocabulary.md`).
- **"Valid and wrong".** Strict guarantees the shape of a tool call, not
  that it's right. Read the failing traces, not just the score.
- **The turn limit hides problems.** A run that stops on `max_turns` didn't
  finish. Treat it as a failure, not an answer.
- **One run proves nothing.** Run important changes several times (lesson 07).

## Layers

Following `docs/dependency-layers.md`:

- **Owned:** the loop, tool execution, the prompt, tracing, the transcript.
- **Pinned:** the SDK (the lockfile), the API version (through the SDK), and
  the model (`MODEL`, default `claude-haiku-5-5`).
- **Not used:** the SDK's tool runner, message threads, and server-side
  context management. Add them knowing what you're delegating.

## Built from

`lessons/02-agent-loop/b-loop.ts` (hand-written), `lessons/02-agent-loop/d-tool-runner.ts`
(the runner, for comparison) and `kit/anthropic/loop.ts` (lessons 03–05).
Promoted in lesson 05. The candidate's notes are in `templates/CANDIDATES.md`.
