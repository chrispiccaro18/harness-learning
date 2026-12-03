# Template: gated agent

An agent whose tools change things — issuing refunds, sending customer emails,
closing records — so the harness steps in before each call, between batched
calls in the same turn, and before the run finishes.

```bash
npm run new -- my-gated-agent --from gated-agent                         # fork into experiments/NN-my-gated-agent/
./run experiments/NN-my-gated-agent/examples/ask.ts "Check ORD-102"      # run against the real model
node --test experiments/NN-my-gated-agent/                               # offline tests, 0 API calls
```

## When to use it, and when not

- **Use it** when tool calls mutate state or trigger external side effects and
  need deterministic preconditions (`before`), post-execution inspection
  (`after`), end-of-run completion checks (`check`), turn-limit warnings, or
  per-target side-effect caps.
- **Don't use it** when tools only read data (start from `templates/tool-loop/`
  instead, where parallel calls need no gate ordering), when a single context
  window cannot hold the reading workload or spans multiple specialist roles
  (use `templates/orchestrator/`), or when long-running sessions must checkpoint
  and replay across process crashes (`docs/guides/recovery.md`).

## What's in it

Like `templates/tool-loop/`, the core imports only types (`import type`), one
adapter file (`anthropic.ts`) wires in the kit and SDK, and `examples/` holds a
deletable domain.

| file | what it is | runtime imports |
|---|---|---|
| `agent.ts` | **The core.** `createGatedAgent(config)` composes paired rules, `afterDeny: "skip"`, turn-limit warnings, repeat protection, and run-scoped side-effect budgets around a gated loop. | `./budgets.ts`, `./rules.ts` only (0 SDK/kit runtime imports) |
| `rules.ts` | `RuleSpec<Ctx>`, `renderRules`, `compileBefore`, `compileCheck`: single-source paired prose + code gates (`06f`) with incident provenance (`07i`). | none |
| `budgets.ts` | `turnWarningRemind` (`06d`), `createEffectBudget` (`q-001` admission-reserved, error-released, run-scoped side-effect cap), and `createRepeatGuard` (`198cb20d` fallback). | none |
| `caching.ts` | `withCaching(model)`: marks the system prompt (including rendered rules) and conversation tail for ephemeral caching (`05b`). | none |
| `checks.ts` | `toolProblems(tools)` (`04e`) and `ruleProblems(rules)` (`06f` check that every rule pairs prose with a `gate` or `check`). | none |
| `anthropic.ts` | `claudeGatedAgent(config)`: real API, JSONL trace recording to `traces/raw/`, prompt caching, and `kit/anthropic/gated.ts` (`runGated`). | the SDK and the kit |
| `agent.test.ts` | Offline scripted-model tests verifying zero runtime SDK/kit imports in core, paired rules, `afterDeny: "skip"`, turn warnings, and run-scoped `EffectBudget`. | |
| `examples/refunds.ts` | **Example domain:** an order-refund desk with a `$100` autonomous cap, recipient allowlist, truthful-claim gate, and per-order side-effect budgets. | |
| `examples/ask.ts` | **Example entry point:** runs the refund desk on `claudeGatedAgent`, printing `[allow]`/`[DENY]`/`[skip]` decisions and trace path. | |
| `examples/refunds.test.ts` | **Example domain tests:** static tool/rule checks plus scripted within-cap and over-cap runs. | |

## Make it yours

1. Fork it: `npm run new -- my-gated-agent --from gated-agent`.
2. Define your domain state, tools, `RuleSpec` list, and `effectBudgets` like
   `examples/refunds.ts`.
3. Assert `toolProblems(TOOLS)` and `ruleProblems(RULES)` are both `[]` in your
   test file, and test allowed and denied paths with `scripted(...)`.
4. Wire your entry point like `examples/ask.ts`, then delete `examples/`.

## The loop

```
prompt ─► model ─► stop_reason
            ▲        ├─ tool_use ─► sequential calls, in order:
            │        │     ├─ repeatGuard / effectBudget / rules.before(call)
            │        │     │     └─ deny ─► is_error result; remaining calls in turn skipped (afterDeny: "skip")
            │        │     ├─ execute(call) (throws become is_error; effectBudget releases slot on error)
            │        │     └─ effectBudget.after / after(call, result)
            │        │   then turnWarningRemind(turn)? ─► append mid-turn system warning
            │        │
            │        └─ end_turn ─► rules.check()? ─► synthetic user feedback (up to maxChecks), or stop
            └────────────────────────────────────────── turn limit / signal? ◄──────────────────────────┘
```

## What persists

| | |
|---|---|
| **Persisted** | JSONL trace in `traces/raw/` via `claudeGatedAgent` (every request and response with `env`). |
| **Derived** | `RuleSpec` prompt lines rendered once from `rules` so prose and code never drift (`06f`). |
| **Ephemeral** | In-memory message transcript (`outcome.messages`), prompt-cache entries, and the per-run `EffectBudgetHandle` (unless passed explicitly across runs via `budgetHandle`). |

## Defaults it encodes, from the lessons

| default | why | from |
|---|---|---|
| `afterDeny: "skip"` | Models plan a turn's tool calls as a batch (`refund` + `send_email`). Under `run`, 4/15 gated runs sent false refund-confirmation emails after the refund was denied; under `skip`, 0/15 did at zero extra cost. | 06a |
| Explanatory denial messages | Naming the exact policy cap and next step (`$50` limit, manager approval) surfaced in 5/5 final answers vs. 0/5 under terse `"Denied."`. | 06a |
| Preconditions in `before`, invariants in `check` | Only `before` stops an irreversible side effect (30/30); `after` and `check` catch omissions at the end of a run, after calls already ran. | 06b |
| Paired prose + code `RuleSpec` | Prose + gates broke 0 rules, triggered 0 blind gate collisions, and finished the whole task; gates without prose left work undone when the agent collided with hidden rules. | 06f |
| Turn warning before hard limit (`warnBeforeLimit: 1`) | Unwarned hard `maxTurns` cut off between reply and close in 5/5 runs; a warning the turn before made the agent stop acting and report cleanly in 5/5 runs. | 06d |
| Run-scoped `(tool, intent)` side-effect budget | In [experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by) (`q-001`), consecutive-arg guards missed `A -> B -> A` duplicate sends (3/3), tool-only budgets blocked legitimate 3-customer fan-out (3/3), `terminate: true` left work half-finished (3/3), and resetting on every `role: "user"` message leaked duplicates after `check()` feedback (2/3). Reserving at admission per `(tool, intent)` on a run-scoped handle and releasing on error passed both traps (0/3 duplicates, 0/3 false blocks). | q-001 |
| Prompt caching with stable prefix | Rendered rules stay in `system` rather than mutating across turns, preserving cache reads and signed thinking blocks. | 05b, 01d |

## Tradeoffs

| choice | this template | the alternative | when to switch |
|---|---|---|---|
| Sequential tool execution | runs calls one at a time so later gates see earlier state | `Promise.all` parallel calls (`templates/tool-loop/`) | When every tool is pure/read-only and wall-clock latency dominates (`02c`). |
| `afterDeny: "skip"` scope | skips remaining calls in the *current* turn | cross-turn state locks | Always pair `skip` with explicit state preconditions (`before`) when a later turn's call depends on an earlier side effect ([experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by): 1/6 multi-turn runs closed an un-emailed ticket on the next turn without a precondition gate). |
| Gating dedicated tools vs. shell strings | structured tool schemas + `before` hooks | regex deny/allow-lists on `bash` strings | Never rely on string regexes alone for `bash` (let 2–5/10 writes through in `06a`); put `bash` in a bubblewrap sandbox (`06e`) and grade from its diff. |
| Where a rule lives | `before` for irreversible writes + `check` for required completion | prompt-only (`06b`) or LLM-as-judge (`06g`) | Prompt-only is cheapest on short trusted tasks (`30/30` in `06b`) but fails under untrusted input (`06g`); LLM judges add latency and missed subtle exfiltration where code scoping held by construction. |
| Budget key granularity | `intentOf` (`tool + target`) when a target ID exists; `tool` (`maxCompleted: 1`) when opaque | consecutive identical-args only (`repeatGuard`) | Use `repeatGuard` alone when side effects are idempotent and you only want runaway-loop protection. |

## Known failure modes

- **A gate function that throws crashes the run instead of denying.** Keep
  `before` and `check` total: return `deny("reason")` for policy violations and
  reserve thrown exceptions for harness bugs.
- **Negated clauses in text checks.** Naive regexes on outbound drafts flag
  truthful sentences like *"No refund of \$180 has been issued"*; check clause
  negation (`not`, `no`, `pending`, `requires manager`) as in `examples/refunds.ts`
  and `field/customer-ops/agents.ts` (`35b9b6b647a0`).
- **Stale facts in prompts or tool descriptions.** A stale sentence in a tool
  description or memory note can steer the model into breaking soft rules (`06c`);
  anchor facts to live state or enforce invariants in `before`.
- **Untrusted input in wide tools.** A `before` hook on recipient allowlists
  stops external emails, while scoping data access per tenant in the executor
  removes cross-tenant leakage in code (`06g`).

## Layers

Following `docs/dependency-layers.md`:

- **Owned:** the gated loop (`kit/anthropic/gated.ts`), `RuleSpec` compilation,
  `afterDeny` policy, turn-warning reminders, side-effect budgets, tracing, and
  transcript history.
- **Pinned:** `@anthropic-ai/sdk`, API version, and `MODEL` (`claude-haiku-5-5`).
- **Not used:** SDK tool runner, server-side sessions, or `terminate: true`
  hard aborts on recoverable budget denials.

## Built from

Built twice before promotion (`templates/CANDIDATES.md`):
1. `lessons/06-control/` (`gated.ts`, `a-gates.ts` through `g-untrusted.ts`) +
   `kit/anthropic/gated.ts`, extended with side-effect budget findings from
   [experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by) (`q-001`).
2. `field/customer-ops/agents.ts` (Layer 2 tenant-isolated, `RuleSpec`-gated
   specialist task agents).
