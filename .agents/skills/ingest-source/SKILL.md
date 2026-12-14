---
name: ingest-source
description: >-
  Review outside harness repositories, papers, or posts first-hand, write
  tradeoff-led analysis notes in notes/, and log pinned claims in docs/sources.md.
  Use when the user asks to analyze external harness repos, work through the
  "Code to read" or "Leads, not read yet" lists, or ingest new outside sources.
---

# Ingesting Outside Sources & Harness Repos

Follow the evidence rules in `docs/sources.md` (*How to read it, and how to add to it*) and the tradeoff-map framing in `CLAUDE.md`.

## Steps

### 1. Branch & Prepare Inputs (Parent Only)
1. Fetch `origin/master` and create a dedicated branch (e.g. `sources/<topic>`) off `origin/master`, unless you are already on a dedicated branch or isolated worktree.
2. Check whether `docs/sources.md` already has an entry or `#anchor` for any target source (so existing anchors are never broken).
3. For Git repositories, shallow-clone each repo once into `/tmp/review-<name>` (`git clone --depth 1 ...`) and record its exact `HEAD` commit SHA and commit date.
   - *Why in the parent:* Built-in `research` subagents run in a read-only, no-network sandbox. Cloning into `/tmp/` first lets them read real source files and tests without network errors.
4. For talks, podcasts, or multi-speaker videos (e.g. YouTube):
   - Extract the full verbatim `[MM:SS]` caption track into `/tmp/posts/<slug>-transcript.txt` first (for YouTube, `yt-dlp --write-auto-sub` or POSTing to `youtubei/v1/player` with the `ANDROID` Innertube client avoids `0`-byte responses from cookie-bound web `captionTracks` URLs; sample slide keyframes only when chart/table numbers aren't read aloud).
   - Split multi-speaker sessions by each segment's **strongest primary artifact** rather than logging the video as one uniform secondhand entry: clone and read open-source repos/papers uncovered in the transcript (`notes/<repo>-harness.md`), append net-new oral details as a timestamped delta when an entry already exists, and cross-check live talk claims against current `HEAD` code.

### 2. Read First-Hand (Parallel Readers for Multi-Repo Batches)
- **1 repo or post:** Read the source directly (code, tests, and docs—not just `README.md`).
- **2–4 repos:** Launch parallel `research` subagents via `invoke_subagent` (one repo per subagent, inheriting the workspace).
- **5+ uniform repos/rows:** Use `run_workflow` with `parallel(...)` and a strict JSON output schema.
- *(Skip `/teamwork` for independent read-only sweeps; reserve it for coupled write workstreams.)*

Require every reader to return:
1. Pinned commit SHA (or exact fetch date for web pages) and **verbatim quotes with relative `path:line` citations**.
2. A **Tradeoffs Summary** table (`Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson`).
3. Architecture, concrete mechanisms, benchmarks/test coverage, and verified limitations/edge cases.
4. **How it expands the tradeoff map** relative to `docs/guides/` and `lessons/`—framed neutrally as options with tradeoffs (when each option fits), not winners/losers.
5. Related repos, papers, or tools referenced inside the codebase.

### 3. Write Notes (Single Writer, Tradeoffs First)
For each deep repo analysis, write `notes/<repo>-harness.md`:
- Record the pinned commit SHA and date read at the top.
- **Lead immediately with `## Tradeoffs Summary (Through the Lens of Harness Lab)`** before architecture details.
- Use relative links (`../docs/...`, `../lessons/...`) inside repo markdown files.
- Frame differences as additional options with tradeoffs rather than declaring approaches "refuted" or "reversed".

### 4. Update `docs/sources.jsonl` & Render `docs/sources.md` (Single Writer Only)
- Never let parallel workers edit `docs/sources.jsonl` or `docs/sources.md`; merge all updates in the parent.
- **`docs/sources.jsonl` is the single source of truth** (never hand-edit `docs/sources.md`). Append compact JSON lines:
  - Source card: `{"kind":"source","id":"src-NNN","section":"<Category>","heading":"<Name>","summary":"<1–3 sentences linking ../notes/<repo>-harness.md, pinned commit/date, no file:line refs>"}`
  - Claim row(s): `{"kind":"claim","id":"sc-NNN","claim":"...","from":"[Name](#anchor)","evidence":"measured|described|secondhand|argued","where_to_test":"...","status":"untested"}`
- Run `npm run sources -- render && npm run sources -- check` to regenerate the compact `docs/sources.md` index.
- Follow every `docs/sources.md` convention:
  - Follow secondhand summaries back to the primary source; record fetch date or commit SHA.
  - **Keep `file:line` references out of `docs/sources.jsonl` / `docs/sources.md` (`W4`):** put `path:line` code-walkthrough citations inside `notes/<repo>-harness.md` and name only mechanisms/symbols in `docs/sources.jsonl`.
  - Preserve existing `###` headings (`heading` field) so `#anchor` links never break.
  - If a source introduces a concrete experiment for an upcoming lesson, add it as an open item marked `*(from sources)*` under its category in `docs/lab.md`, or in the harness's plan (`field/<name>/PLAN.md`) when it's tied to one field harness.

### 5. Spot-Check & Verify
1. Spot-check at least one key `path:line` quote per subagent report directly against `/tmp/review-<name>` with `read_file`.
2. Verify relative markdown links and `#anchor` slugs on every touched markdown file using the bundled helper script:
   ```bash
   node .agents/skills/ingest-source/scripts/check-links.mjs notes/<repo>-harness.md docs/sources.md
   ```
3. Run the repository walls (`npm run walls`, or `node --test scripts/walls/walls.test.ts` directly in worktrees without `node_modules`—it uses only Node built-ins and enforces `W4`, `retire-guard`, and README/guide walls).
4. Run `git status -s --branch` and `git diff --stat`. Run the full `npm test` suite if `.ts` files changed.

### 6. Closing a Watch Handoff Packet (When Triggered from `scratch/handoffs/`)
If this review came from a watch Handoff Packet (`scratch/handoffs/<repo>-<range>.md`):
1. Update `watch/memory/<repo>.md` (Evolution Log, Filter & Signal Lessons, Open Questions) and `watch/patterns.md` if a cross-repo pattern shifted.
2. Record each finding's disposition so settled items don't re-surface on the next watch run:
   ```bash
   npm run watch:record -- --repo <name> --id <finding-id> --outcome <integrated|experimented|deferred|noise> --note "<1-line summary>" [--pattern <slug>] [--artifact <path>]
   ```
