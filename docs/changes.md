# What changed

A weekly log for catching up on the lab. Agents add one entry a week, newest
first, and you read the newest one. The loop it reports on is described in
[ecosystem.md](ecosystem.md).

Each entry has four parts:

- **Queue:** hypotheses opened, run and dropped, with what each spent
  against its $10 budget, linked to its runs
- **Moved:** every guide recommendation or `docs/sources.md` status that
  changed, with the run and the diff behind it
- **Seams:** anything added to the seam log in `ecosystem.md`
- **Needs you:** decisions waiting on a person

An entry says what happened and links the evidence. It doesn't say whether a
change was good. That's the reader's call.

---

## 2026-12-01

The lab's first week. Master gained lessons 10 and 11, the customer-ops
harness and one watch experiment, about 19,500 lines in total. All of it ran
on Haiku 5.5, plus local `gemma4:e2b`.

- **Queue:** two items, logged after the fact because they ran before the
  queue existed ([queue.jsonl](queue.jsonl)). Neither wrote down an expected
  effect before it ran.
  - `q-001`, from the watch (openclaw PR `#210125`): limits on repeated side
    effects. About $0.05, 3 runs per cell
    ([experiments/02](../experiments/02-limit-repeated-actions-by/README.md)).
    Closed: guides changed.
  - `q-002`, from the field (customer-ops Slice 1): four ways to give three
    specialists a 346-term glossary. $0.095, 2 runs per scenario
    ([results](../field/customer-ops/README.md#slice-1-comparison-knowledge-scopes-346-term-glossary--stale-claims-compare-knowledgets)).
    Closed: guide changed.
- **Moved:** guides and source statuses, with the run behind each.
  - New [durability](guides/durability.md) guide (lesson 10, `28f3876`, 2
    live runs per arm): a delta log with periodic snapshots and `"sync"`
    writes, pauses at tool boundaries, lease epochs and an outbox for
    workers, and mid-run messages drained at a `tool_result` or `end_turn`.
  - New [code mode](guides/code-mode.md) guide (lesson 11, `6495c25`, 2 runs
    per cell): past 100 tools with multi-step joins, `search_tools` plus
    `execute_code` in an isolated `Worker`. Keep keys out of the sandbox, and
    gate state-changing calls against trusted records.
  - [Tool design](guides/tool-design.md) (`11a`): 120 tools still broke
    nothing. For a big catalog, disclose schemas behind a fixed tool list
    rather than changing `tools` each turn.
  - [Control](guides/control.md): a new section on capping repeated side
    effects (`q-001`, `09a2869`). `node:vm` with host functions isn't a
    sandbox, and credential-free proxies don't stop a confused deputy
    (`11b`–`c`).
  - [Recovery](guides/recovery.md): runs that outlive one request point to
    the durability guide (lesson 10), and a caller-side budget when an
    outside API can't dedupe (`q-001`).
  - [Vocabulary](guides/vocabulary.md): **the short answer changed**
    (`q-002`, `909d1e9`). It was "put the whole glossary in the prompt and
    cache it". Now that's for one agent role. With several specialist roles,
    the two retrieval designs cost about 31% less at the same pass rate (12
    runs per arm).
  - [Sources](sources.md): opencode's code mode is now "held on multi-step
    joins". Statuses were added or updated for tool deferral, idempotency,
    open-swe's outbox and steering, `djs`, `gondolin` and `psh`, and
    openclaw's entry covers PR `#210125`.
  - [Template candidates](../templates/CANDIDATES.md): lesson 10 extends the
    resumable agent, and `q-001` adds notes to the gated agent and
    orchestrator. Customer-ops is the second build of both, and moved
    `gated.ts`, `subagent.ts` and `glossary.ts` into the kit.
- **Structure:**
  - The draft spec [ecosystem.md](ecosystem.md). `CLAUDE.md` and the README
    now say the repo is a lab that agents run.
  - `docs/syllabus.md` became [lab.md](lab.md), with lessons 10 and 11, the
    customer-ops runs and `q-001` filed by category.
  - Field harnesses live in [`field/`](../field/), each with its code, plan
    and tests: `capstones/customer-ops/` moved there, and so did spygame's
    Player, Monitor and `play.ts` from `envs/spygame/`, which keeps the
    game's bridges and tools.
  - `experiments/` now belongs to the agents, and `npm run retire` refuses a
    folder that a guide or source still cites.
- **Seams:** four logged in [ecosystem.md](ecosystem.md#seam-log): evidence
  in a disposable folder, three formats for a thing to test, two layouts for
  a field harness, and a harness that changes itself outside the loop.
- **Decided 2026-12-02** ([ecosystem.md](ecosystem.md#decisions-for-you)):
  - Run sizes, and the model check. The keeper opened `q-003` to rerun the
    vocabulary guide's comparison at 10 runs per cell (180 runs, about
    $0.40, not run yet).
  - Fixes made in the field start two loops: a new version stamped on every
    trace, and a written-down claim the keeper can queue. Customer-ops now
    stamps its traces, and its
    [`versions.jsonl`](../field/customer-ops/versions.jsonl) has six lines
    written by hand. One says a lab-driven upgrade (from `q-002`) landed
    without its dev cases being rerun.
  - Customer-ops' measured runs (`run.ts --eval`, `compare-knowledge.ts`)
    refuse a version with no line in that log. Editing stays free. A kit or
    domain change made for something else is logged as `upstream`.
- **Needs you:** nothing waiting.
