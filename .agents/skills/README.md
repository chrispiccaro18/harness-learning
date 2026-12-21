# skills

Repeatable workflows for agents working in this repo (`.agents/skills/<name>/SKILL.md`).

Same bar as `kit/`: a skill only earns its place once the workflow has been done by hand, repeated across lessons, and has enough step-by-step detail that putting it in `CLAUDE.md` would bloat the ~100-line map. And if a check has one right answer that code can verify (Threads 2 & 4), make it a `*.test.ts` file under `npm test` instead of a skill.

## Active skills

| skill | file | when to use |
|---|---|---|
| **`author-sweep`** | [author-sweep/SKILL.md](author-sweep/SKILL.md) | Author a new cloud sweep script (`scripts/sweeps/compare-<slug>.ts`), fake-model tests, and `CLOUD_SWEEP_SCRIPTS` `claims: ["sc-NNN"]` entry with anti-ceiling checks and skeptical review. |
| **`ingest-source`** | [ingest-source/SKILL.md](ingest-source/SKILL.md) | Review outside harness repos, papers, or posts first-hand, write Tradeoffs-first notes in `notes/`, and update `docs/sources.md`. |
| **`queue-keeper`** | [queue-keeper/SKILL.md](queue-keeper/SKILL.md) | Single-writer Harness Lab queue keeper (`docs/queue.jsonl` and `docs/changes.md`): triage, pre-register, ingest receipts, and close `q-NNN` items. |
| **`run-lesson`** | [run-lesson/SKILL.md](run-lesson/SKILL.md) | Run a Harness Lab lesson end-to-end in an isolated worktree with offline tests, bounded live runs, and skeptical trace audit. |
| **`synthesize-findings`** | [synthesize-findings/SKILL.md](synthesize-findings/SKILL.md) | Review closed `q-NNN` sweeps and propagate validated findings into `docs/guides/*.md`, `scripts/builder/cards.ts`, `docs/lab.md`, and `field/*/DECISIONS.md`. |

## Ready to write (already repeated across Lessons 01–06)

### 1. `record-findings` — Propagating run results across docs

- **When to use:** A lesson script or experiment run finishes testing a question or a claim from `docs/sources.md`.
- **What it keeps in sync:**
  1. **Lesson `README.md`**: record the run table, batch size (`--runs N`), cost, and what the transcripts showed; cite the source if the question came from one.
  2. **`docs/sources.md`**: move the claim's status (`held`, `partly`, `didn't hold`), link the lesson section, preserve the previous result beside the new one if a rerun reopened it, and end with **`*Revisit when*`** (the condition that would reopen the claim, e.g. a weaker/stronger model in 08 or a longer session in Phase 2).
  3. **`docs/guides/`**: create or update the decision file using the standard shape (*short answer, options table with when to use / avoid, what to do if cost doesn't matter, rules that hold either way, evidence links*). Guides cite our runs, never the outside source. When a rerun changes a recommendation, say what changed and why.
  4. **`README.md` & `docs/lab.md`**: update the lesson checkboxes and the lesson index, and move what ran from Open to Run in each category it touched.

### 2. `new-lesson` — Building and checking a reference lesson (`lessons/NN-name/`)

- **When to use:** Starting or finishing a reference lesson in `lessons/`.
- **What it checks:**
  - Small, self-contained scripts (`a-*.ts`, `b-*.ts`, …) that hand-write the mechanism before showing any SDK helper, use erasable TypeScript syntax, default to `process.env.MODEL ?? "claude-haiku-5-5"`, and support `--runs` / `--quiet` where sweeps make sense.
  - Fake-model tests (`*.test.ts` using `scripted` / `replay` from `kit/anthropic/fakes.ts`) that never call the live API, verified with `npm run check` and `npm test`.
  - Lesson `README.md` sections: concept diagram/overview, file table, runnable commands, `What we found`, `Try`, `Break it`, `Persist vs. iterate`, and `Journal prompts`.
  - **Graduation check:** did any code get written a second time and earn promotion to `kit/`, `envs/`, or `templates/` (per `templates/CANDIDATES.md`)?

## Still waiting to graduate

- **`analyze-traces` — Error analysis and tool-mining over `traces/raw/*.jsonl`**
  - **Waits on:** Lesson `07 · Traces & evals`.
  - **What it will cover:**
    1. Husain & Shankar's error-analysis loop: inspect the first failure in each trace, group notes into a failure taxonomy, count frequencies, and only then write graders for the categories that matter.
    2. Mining traces for repeated command sequences (like `04c`'s `grep | xargs | uniq`) and repeated corrections that should become deterministic tools, harness steps, or checks (Thread 2; reused in `09 · Composition`).
  - **Rule:** Do it by hand in 07 first; promote to a skill when 08 and 09 reuse it.

## Better as a test than a skill (Threads 2 & 4)

- **Docs & claims contract check (`docs/docs.test.ts`)**
  - Instead of a "doc-gardening" skill that relies on an agent remembering prose rules, add a `node:test` check (like `kit/kit.test.ts`) so `npm test` catches drift automatically:
    - Every relative markdown link and `#heading` anchor across `README.md`, `docs/**/*.md`, `templates/**/*.md`, and `lessons/*/README.md` resolves.
    - Every non-`untested` row in `docs/sources.md`'s summary table links to a local lesson run and includes `*Revisit when*`.
    - Every guide in `docs/guides/*.md` (other than `README.md`) links to at least one local lesson run.
