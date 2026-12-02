---
name: run-lesson
description: >-
  Run a Harness Lab lesson end-to-end in a /teamwork swarm: isolated share
  worktree, offline scaffold + fake tests, bounded live runs, README/guides
  updates, fresh-context skeptical trace audit, and feature-branch PR.
---

# Running a Lesson End-to-End (`/teamwork`)

Follow `AGENTS.md` (erasable TS, Node 26 `./run`, `npm run check`, offline-only `npm test`, neutral tradeoff framing) and `docs/lab.md`.

## Phases

### 1. Isolated Branch & Offline Foundations (`syllabus-NN`, `workspace: "share"`)
1. Create a dedicated branch `lesson-NN` off `origin/master`.
2. Inspect `docs/lab.md`, `kit/`, and prior lessons; build the offline scaffold, any graduated `kit/` code (respecting `kit/kit.test.ts` neutrality rules), and fake-model unit tests.
3. Verify `npm run check` (0 errors) and `npm test` (100% offline, all passing).
4. If running parallel to source ingestion, leave `docs/sources.md` and `docs/lab.md` untouched until source PRs land.

### 2. Bounded Live Runs
1. Run each lesson script (`a-*.ts`, `b-*.ts`, …) with bounded trial counts so runs finish cleanly and record raw JSONL traces under `traces/raw/`.
2. Record measured tables, timings, and failure modes in `lessons/NN-name/README.md` with honest small-`n` caveats.

### 3. Guides & Roadmap Wrap-Up
1. Check off the lesson in `README.md`.
2. Add or update `docs/guides/*.md` (`*Updated after NN:*` where evidence shifts or refines a recommendation), linking directly to `lessons/NN-name/README.md`.
3. Verify links with `node .agents/skills/ingest-source/scripts/check-links.mjs`.

### 4. Fresh-Context Skeptical Audit (`reviewer`, `workspace: "inherit"`, read-only)
1. Spawn a fresh read-only `reviewer` worker to audit `origin/master..lesson-NN` **and the raw JSONL traces** in `syllabus-NN`'s worktree.
2. Require the reviewer to try to disprove claims: check every reported pass rate, timing, and quote against raw traces, check grader logic for false passes/fails, check `n`-size caveats, neutral tradeoff phrasing, and `AGENTS.md` code conventions.
3. Have `syllabus-NN` fix all blocking (and worthwhile non-blocking) findings, rebase onto `master` if needed, update tested rows in `docs/sources.md` (ending with `*Revisit when*`, preserving all `#anchor`s) and set the lesson's status to `run` in `docs/lab.md`'s lesson index, moving its items from Open to Run in each category it touched.

### 5. Push & Open PR
1. Re-verify `check-links.mjs` (0 errors), `npm run check`, and `npm test`.
2. Push `lesson-NN` (never `master`) and open a PR against `master`.
3. Retire swarm workers once the branch is pushed.
