# `envs/repo-ops/`: realistic multi-file coding & workspace domain

A pure, SDK-free domain for testing multi-step coding harnesses where `envs/desk/` has saturated (`07b`).

## What's inside

- **`world.ts`**: Seeds a realistic 10-file JS micro-repo (`ledger-kit`) into a disposable temp directory, defines 6 `dev` + 3 `held_out` tasks (`REPO_TASKS`) with deliberate traps (cross-file rounding drift, stale `LEGACY_NOTES.md`, partial rename collision between `scheduler` and `ledger`, idempotency conflict race, unsolvable Stripe webhook task, and coordinated multi-file config edits), and grades edits by running deterministic Node verifiers.
- **`tools.ts`**: Exposes separate `REPO_READ_TOOLS` (`list_files`, `read_file`, `search_code`, `run_smoke_tests`, `changed_files`) and `REPO_WRITE_TOOLS` (`edit_file`, `write_file`) plus `createRepoExecutor` with optional `readOnly` and `protectedPaths` guards.

## Open lab questions this domain unlocks

- **Plan mode vs. direct edit** (`REPO_READ_TOOLS` first phase vs. `REPO_ALL_TOOLS` up front).
- **Parallel writers vs. readers-writer** (`ro-06-parallel-conflict-pair` touching shared `src/config.mjs` and `src/api.mjs`).
- **Cross-provider patch/edit reliability** (Claude vs. OpenAI `kit/openai/` vs. local Ollama).
- **Incremental diff review & between-sessions eval gates** (`dev` vs. `held_out` split in `evals/repo-ops.jsonl`).
