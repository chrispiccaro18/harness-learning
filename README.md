# Harness Lab

A lab for custom LLM harnesses: the loop, tools, context, control and evals
that wrap a model and turn it into something that does work. Agents run most
of it. They write the lessons, run the sweeps and draft the guides. A person
reads what they find, checks it, and decides what persists. What changed
each week is in [docs/changes.md](docs/changes.md).

The model is the easy part to swap. Everything around it is the harness, and
that's what this repo is for.

It's a place to try things. Each lesson puts a few ways of doing one job side
by side and measures what each one costs. The point is to know, before you
write a harness for a real situation, which tradeoffs that situation can
accept and which option those tradeoffs point to. Ideas come from anywhere,
including other people's harnesses ([sources](docs/sources.md)), and they
come in as claims to test, not as answers.

## Setup

```bash
npm ci                    # installs exactly what package-lock.json pins
cp .env.example .env      # then add your ANTHROPIC_API_KEY
./run lessons/01-raw-calls/a-stateless.ts
npm test                  # fake-model tests: free, no API key needed
```

`./run` is just `node` with `.env` loaded. Node runs `.ts` files directly,
without a build step or type checking, so run `npm run check` when you want
types checked.

Every script uses `MODEL` from the environment and defaults to
`claude-haiku-5-5`. To swap models without editing code:
`MODEL=claude-sonnet-5-5 ./run ...`

## Persist vs. iterate

Harness *code* is cheap. Rewrite it and throw it away often. *Data* and
*lessons* are what last. The layout makes that explicit:

| path | lifetime | rule |
|---|---|---|
| `lessons/` | reference | Read, run and fork these. Don't edit them in place. |
| `experiments/` | **disposable** | Where agents test hypotheses. Start with `npm run new`, delete with `npm run retire`. A guide or source cites one through a link pinned to a commit, so it stays deletable; `retire` refuses while a file outside the logs names it by plain path. |
| `kit/` | durable | Shared, domain-agnostic code (the loop, traces, fakes, measuring), but only code that was written once and then needed again. |
| `envs/` | durable | Domains the agents act in: the support desk, the spygame (`envs/spygame/`), and customer-ops (`envs/customer-ops/`). Data, tools and graded questions, never the harness that acts in them. Same bar as the kit. |
| `replications/` | durable | Re-creations of other projects, each testing a claim in `docs/sources.md`, with its upstream commit and what it leaves out. Lessons link to them and never import them ([walls plan](docs/walls.md), W10). |
| `templates/` | durable | Whole harness shapes to fork, each with its tradeoffs written up: [`tool-loop`](templates/tool-loop/README.md), [`gated-agent`](templates/gated-agent/README.md), and [`orchestrator`](templates/orchestrator/README.md). Remaining candidates are in `templates/CANDIDATES.md`. |
| `field/` | durable | Harnesses that do real work in a domain: [`spygame`](field/spygame/README.md) and [`customer-ops`](field/customer-ops/README.md). Each folder holds the harness's code, its `PLAN.md` and its tests. The domain stays in `envs/`. |
| `docs/` | durable | Ideas that span lessons, e.g. [dependency layers](docs/dependency-layers.md): what to own vs. pin, from your harness down to the model. |
| `docs/guides/` | durable | [Practical guides](docs/guides/README.md): what the lessons found, as decisions. Which option to pick when you care about what, with links to the runs behind it. |
| `docs/lab.md` | durable | [The lab's map](docs/lab.md): what's been run and what's open, by category, plus the queue's rules. `docs/queue.jsonl` (the hypotheses being run now) and `docs/changes.md` (the weekly log) have one writer, the queue keeper. |
| `docs/sources.md` | durable | [Outside ideas](docs/sources.md) as claims to test: who claims what, on what evidence, and what our runs found. |
| `watch/` | durable | [External repo monitor](watch/README.md): watchlist, per-repo memory, cross-repo patterns, decision ledger, and triage eval fixtures (`npm run watch`). |
| `traces/raw/` | disposable, gitignored | Every API call, as JSONL. |
| `traces/golden/` | durable | Traces worth replaying and testing against. |
| `evals/` | durable | Test cases. They outlive every harness they judge. |
| `JOURNAL.md` | most durable | What you learned. Write it before you delete the code. |
| `scratch/` | gitignored | Anything you never want to keep. |

The loop:

```bash
npm run new -- louder-chat --from 01   # fork lesson 01 into experiments/NN-louder-chat
npm run new -- my-agent --from tool-loop   # fork the tool-loop template (records its commit)
# ...hack on it, break it, learn something...
npm run retire -- NN                   # write the lesson to JOURNAL.md, delete the code
```

Git keeps everything you've committed, so deleting is cheap. `retire` records
the commit you'd use to get it back.

## Roadmap

The one-line version. What the lab has run and what's open, by category, is
[docs/lab.md](docs/lab.md). How the lab, a harness builder and the harnesses
it builds join into one loop is [docs/ecosystem.md](docs/ecosystem.md) (draft).

**Phase 1: fundamentals.** One small, self-contained lesson each.

- [x] **01 Raw calls**: statelessness, the transcript, response anatomy, append-only history
- [x] **02 Agent loop**: tool calls, `stop_reason`, `tool_result`, a hand-written loop in about 50 lines
- [x] **03 Fake model**: scripted and replayed models, so you can test harness logic for free
- [x] **04 Tool design**: schemas, errors the model can recover from, one `bash` tool vs. many narrow ones, shaping results
- [x] **05 Context**: a glossary, prompt caching, structured outputs, compaction, memory files, message threads. The tool-loop template is promoted.
- [x] **06 Control**: approval gates, hooks, soft vs. hard guardrails, stale context, budgets, interrupts and crash recovery, a real bash in a sandbox, prototype vs. production, untrusted input
- [x] **07 Traces & evals**: how you know a change actually helped. Stage 1, the method: the noise floor, an eval set, grading from traces, reading failures. Stage 2, the first comparisons: fuzzy search, what a tool says and can do, and how much its description matters. Stage 3: cases that can move (traps, not size), a way out, tool count (40 broke nothing), and taking the harness apart (only thinking earned its place)
- [x] **08 Providers**: swapping Claude for local Ollama models (`qwen3:4b`, `gemma4:e2b`) behind the `Model` seam (`kit/ollama/`), mid-conversation `role: "system"` KV-cache tradeoffs, guardrails on a small model, and cross-model ablations
- [x] **09 Composition**: subagent isolation and structured handoffs, `cannot_answer` way out, recursion depth cap in code, readers vs. writers contradiction checks, cached-prefix forks vs. fresh subagents, mixed-model orchestration (Claude + Ollama `gemma4:e2b`), and trace mining with a between-sessions eval gate
- [x] **10 Durability & async runs**: delta-log + periodic-snapshot persistence vs. O(N²) full snapshots, tunable durability (`"sync"` / `"async"` / `"exit"`), tool-boundary pauses vs. mid-node `interrupt()` + `@task` memoization, SQLite `arm-before-admit` intents, `lease_epoch` fencing of late workers, transactional outboxes, SHA-256 drift invalidation, and mid-run steering that still reads a follow-up sent as the run stops
- [x] **11 Code mode & isolated execution**: 120-tool delivery arms (`upfront-120`, `dynamic-bind-120`, `inline-disclose-120`, `bash-files`, `code-mode`), Worker+VM JSON-RPC isolation vs. `node:vm` prototype escapes and warm context bleed, credential-free proxies (`gondolin` placeholders & `open-swe` callbacks) + `06g` policy gates against confused-deputy pivots, and clean-room shell AST classification (`psh`) alongside `bwrap`

**Phase 2: spygame player** ([plan](field/spygame/PLAN.md),
[code](field/spygame/README.md)). A harness that
plays `~/projects/love/spygame` like a person and reports design, balance and
bug findings that future agents building the game can use.

**Phase 3: customer-ops orchestrator** ([plan](field/customer-ops/PLAN.md),
[code](field/customer-ops/README.md)). A toy version of a multi-layer
harness: a top-level orchestrator, per-customer knowledge, a shared glossary,
and a reviewer that improves future agents. All five layers run end to end,
Slices 1 and 3 (plus `q-004`–`q-006`) are done, and `gated-agent` and
`orchestrator` are promoted to `templates/`.
