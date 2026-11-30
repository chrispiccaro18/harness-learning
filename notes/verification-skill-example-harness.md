# `poteto/verification-skill-example`: First-Hand Harness Analysis

- **Repository:** [`poteto/verification-skill-example`](https://github.com/poteto/verification-skill-example) (fictionalized companion sample to Lauren Tan's AI Engineer Code 2026 talk *"All Code Is Slop (Except Mine)"*)
- **Pinned commit:** `d5abe70d0d8c671672b6cef4069363f26c488feb` (`d5abe70`, committed `2026-07-30`, `Add fictional Atlas verification skill + feature map sample.`)
- **Read first-hand:** `2026-11-30` (all 37 files: `README.md`, `.cursor/skills/verify-atlas/SKILL.md`, `references/features/README.md`, `multi-surface-journeys.md`, and all 33 feature files under `references/features/*.md`)
- **Evidence kind:** *described* (outside, Lauren Tan / `@poteto`; fictionalized structural template with CLI driver `control-atlas.mjs` intentionally omitted; zero executable code, tests, or measurements)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Scoped feature map (~33 behavior files + index) instead of a wiki** (`README.md:18-25`) | Agent loads only the 1–2 files relevant to a change instead of rereading a whole corpus; shared conventions live once in `features/README.md` and cross-cutting flows live in `multi-surface-journeys.md`. | Requires PR-coupled maintenance ("Drift gets fixed in the same PR as the UI change", `README.md:25`); without a linter, small drifts already appear in this sample (`live-preview.md` vs. `features/README.md`). | [`05 · Context`](../docs/guides/long-sessions.md), [Phase 2](../docs/syllabus.md#phase-2-spygame-player) |
| **Uniform 4-H2 per-feature contract** (`SKILL.md:104`, `features/README.md:96-103`) | Every area answers the same four questions (`Sub-features`, `How to get to it (user POV)`, `Driving it with control-atlas`, `Gotchas`), so agents can drive without reading app source (`README.md:37`). | Enforced only by convention here (no schema/CI validator in the repo); behavior-level summaries can lag behind subtle UI state machines or feature-flag gating. | [`04 · Tool design`](../docs/guides/tool-design.md), [Phase 2](../docs/syllabus.md#phase-2-spygame-player) |
| **Explicit proof bar + anti-proxy rules** (`SKILL.md:82-92`, `features/README.md:19-27`) | Rejects "look, it opens" screenshots and internal handler shortcuts (`Do not invoke atlas.* through eval`, `SKILL.md:98`); requires end-state side-effect checks (DOM, clipboard, RPC/network, reload round-trip) and `doctor` freshness checks. | Slower and more complex to drive than invoking internal hooks; requires the app to expose stable ARIA labels and `data-component` / `data-action-id` / `data-message-*` attributes. | [`07 · Evals`](../docs/guides/evals.md), [Phase 2](../docs/syllabus.md#phase-2-spygame-player) |
| **Structured skip reporting for unreachable paths** (`features/README.md:26`, `multi-surface-journeys.md:29-32`) | Gives the verification agent a sanctioned way out when OS-native flows, entitlements, or driver gaps block a path, requiring it to name the blocker and cover the closest real path instead of faking coverage (e.g., not counting `upload-image` as OS drag). | Still relies on soft prompt compliance to resist substituting shortcuts; manual gaps accumulate unless tracked as driver backlog. | [`07 · Evals`](../docs/guides/evals.md) (`07g`), [Phase 2](../docs/syllabus.md#phase-2-spygame-player) |
| **Checkout-isolated CDP instances with hard refusal** (`SKILL.md:15-20`) | Prevents parallel verification agents in worktrees/checkouts from fighting over port `9222` or polluting the user's main auth/userdata; refuses connect/launch without `--checkout` (or explicit `--cdp`) when `.git` is a file. | Adds bootstrap/teardown overhead (`checkout-setup --watch`, `clone-userdata`, `cleanup --remove-checkout`) and assumes deterministic port/userdata derivation in the driver. | [`06 · Control`](../docs/guides/control.md), [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **`disable-model-invocation: true` on the skill** (`SKILL.md:4`) | Prevents the model from unpromptedly launching or driving a live desktop app with side effects during unrelated coding turns. | Shifts triggering burden onto the user or an explicit orchestrator/CI wrapper; cannot fire automatically as a passive guardrail. | [`06 · Control`](../docs/guides/control.md) |
| **Observable-state waits (`wait-settle`) over fixed sleeps** (`SKILL.md:96`, `live-replies.md:25-31`) | Handles non-deterministic streaming and async UI transitions without brittle `sleep` timers; pairs with explicit `data-tool-status` (`running` -> `done` / `error`) assertions. | Requires driver and app agreement on what "settled" means; transient UI like auto-dismissing toasts (`toasts.md:24`) or hover tooltips (`session-rows.md:32`) remain timing-sensitive. | [`04 · Tool design`](../docs/guides/tool-design.md), [Phase 2](../docs/syllabus.md#phase-2-spygame-player) |

---

## Architecture & Concrete Mechanisms

### 1. Progressive-Disclosure Layout & 4-H2 Contract
> "A wiki is great for humans. Agents pay for every token they reread. A skill + feature map is: **Scoped.** Open one feature file for the change under test, not the whole corpus. **Actionable.** Each file answers the same four questions: what exists, how a user reaches it, how to drive it with the harness, what usually lies." (`README.md:20-23`)

- `.cursor/skills/verify-atlas/SKILL.md`: Launch/checkout flow, 6-category `control-atlas.mjs` CDP command surface (`info`/`snapshot`/`screenshot`, navigation, interaction, `wait-settle`/perf, console/network streaming, `doctor`/`cleanup`), proof bar, and selector priority (ARIA & `data-*` before CSS classes; keyboard chords before coordinate clicks, `SKILL.md:95`).
- `.cursor/skills/verify-atlas/references/features/README.md`: Preconditions, proof/skip rules, regression sweep order, and index of 33 feature files (21–63 lines each; 1,120 lines total) plus `multi-surface-journeys.md` (concurrent multi-thread streaming isolation, optimistic thread ID reassignment, shortcut sweeps, drag-and-drop gaps).

### 2. Checkout Isolation, Proof Bar & Skip Contract
- **Worktree detection & refusal (`SKILL.md:15,20`):** `test -f .git && echo checkout` detects linked worktrees; `"From a checkout, a connect/launch command without --checkout (and without an explicit --cdp) is refused."`
- **Freshness gate (`SKILL.md:22,87`):** `"Run doctor first. A video against a stale bundle is not evidence."`
- **Anti-proxy proof bar (`SKILL.md:86,91,98`, `features/README.md:25`):** Drive through user-visible UI and normal backend plumbing; use `eval` only to inspect state *after* the user path ran (`Do not invoke atlas.* through eval`); corroborate side effects (DOM, clipboard, RPC/network, reload round-trip); mocks count only behind the real external dependency boundary.
- **Structured skip contract (`features/README.md:26`, `multi-surface-journeys.md:31-32`):** Name unreachable paths, state whether account/OS/entitlement/driver blocks them, cover the closest real path, and never count `upload-image` as OS drag coverage.

---

## Tests, Benchmarks & Verified Limitations

- **Zero executable code, tests, or benchmarks:** `control-atlas.mjs` is intentionally omitted (`README.md:12,39`).
- **No automated validation of the feature map:** Minor drift is already present in this static sample: `features/README.md:72` lists `*.preview.tsx` while `live-preview.md:3,13` documents `*.canvas.tsx`; `shared-sessions.md:7` has `shared shared sessions`; `README.md:37` says `~30 feature files` vs. 33 actual files.
- **Driver/OS boundary gaps:** CDP cannot faithfully verify OS file drops, native context menus, system-browser OAuth (`sign-in.md:28`), macOS menu-bar items (`workspace-chrome.md:27`), SSH passphrase modals (`remote-machines.md:26`), or VNC flows (`hosted-runtimes.md:28`).
- **Soft proof bar:** Aside from `--checkout` refusal and `doctor`, anti-proxy rules and honest skip reporting are prose instructions.

---

## How It Expands Harness Lab's Tradeoff Map

1. **Markdown behavior map vs. JSON `passes` checklist ([Phase 2](../docs/syllabus.md#phase-2-spygame-player)):** Adds a concrete second option beside Anthropic's JSON feature list: a scoped Markdown behavior directory (uniform 4-H2 per-surface files + `multi-surface-journeys.md` + `Gotchas`). JSON excels at automated status tracking and schema checks; Markdown excels at preconditions, selector traps, and progressive disclosure (1–2 files loaded per task); a hybrid keeps screen/action IDs in JSON/tests while keeping driving gotchas in scoped Markdown.
2. **Anti-proxy proof bar & mock boundaries ([`07 · Evals`](../docs/guides/evals.md), [Phase 2](../docs/syllabus.md#phase-2-spygame-player)):** Separates *driving* (through the user surface) from *corroborating* (inspecting state/logs afterward) and defines where mocks invalidate verification.
3. **Sanctioned way out applied to runtime verification ([`07 · Evals`](../docs/guides/evals.md)):** Extends `07g` from unanswerable queries to blocked test paths via `name path + blocker category + closest real path`.
4. **Hard checkout isolation (`--checkout` refusal) ([`06 · Control`](../docs/guides/control.md), [`09 · Composition`](../docs/syllabus.md#09--composition)):** Concrete pattern for preventing parallel worktree agents from colliding on shared runtime ports and auth state.

---

## Related Repos, Papers & Tools Referenced

- Companion sample to Lauren Tan's (`@poteto`) AI Engineer Code 2026 talk [*"All Code Is Slop (Except Mine)"*](../docs/sources.md#lauren-tan-poteto-all-code-is-slop-except-mine).
- Targets Cursor project-local skills (`.cursor/skills/<name>/SKILL.md` with `disable-model-invocation: true`) and Chrome DevTools Protocol (CDP).
