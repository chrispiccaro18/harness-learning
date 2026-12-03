# Template: orchestrator + workers

A lead coordinator that delegates bounded subtasks to isolated specialist
workers (`maxDepth` enforced in code), runs independent read/staging workers in
parallel (or sequentially on local CPU models), keeps structured artifacts
intact across handoffs, separates specialist slice declines from thread-wide
human escalations, and commits outbound writes through a single writer.

```bash
npm run new -- my-orchestrator --from orchestrator                        # fork into experiments/NN-my-orchestrator/
./run experiments/NN-my-orchestrator/examples/ask.ts "Check INV-204"      # run against the real model
node --test experiments/NN-my-orchestrator/                               # offline tests, 0 API calls
```

## When to use it, and when not

- **Use it** when reading volume or distinct tool/permission surfaces would
  crowd a single agent's window, when multiple specialists collaborate on one
  consolidated outbound action (`09b`), or when you mix a frontier/Haiku lead
  with smaller or local worker models (`09d`).
- **Don't use it** when one agent can hold the tools and context comfortably
  (`single` was `1.36–1.43×` cheaper and `1.28–1.58×` faster than composition on
  small tasks in `09a` and `09b`: use `templates/tool-loop/` or
  `templates/gated-agent/` instead).

## What's in it

The core imports only types (`import type`), `anthropic.ts` wires in
`kit/anthropic/subagent.ts` and `kit/anthropic/gated.ts`, and `examples/` holds
a deletable multi-specialist triage domain.

| file | what it is | runtime imports |
|---|---|---|
| `agent.ts` | **The core.** `createOrchestrator(config)` builds `delegate_specialist`, `escalate_thread`, and `send_final_reply`, coordinates parallel/sequential workers, and enforces single-writer and escalation gates. | `./handoff.ts` only (0 SDK/kit runtime imports) |
| `handoff.ts` | `formatWorkerHandoff` (structured artifacts + slice-scoped `cannot_answer`), `enforceDelegationDepth`, and `sanitizeCrossProviderMessages` (strips unsigned thinking blocks). | none |
| `caching.ts` | `withCaching(model)`: marks lead/Claude prompts and growing transcripts for ephemeral caching (`05b`). | none |
| `checks.ts` | `toolProblems(tools)` (`04e`) and `specialistProblems(specialists)` (`09a`/`09b` check that specialists have unique roles, valid tools, and never own `send_final_reply` or `delegate_specialist`). | none |
| `anthropic.ts` | `claudeOrchestrator(config)`: wires `client`, JSONL trace recording, `withCaching`, `runSubagent`, `cannotAnswerTool`, `assertCanDelegate`, and `runGated`. | the SDK and the kit |
| `agent.test.ts` | Offline scripted-model tests verifying zero runtime SDK/kit imports in core, parallel readers + single writer, structured handoff preservation, slice vs. thread `cannot_answer`, depth cap, and unsigned-thinking stripping. | |
| `examples/triage.ts` | **Example domain:** `billing` and `incidents` specialists staging structured invoice/incident rows into shared state for a single verified-contact reply. | |
| `examples/ask.ts` | **Example entry point:** runs the triage coordinator on `claudeOrchestrator` and prints worker turns, outbound reply, and trace path. | |
| `examples/triage.test.ts` | **Example domain tests:** static specialist/tool checks plus a scripted multi-intent run. | |

## Make it yours

1. Fork it: `npm run new -- my-orchestrator --from orchestrator`.
2. Define your run state, specialist specs, `artifactsOf`, `validateReply`, and
   `commitReply` like `examples/triage.ts`.
3. Assert `specialistProblems(SPECIALISTS)` and
   `toolProblems(buildOrchestratorTools(SPECIALISTS))` are both `[]` in your
   tests, and exercise multi-specialist and `cannot_answer` paths offline with
   `scripted(...)`.
4. Wire your CLI entry point like `examples/ask.ts`, then delete `examples/`.

## The loop

```
prompt ─► lead model ─► tool_use
            ▲             ├─ delegate_specialist (×k)
            │             │     ├─ enforceDelegationDepth(0, maxDepth)
            │             │     ├─ Promise.all (or sequential when sp.sequential = true)
            │             │     │     └─ runSubagent (isolated tools + cannot_answer, afterDeny: "skip")
            │             │     ├─ sanitizeCrossProviderMessages (strip unsigned thinking)
            │             │     └─ formatWorkerHandoff (structured artifacts + slice cannot_answer)
            │             ├─ escalate_thread(kind = "cannot_answer" | "approval_needed")
            │             └─ send_final_reply (gated: <= 1/run, blocked if thread cannot_answer, validateReply)
            └─ end_turn ─► leadCheck (replied or escalated cannot_answer?) ─► stop
```

## What persists

| | |
|---|---|
| **Persisted** | Lead JSONL trace (`claudeOrchestrator`) and per-worker subagent traces (`orch-worker-<role>`) in `traces/raw/`. |
| **Derived** | Structured handoff blocks built from `artifactsOf(state, role)` so exact IDs, dates, and dollar amounts survive summarization (`09a`). |
| **Ephemeral** | Isolated worker transcripts (discarded after handoff so raw tool payloads never bloat the lead's window) and prompt-cache entries. |

## Defaults it encodes, from the lessons

| default | why | from |
|---|---|---|
| Parallel readers/stagers + single outbound writer (`maxRepliesPerRun: 1`) | Parallel writers produced `8.0` contradictions/run (`6.0` duplicate customer emails + `4/2` P0 cap overflows); `readers-writer` had `0.0` contradictions while cutting peak per-agent context `2.4×`. | 09b |
| Structured artifact handoffs (`artifactsOf`) | Free-prose worker summaries dropped `5/5` opened dates (`0/2` pass), whereas structured handoffs kept `5/5` dates (`2/2`) while shrinking lead input `15×` (`300` vs. `4,502` tokens). | 09a |
| Slice-scoped `cannot_answer` vs. thread-wide `escalate_thread` | Machine-readable `cannot_answer` avoids fragile regexes on prose refusals (`09a`). Returning a specialist's decline as a slice handoff lets another specialist on the same thread resolve the request (`TH-09`, `unhashed-2`), while `escalate_thread(kind='cannot_answer')` locks automated replies when nobody can answer. | 07g, 09a, customer-ops |
| `maxDepth: 1` enforced in code | `enforceDelegationDepth` / `assertCanDelegate` refuses recursive worker re-delegation deterministically with an `is_error` tool result that the worker recovers from. | 09a |
| Plain-text / structured cross-provider boundary + `sanitizeCrossProviderMessages` | Local Ollama models emit unsigned `thinking` blocks that Anthropic's API rejects if replayed; stripping unsigned thinking and passing plain-text handoffs keeps mixed-model composition clean (`sequential: true` avoids CPU core contention). | 08a, 09d |
| Dedicated tools over prose `ANSWER:` markers | Smaller local models (`gemma4:e2b`) leaked prose `ANSWER:` lines into outbound email bodies in `5/6` runs in [experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by); stage artifacts and replies via explicit tools (`send_final_reply`, `stopWhen`). | q-001 |

## Tradeoffs

| choice | this template | the alternative | when to switch |
|---|---|---|---|
| Fresh isolated specialists | each specialist sees only its brief and role tools | cached-prefix `history` forks (`09c`) or a single agent | Use a single agent when everything fits one window (`1.4×` cheaper); use cached-prefix forks (`0.79×` fresh cost at `96.8%` cache reads, though output tokens dominate) when every worker needs the same already-loaded parent context (`09c`). |
| Single outbound writer | lead consolidates and sends `<= 1` reply | parallel writers (`09b`) | Only when workers write to strictly disjoint targets with no shared per-customer or global caps (e.g. isolated git worktrees merged later). |
| Mixed-model workers (`sp.model`) | optional per-specialist `Model` behind `Model` seam | homogeneous Claude workers | Offload bounded, well-gated lookups to local models when API spend matters more than CPU wall time (`09d`, `q-006`); keep complex multi-rule synthesis on stronger models (`08c`). |
| Between-sessions improvements | keep `tools` byte-stable across every turn (`01d`, `09e`) | mutating `tools` mid-session | Never mutate `tools` mid-session (invalidates prompt cache and signed thinking); install mined tool/check upgrades between sessions behind a dev eval gate (`09e`). |

## Known failure modes

- **Over-specific delegation briefs.** If the lead invents extra unrequested
  requirements in `brief`, a strict specialist may call `cannot_answer` on an
  answerable thread; instruct the lead to keep `brief` faithful to what the user
  asked.
- **Side-effecting workers without a shared budget.** If specialists execute
  irreversible writes directly instead of staging, pass a shared run-scoped
  `EffectBudgetHandle` (`templates/gated-agent/budgets.ts`) across delegations so
  orchestrator retries cannot duplicate external writes ([experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by)).
- **Shared glossary cache multiplication.** Distinct specialist `tools` arrays
  create distinct prompt-cache prefixes (`q-002`, `q-003`); when specialists
  share a large glossary (`> 25` terms), retrieve terms on demand rather than
  repeating a large system catalog per role (`docs/guides/vocabulary.md`).

## Layers

Following `docs/dependency-layers.md`:

- **Owned:** orchestrator loop, parallel/sequential worker dispatch, depth cap,
  structured handoff formatting, unsigned-thinking sanitization, single-writer
  gates, and trace recording.
- **Pinned:** `@anthropic-ai/sdk`, API version, and `MODEL` (`claude-haiku-5-5`).
- **Not used:** SDK subagent/runner abstractions or opaque in-memory thread
  stores.

## Built from

Built twice before promotion (`templates/CANDIDATES.md`):
1. `lessons/09-composition/` (`orchestrator.ts`, `a-subagents.ts` through
   `e-trace-mining.ts`) + `kit/anthropic/subagent.ts`.
2. `field/customer-ops/orchestrator.ts` (Layer 3 coordinator over
   `sales-handoff`, `bug-report`, and `workflow-suggest` with `TH-09` slice
   handoffs and Slice 3 mixed-model worker checks in `q-006`).
