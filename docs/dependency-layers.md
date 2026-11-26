# Dependency layers

Every harness sits on a stack of layers, and each one is versioned on its own.
For each layer you decide whether to **own it** (hand-roll it) or **pin it**
(depend on a specific version). You can't avoid the decision. Leaving a layer
unpinned is also a decision.

```
┌────────────────────────────────────┐
│ your harness                       │  yours: the loop, tool policy, state, traces, prompts
├────────────────────────────────────┤
│ frameworks and helpers             │  optional: pin them, or hand-roll (lesson 02 b vs. d)
├────────────────────────────────────┤
│ SDK                                │  pin it in the lockfile, or hand-roll with fetch
╞════════════════════════════════════╡  ← the floor. Everything above here can be yours.
│ API                                │  pin it: anthropic-version header, beta headers
├────────────────────────────────────┤
│ model                              │  pin it: the model ID
└────────────────────────────────────┘
```

| layer | what it decides | how it's pinned | can you hand-roll it? |
|---|---|---|---|
| your harness | the loop, tool policy, state, traces, resume, prompts | your git history | it's already yours |
| frameworks and helpers (the SDK's tool runner, agent frameworks) | loop behavior, result caching, threads, when tools run | package version | yes: lesson 02 `b` vs. `d` |
| the SDK | transport, retries, auth, stream parsing, types | package version (the lockfile) | yes, with plain `fetch` |
| the API | the protocol, validation, server-side features | `anthropic-version` header, beta headers | **no** |
| the model | habits, capability | model ID | **no** |

## Tools and hooks can be hand-rolled

A tool is just protocol:

1. A JSON schema goes in the request.
2. `tool_use` blocks come back in the response.
3. `tool_result` blocks go in the next request.

Running the tool is your code. A hook is a function you call at some point in
your own loop. Lessons 01–02 use the SDK only to send requests and for its
types. The loop, tool execution, tracing and resume are all hand-written.

## The floor: you never see "pure model output"

The API sits between you and the model and processes traffic in both
directions:

| the API... | evidence in this repo |
|---|---|
| **adds a prompt**: your tool definitions become instructions for the model | a one-sentence question plus one tool cost about 480 input tokens (02a) |
| **parses tool calls** into clean `tool_use` JSON | the `tool_use` block printed in 02a |
| **constrains output**: `strict: true` limits what the model can write, so inputs always match the schema | 02b casts `call.input` to `{ n: number }` without checking it, which is safe only because of `strict` |
| **handles thinking**: it decides what you see (a summary or nothing) and signs each block | `(omitted: only a signature came back)`; the 400 in 01d |
| **runs server features**: caching, compaction, threads, server-side tools | the runner's default message thread (02d) |

So "hand-rolled" means owning everything above the API. The API and the model
are dependencies you can pin but can't remove.

## Server features move harness work below the floor

Some server features do work a harness could do itself. Using one moves that
work below the floor: you can configure it and pin its version, but you
can't read it, change it or test it. Server compaction (lesson 05d) is the
clearest case.

| | with server compaction | with a summary the harness writes |
|---|---|---|
| when to compact | a trigger you set (50K tokens minimum) | your code decides |
| what gets kept | the server's summarizing prompt, plus your optional `instructions` | your prompt, in your repo |
| what comes back | a `compaction` block: a readable summary, plus `encrypted_content` and a signature that only the API can use | plain text |
| how it's pinned | a beta header (`compact-2026-01-12`). The prompt behind it can still change on the server with no change in your repo. | git |
| testing | fakes can replay recorded responses, but can't reproduce what the server would do | fake-model tests, like any other step |
| other providers | another provider may have nothing like it, or its own version that behaves differently | works anywhere |
| cost (05d) | 25% of keeping everything | 27%, plus a few extra requests and code to maintain |

The question from "How to decide" settles it. If what's kept affects data you
persist, such as a customer's history that people or other agents read,
then own it. If long sessions just need to work, cheaply, on one provider,
the server feature is a reasonable dependency. Pin it, and check the Models
API (`capabilities.context_management`) before relying on it.

A transcript with compaction blocks in it is tied to the provider. It
replays from its trace, but it can't be continued anywhere else, because part
of what it persisted is something only that API can read.

## Layers are coupled

Pinning one layer can quietly pin, or unpin, the layer below it.

- **An SDK version fixes an API version.** `@anthropic-ai/sdk` 1.13.0
  hardcodes `anthropic-version: 2026-10-21`, the API version where
  `temperature` became a 400. An SDK upgrade can move you to a new API
  version without any change to your code. (Checked 2026-11-24 in
  `node_modules/@anthropic-ai/sdk/client.mjs`.)
- **A range in `package.json` isn't a pin.** `"^1.13.0"` lets `npm install`
  and `npm update` pull 1.14 or later. The real pin is `package-lock.json`,
  and `npm ci` installs exactly what it lists.
- **Runner behavior belongs to the runner's version.** One example from the
  runner's own docs: running tools while the reply streams "will be the
  default in a future version." Another provider's runner makes its own
  choices, and so does another provider's protocol: OpenAI sends tool results
  as `role: "tool"` messages, while Anthropic puts `tool_result` blocks in a
  `user` message.
- **Each model has different habits.** A new model ID isn't a drop-in
  replacement, even when the API accepts the same request.

## How to decide, layer by layer

For each layer, ask:

> Would a change in this layer's behavior change my agent's results, or the
> data I persist?

- **Yes: own it, or pin it exactly and test it.** The tests are fake-model
  tests (lesson 03), which replay a recorded run so you can see exactly what
  an upgrade changed.
- **No: delegate it.** Retries with backoff, reading credentials, parsing the
  stream and typed errors are routine work. Rewriting them buys new bugs, not
  control.

Rely on documented promises, not on how something happens to work inside. The
tool runner promises that it "avoids redundant tool executions by caching
results." The single private field that implements this is an internal detail
and can change in any release.

## Where you fake decides which layers you test

Lesson 03 fakes the model at two heights:

| fake at | what really runs | catches |
|---|---|---|
| the `Model` function (03a–c) | your harness | prompt, tool and result changes |
| `fetch` (03d) | your harness, the SDK and its helpers | the above, plus SDK upgrades and runner settings, e.g. `thread: false` changes the request body from exchange #1 |

The lower you fake, the more layers the test covers. It also gets more
fragile, because the recording is tied to the SDK's request format.

## The kit: neutral, plus one folder per provider

`kit/` is split by what each file depends on, not by an abstraction over
providers:

- **The top level** (`jsonl.ts`, `diff.ts`, `term.ts`) is provider-neutral and
  never imports an SDK. `kit/kit.test.ts` fails if one does.
- **`kit/anthropic/`** holds everything shaped by the Anthropic API: client,
  content blocks, usage, traces, fakes. It's built on the SDK at the version
  in the lockfile.

We chose this over a provider-agnostic message format on purpose. A format
like that is a new layer to own, and it risks the two things that require
byte-exact round trips: thinking signatures (01d) and prompt-cache prefixes.
It would also be designed before a second provider exists to learn from. The
`Model` function type in `kit/anthropic/fakes.ts` is the seam a second
provider would plug into, as `kit/<provider>/`, when there is one.

## This repo's stance

- **Owned:** the loop, tool execution, traces, sessions and resume, context
  strategy, prompts. Server compaction and context editing appear only as
  comparisons (05d). Anything a session has to remember durably is the
  harness's own record.
- **Delegated to the SDK:** transport, retries, auth, streaming, types.
  Installed exactly from the lockfile (`npm ci`).
- **Pinned:** the API version (through the SDK version) and the model
  (`MODEL`, default `claude-haiku-5-5`).
- **Helpers like the tool runner:** used only in comparison scripts (02d),
  never in code whose behavior we depend on.

Each template in `templates/` should state its own position on these layers.
