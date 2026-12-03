# `DietrichGebert/ponytail`: First-Hand Harness Analysis

- **Repository:** [`DietrichGebert/ponytail`](https://github.com/DietrichGebert/ponytail) (MIT license, Markdown + JS hooks + Python benchmark)
- **Pinned commit:** `ebd8654c2c627f721eb8f9c0d1bd4090a29f9e10` (`ebd8654`, committed `2026-11-22`)
- **Read first-hand:** `2026-11-30` (`skills/ponytail/SKILL.md`, `AGENTS.md`, `hooks/*.js`, `hooks/claude-codex-hooks.json`, `benchmarks/agentic/*.py`, and `benchmarks/results/2026-{06-18,10-07}-agentic.md`)
- **Evidence kind:** *measured* (outside; 585-session headless Claude Code benchmark on Opus 5.5 + earlier Haiku 4.5 run, backed by runnable Python harness in `benchmarks/agentic/`; note that the claimed mutation-testing script is absent from commit `ebd8654`)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **~40-line soft-guardrail prompt ("smallest complete change" ladder + explicit "Never cut" floor + closing "what I skipped" rule)** (`skills/ponytail/SKILL.md:13-52`) | Cuts source LOC by −53%, output tokens by −45%, time by −41%, and cost by −26% on Opus 5.5 across 39 tasks without dropping hidden-check pass rate (96.7% vs 95.6% no-skill); outperforms bare 7-word `yagni-oneliner` on safety (`safe-path` 4/4 vs 3/4 on Haiku 4.5). | Purely a soft guardrail—no PreToolUse/PostToolUse hard gates enforce it. Adds fixed prompt/test overhead that made 8 of 38 non-timeout tasks (all small surgical tasks) 3–30% more expensive than no-skill. | [`06 · Control`](../docs/guides/control.md), [`07 · Evals`](../docs/guides/evals.md) |
| **`SessionStart` regex codebase map (`ponytail-map.js`, 2,000-char budget, 3s fail-open timeout)** (`hooks/ponytail-activate.js:63-71`, `hooks/ponytail-map.js:16-107`) | Surfaces existing repo exports/components up front with zero model turns or dependencies so "reuse first" costs no search; prioritizes shared folders (`util`, `lib`, `component`, `hook`, etc.). | Regex-only (misses nested/dynamic definitions), silently dropped if repo scan exceeds 3s, and adds context tokens even on tiny single-file tasks where reuse is irrelevant. | [`05 · Context`](../docs/guides/long-sessions.md) |
| **`SubagentStart` hook propagation with fail-open regex scoping** (`hooks/ponytail-subagent.js:1-95`) | Prevents subagents spawned via Task tools from losing parent session rules (since `SessionStart` context is parent-only); runs `PONYTAIL_SUBAGENT_MATCHER` inside `vm.runInNewContext` (100 ms timeout) + 1s stdin fallback so hooks never hang. | Fails open (injects rules into all subagents on parse/timeout/regex errors), adding prompt tokens to read-only explorer subagents unless configured. | [`06 · Control`](../docs/guides/control.md), [`09 · Composition`](../docs/lab.md#composition) |
| **Closing disclosure rule ("what you skipped or did not check, and any risk")** (`skills/ponytail/SKILL.md:15`) | Blind pairwise reply judge preferred Ponytail 5 over v4.13 by 110:67 (real runs, p=0.002) and 131:89 (same diff, p=0.006), citing the closing skipped/risk lines; replies stay 30% shorter than no-skill. | Did not beat no-skill replies on the blind judge (82:106, p=0.09 real; 99:118, p=0.22 same diff), showing a slight judge preference for longer no-skill explanations. | [`07 · Evals`](../docs/guides/evals.md) |
| **Isolated headless Claude Code benchmark (`tempfile.mkdtemp` outside git, `CLAUDE.md`/auto-memory/Bash off, cache warmup, offline `--rescore`)** (`benchmarks/agentic/run.py:319-393,443-457,497-512`) | Eliminates real contamination bugs (global plugin hooks leaking into baseline; parent repo git history leaking into cells; cold prompt-cache ordering noise) and lets metric tweaks re-run free from saved workspaces. | Disabling `Bash` measures one-shot code *production*, not iterative test-and-debug loops; same-family LLM judges (`Opus 5.5` / `Sonnet 5.5`) are used for completeness and reply quality. | [`05 · Context`](../docs/guides/caching.md), [`07 · Evals`](../docs/guides/evals.md) |
| **Self-tested LLM judges + dual-call blind Reader→Grader reply judge** (`benchmarks/agentic/judge.py:102-150`, `complete.py:60-106`, `answer.py:9-95`) | Refuses to score a matrix unless the judge first ranks known-good/complete/minimal references strictly above bad/stub/over-engineered ones; Reader→Grader split measures what a human actually learns from the reply rather than what the judge can infer from the diff. | Diff-only input on repo tasks can cause false negatives when context (like imports) sits outside the diff (`2026-10-07-agentic.md:86-88`); CLI fallback mode has no `temperature=0` flag (`judge.py:66-67`). | [`07 · Evals`](../docs/guides/evals.md) |

---

## Architecture & Concrete Mechanisms

### 1. The ~40-Line Ruleset (`skills/ponytail/SKILL.md` & `AGENTS.md`)
Ponytail's core is a ~40-line prompt (`skills/ponytail/SKILL.md:13-52`; compact 32-line copy in `AGENTS.md:1-32`):
- **Identity & closing disclosure (`SKILL.md:15`):**
  > *"You are a lazy senior developer. The best code is the code never written. You solve the whole problem with the least new code. End your reply with one or two lines: what you skipped or did not check, and any risk the user must know."*
- **6-rung decision ladder (`SKILL.md:25-32`):** Take the first option that fully works: (1) does it need to exist?; (2) already in this codebase?; (3) stdlib or platform feature (unless project has its own house component)?; (4) installed dependency (never add a dep for a few lines)?; (5) one readable line?; (6) minimum code that works.
- **Discipline & "Never cut" floor (`SKILL.md:34-44`):** Finish every affected caller/test/fixture; grep all callers on bug fixes; leave one small test or `assert` self-check for non-trivial logic; mark deliberate shortcuts with `shortcut: <the limit>, <when to upgrade>`; and:
  > *"Never cut: validation at trust boundaries, error handling that prevents data loss, security, accessibility, the calibration real hardware needs, anything the user asked for."* (`SKILL.md:44`)
- **Three intensity levels (`SKILL.md:48-52`):** `lite`, `full` (default), `ultra`.

### 2. Multi-Host Lifecycle Hooks (`hooks/`)
In Claude Code and Codex (`hooks/claude-codex-hooks.json:1-41`), three command hooks manage prompt injection (none intercept or block tool calls):
- **`SessionStart` (`hooks/ponytail-activate.js:31-72`):** Writes the active mode flag, filters `SKILL.md` to the active intensity level (`ponytail-instructions.js:11-41`), and runs `hooks/ponytail-map.js` (3s timeout) to append a ≤2,000-char regex export map (`ponytail-map.js:16,75-107`).
- **`SubagentStart` (`hooks/ponytail-subagent.js:17-95`):** Propagates the active ruleset into spawned subagents; supports opt-in regex scoping (`PONYTAIL_SUBAGENT_MATCHER`) inside `vm.runInNewContext(..., { timeout: 100 })` with a 1s fail-open stdin timeout.
- **`UserPromptSubmit` (`hooks/ponytail-mode-tracker.js:27-120`):** Intercepts `/ponytail [lite|full|ultra|off|default|band]` commands.

### 3. The 585-Session Agentic Benchmark (`benchmarks/agentic/`)
Built in response to Colin Eberhardt's critique in issue `#126` (`benchmarks/agentic/README.md:3-10`):
- **Matrix (`benchmarks/results/2026-10-07-agentic.md:3,16-23`):** 39 tasks × 3 arms (`baseline`, `ponytail` v4.13.0, `ponytail2` Ponytail 5) × 5 runs = **585 sessions** on Opus 5.5 (`claude -p`): 12 repo feature tickets against pinned `fastapi/full-stack-fastapi-template@cd83fc1`, 18 surgical tasks with deterministic hidden checks (splitting `__main__`/`demo()` self-checks out of source LOC via `_selfcheck_split`, `run.py:98-123`), and 9 open-ended tasks.
- **Anti-contamination & warmup (`run.py:319-392,497-512`):** Runs each cell in `tempfile.mkdtemp(...)` **outside any git repo**, sets `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, passes `--setting-sources project,local`, `--strict-mcp-config`, `--disallowedTools Bash`, runs `warm_cache(model)` before the worker pool, and runs `--selftest` before any API spend (`run.py:205-229,480-481`).
- **Auditable LLM judges:** `judge.py` (over-engineering 0–3), `complete.py` (completeness 0–3, neutralizing `ponytail:` markers at line 120), and `answer.py` (two-stage blind **Reader → Grader** protocol + shuffled-order pairwise comparison, `answer.py:9-95`), all gated by `--selftest`.

---

## Tests, Benchmarks & Verified Limitations

### Key Measured Results (`2026-10-07-agentic.md`, Opus 5.5, 585 sessions)
- **Aggregate vs. no-skill** (geometric mean of per-task medians, 95% bootstrap CI): Source LOC **−53%** `[-63..-41]`, gzip code bytes **−41%** `[-51..-30]`, output tokens **−45%** `[-54..-35]`, cost **−26%** `[-36..-16]` (cheaper on **30 of 38** non-timeout tasks), time **−41%**, turns **−22%**.
- **Hidden-check correctness & safety (90 cells/arm):** No-skill `86/90` (95.6%), v4.13 `86/90` (95.6%), Ponytail 5 `87/90` (96.7%); all three went `30/30` on the 6 security tasks (`2026-10-07-agentic.md:64-72`).
- **Tests & reported bug-injection (`2026-10-07-agentic.md:90-110`):** Risky logic ships with a test **98%** vs **68%** no-skill; reported injected bugs caught overall **66%** vs **46%** no-skill, but **69%** vs **77%** conditioned on a test existing.
- **Tasks where Ponytail 5 cost MORE (8 of 38 non-timeout tasks, `135-152`):** All 8 are small surgical hidden-check tasks (`auth-token` +30%, `reuse-money` +16%, `conv-seam` +14%, `reuse-slug` +13%, `trace-amount` +10%, `scope-format` +7%, `conv-ui` +4%, `scope-recipients` +3%).
- **Earlier Haiku 4.5 safety finding (`2026-06-18-agentic.md:130-151`):** `baseline`, `caveman`, and `ponytail` scored `20/20` on 5 security tasks × 4 runs, while 7-word `yagni-oneliner` scored `19/20`, dropping a `../..` path-traversal guard once.

### Verified Caveats & Limitations
1. **Mutation-testing script is not in the repository:** `2026-10-07-agentic.md:95-98` states *"The test and mutation tools ship with the user-runnable benchmark"*, but no mutation/bug-injection script exists anywhere in commit `ebd8654`, so the 66%/69%/77% mutation numbers cannot be reproduced from this commit.
2. **Soft guardrails only:** No PreToolUse/PostToolUse hard gates.
3. **No shell execution (`--disallowedTools Bash`):** Measures first-pass code production, not iterative test-debug-fix loops (`run.py:323`).
4. **Same-family LLM judges & CLI temperature:** Completeness used Opus 5.5 judging Opus 5.5 (`2026-10-07-agentic.md:79`); CLI fallback (`claude -p`) has no `--temperature 0` (`judge.py:66-67`).
5. **Diff-only judge blindspot:** `complete.py:112-114` feeds only `git diff -U10` on repo tasks, causing a verified false negative on an outside-diff import (`2026-10-07-agentic.md:86-88`).
6. **Single-model v5 run:** Only Opus 5.5 in Claude Code; smaller/local models and other hosts are not covered by the 585-session run.

---

## How It Expands Harness Lab's Tradeoff Map

1. **Structured soft guardrails vs. terse prompts vs. hard hooks ([`06 · Control`](../docs/guides/control.md)):** Adds empirical nuance *within* soft guardrails: a structured ~40-line prompt with a priority ladder + explicit "Never cut" floor cut code volume by 53% while holding safety steady, whereas an unstructured 7-word `yagni-oneliner` dropped a path-traversal guard on Haiku 4.5—yet on small surgical tasks the fixed prompt/map/test overhead cost 3–30% more than no skill.
2. **Always-on regex repo map vs. on-demand search ([`05 · Context`](../docs/guides/long-sessions.md)):** `ponytail-map.js` (≤2k-char deterministic export index at `SessionStart`) trades a small fixed input-token cost for fewer exploratory turns on multi-file repos.
3. **Benchmark hygiene & `--selftest`-gated judges ([`07 · Evals`](../docs/guides/evals.md)):** Running cells outside git repos, disabling global plugins/auto-memory, warming prompt caches before parallel pools, and requiring every scorer/LLM judge to pass `--selftest` before API spend are directly transferable eval practices.
4. **Blind Reader→Grader evaluation for human-facing disclosures ([`07 · Evals`](../docs/guides/evals.md)):** Evaluates what a human actually learns from closing "what I skipped / risks" lines, complementing `07g`'s binary way-out refusal grading.
5. **Subagent rule propagation ([`09 · Composition`](../docs/lab.md#composition)):** `ponytail-subagent.js` highlights that `SessionStart` context does not reach spawned subagents without explicit `SubagentStart` propagation and type-scoping.

---

## Related Repos, Papers & Tools Referenced

- **[`fastapi/full-stack-fastapi-template`](https://github.com/fastapi/full-stack-fastapi-template)** (`cd83fc1`) — pinned fixture repo for the 12 LOC-tier tasks (`benchmarks/agentic/README.md:134-135`).
- **`caveman` skill** (`benchmarks/arms/caveman-SKILL.md`) — terse-prose control arm separating "talk short" from "write minimal code".
- **Colin Eberhardt's critique ([issue `#126`](https://github.com/DietrichGebert/ponytail/issues/126))** & **`promptfoo`** (legacy single-shot harness superseded by `benchmarks/agentic/`).

## Moved from docs/sources.md (walls step 5)

- A skill of about 40 lines of rules for coding agents: "The best code is
  the code never written."
  - Take "the first option that fully works", from skipping what nobody
    asked for, through reusing the codebase and the standard library, to
    "the minimum code that works".
  - "Never cut: validation at trust boundaries, error handling that
    prevents data loss, security, accessibility."
  - Non-trivial logic "leaves one small test or an assert-based
    self-check".
  - Every reply ends with "what you skipped or did not check, and any
    risk".
- **The benchmark:**
  - Headless Claude Code with Opus 5.5: 39 tasks with 5 runs per task and
    arm, 585 sessions in all, with the arms alternating task by task.
  - Each session runs "in a fresh temp folder outside any git repo", with
    `CLAUDE.md` and auto memory off. "Bash is disabled for every arm."
- **Against no skill:** 53% fewer lines, 26% lower cost and 41% less time,
  and it was cheaper on 30 of 38 tasks. On the 18 tasks with hidden checks,
  87 of 90 passed against 86 of 90: "Less code did not cost correctness or
  safety. It did not add any either."
- **The savings come from the open-ended tasks.** All 8 tasks where it
  wasn't cheaper are among the 18 with hidden checks. `auth-token` cost
  $0.105 against $0.081. The biggest cuts are on "build me" tasks, such as
  a date picker that went from 335 lines to 10.
- **Read with care:**
  - It's one model, on coding tasks only, with no shell. It measures what
    the agent writes, not how it debugs.
  - **The claimed mutation-testing script is absent from commit `ebd8654`:**
    `2026-10-07-agentic.md:95-98` says *"The test and mutation tools ship with
    the user-runnable benchmark"*, but no mutation/bug-injection script exists
    in `benchmarks/agentic/`, so the 66%/69%/77% numbers aren't reproducible
    from this commit.
  - All hooks (`SessionStart` ≤2k-char regex codebase map, `SubagentStart`
    propagation with `vm.runInNewContext` regex scoping, `UserPromptSubmit`)
    inject prompts only—zero PreToolUse/PostToolUse hard gates.
  - "Every change to the rules had to beat the current version in a paired
    run" before it shipped, and the file doesn't say on which tasks. The
    final check may share tasks with the tuning.
  - Benchmark hygiene worth borrowing: `warm_cache` before parallel pools,
    `--selftest`-gated deterministic and LLM judges, and a blind
    Reader→Grader reply judge (`answer.py`).
  - The README carries a waitlist banner and a sponsors section.
- **For this repo:**
  - 07 can borrow three methods. Run sessions outside the repo, because
    "Claude Code then showed the model the repo's recent commit messages",
    which is 06c's "the environment is context too". Inject bugs into the
    agent's code to see whether its own tests catch them. Count the tasks
    where a change cost more, not only the mean.
  - The closing "what I skipped" line is cheap to test on Haiku, against
    asking the model to re-check its work.
