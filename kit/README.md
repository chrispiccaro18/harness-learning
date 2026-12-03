# kit

Shared building blocks that lessons, experiments and templates import. Code
only gets in once it has earned its place: it was written once, then needed
again somewhere else. An abstraction built before its second use is a guess
about a design you haven't explored yet.

The kit is also domain-agnostic. Code that only makes sense for one world (the
support desk's tickets, a game's state) is an env, and lives in `envs/`.
Envs import the kit, and the kit never imports them.

## Two halves

```
kit/
  term.ts      terminal colors, and table() for aligned results
  jsonl.ts     append and read JSON Lines
  diff.ts      firstDifference: where two JSON values first differ
  glossary.ts  lookup, resolve, contractProblems: a glossary's words and the data they map to (lesson 05)
  shell.ts     a fake bash over in-memory files, for the `bash` tool (lessons 04c, 06e)
  anthropic/   everything shaped by the Anthropic API, built on @anthropic-ai/sdk
    client.ts    MODEL, client, main()
    blocks.ts    printBlocks, isToolUse, describeCall, textOf
    usage.ts     prices, cost, usageLine
    trace.ts     TraceRecord (with trace_id, seq, request_id), newTraceFile, appendTrace, readTrace, loadTrace
    fakes.ts     the Model seam: realModel, recording, reply, scripted, replay
    loop.ts      runAgent: the tool loop, with the model as a parameter. A tool returns text, or content blocks (07h's tool_reference)
    gated.ts     runGated + RuleSpec: sequential before/after/check hooks with afterDeny: "skip" (lessons 06, Phase 3)
    subagent.ts  runSubagent, cannotAnswerTool, assertCanDelegate, assertToolsStableAcrossSession (lessons 09, Phase 3)
    measure.ts   run the agent once: turns, calls, errors, tokens, cost, and a trace. Any model, the API by default
  ollama/      local models behind the Model seam via Ollama's /v1/messages endpoint (lesson 08)
    compat.ts    MidSystemPolicy, knownMidSystemPolicy, inspectRequestCompat, inspectResponseCompat
    model.ts     OLLAMA_HOST, adaptRequest, normalizeResponse, ollamaModel, listModels, showModel
    ollama.test.ts offline fake-fetch unit tests
```

- **Top level: provider-neutral.** These files never import an SDK or anything
  under a provider folder. `kit.test.ts` enforces this, and `npm test` fails if
  one does.
- **`anthropic/`: Anthropic-specific, and named that way.** These files are
  built on `@anthropic-ai/sdk` at the exact version in `package-lock.json`
  (1.13.0, which sends `anthropic-version: 2026-10-21`). An SDK upgrade is a
  change to this folder, and the fake-model tests are how you'd check it.

**Why not provider-agnostic?** A shared message format would be a new layer we
own, and it can break things. Thinking signatures have to come back exactly
as sent, and the prompt cache needs byte-identical prefixes. It would also be
a guess, since a second provider's needs aren't known yet. When the lesson on
swapping providers arrives, add `kit/<provider>/` next to `anthropic/`, build
on the `Model` seam in `fakes.ts`, and let the two concrete providers show
what (if anything) should become neutral. See `docs/dependency-layers.md`.

## Where each module came from

Each module starts with an `// origin:` line, the file it graduated from
pinned to a commit that still holds it (or `none`, with the reason), and a
`// users:` line naming some of the files that import it. W8 checks both
([docs/walls.md](../docs/walls.md)): the origin must exist at that commit,
and each named user must import the module. Model-visible text that differs
from its origin's needs a `// measured:` line naming the run behind it (W7).

## Still waiting to graduate

- **The session log** ([`session.ts` in experiment 01](https://github.com/chrispiccaro18/harness-learning/blob/f4d30bf3abb48a13d82dbd0c04da651c1ef8f76e/experiments/01-resume/session.ts)): `started`,
  `resumed` and `stopped` events. Written once so far. Its second use will be
  the spygame player.

**Landed in lesson 07:** trace IDs. `recording` gives every record its run's
`trace_id` (the trace file's name), a `seq` within the run, and Anthropic's
`request_id`. The SDK attaches that ID as a non-enumerable `_request_id`, so
it was silently dropped from every trace before. Older traces don't have
these fields, and nothing that reads traces needs them.
