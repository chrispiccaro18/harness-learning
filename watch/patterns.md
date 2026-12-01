# Cross-Repo Harness Patterns

> Longitudinal map of recurring and diverging harness mechanisms observed across watched repos. Framed as options with tradeoffs (never winners/losers). Triage reads the pattern index here to spot when a second repo adopts or diverges from a pattern we already track.

## Pattern Index

### `background-pre-compaction`
- **Mechanism:** Summarize older turns in the background before the context window fills, holding the summary until compaction is actually needed so the prompt cache isn't invalidated early.
- **Seen in:** `anomalyco/opencode` (`1a5b380`, `packages/core/src/session/`), `openai/codex` (`1ba4c7b`, speculative remote `async_compaction` in `codex-rs/core/src/async_compaction.rs`, trading discarded-request token billing for hidden tail latency).
- **Contrasting options:** Cache-TTL frozen in-memory tool-result projection (`openclaw/openclaw` `198cb20d`, waiting for the 5m cache TTL to expire before pruning once and freezing projected keys), eager tool-result clearing (Harness Lab `05d`), keyed state patches (`StateCompact`), staged age-based compaction (`Claude Code`).
- **Docs link:** `docs/sources.md#opencode`, `notes/openclaw-harness.md`, `notes/codex-harness.md`, `lessons/05-context/`.

### `tool-output-file-spill`
- **Mechanism:** Write large tool outputs to a file on disk and return only a preview + file path (`fullOutputPath`) to the model.
- **Seen in:** `anomalyco/opencode` (`1a5b380`, 2K lines / 50KB threshold; renamed to `fullOutputPath` in `#67421`).
- **Contrasting options:** In-context shaping/truncation (`04d`), middle truncation (`antigravity`), code-mode filtering before context entry.
- **Docs link:** `docs/sources.md#opencode`.

### `permission-layer-precedence`
- **Mechanism:** Combining default, project, user, and runtime permission rules into one verdict.
- **Seen in:** `anomalyco/opencode` (last-match-wins within layer, approvals only settle `ask`), `google-gemini/gemini-cli` (numeric tier-banded priority, first-match-wins), `openclaw/openclaw` (`198cb20d`, 8-layer tool policy pipeline with glob-intersection symbols + monotonic `minSecurity`/`maxAsk` sub-worker floors + two-phase approval registration), and `openai/codex` (`1ba4c7b`, OS-sandbox-first + Starlark `execpolicy` with inline `match`/`not_match` tests + `GuardianSubagent` LLM risk triage on sandbox denial).
- **Docs link:** `docs/sources.md#opencode`, `docs/sources.md#google-gemini-cli`, `notes/openclaw-harness.md`, `notes/codex-harness.md`.

### `codemode-tool-compression`
- **Mechanism:** Hide a large tool catalog behind a single `execute` tool where the model writes short code calling typed tools, plus a catalog search/filter (skipping oversized tools).
- **Seen in:** `anomalyco/opencode` (`packages/codemode/src/`, `packages/core/src/codemode/`), `openai/codex` (`1ba4c7b`, V8 JS/TS `codex-rs/code-mode*` worker over gRPC alongside in-process BM25 `tool_search`).
- **Contrasting options:** Up-front full tool list with prompt caching (`07h`), deferred BM25/keyword tool search (`07h`).
- **Docs link:** `docs/sources.md#opencode`, `notes/codex-harness.md`, `lessons/07-evals/`.

### `subagent-compaction-isolation`
- **Mechanism:** Controlling whether child subagent activity leaks into parent compaction summaries and status reports.
- **Seen in:** `anomalyco/opencode` (`135270b`, keeping `codemode` `agent()` children quiet in subagent reports and compaction).
- **Contrasting options:** Structured line-schema handoffs (`09a`), full-trace sharing (`Cognition`), isolated worktree branches (`orca`).
- **Docs link:** `lessons/09-composition/`.

### `forced-tool-structured-output-normalization`
- **Mechanism:** Implement provider-portable structured output via a forced tool call, then rewrite the assistant's forced tool-call block into plain JSON text (`answerAsText`) so the returned `TextResponse.message` can be appended directly into multi-turn history without synthesizing a dummy `tool_result`.
- **Seen in:** `anomalyco/opencode` (`0d11353`, `packages/ai/src/llm.ts` `generate()`).
- **Contrasting options:** Native JSON-schema structured outputs (`output_config.format`, avoiding synthetic tool calls where supported), or preserving raw forced `tool_use` + synthetic `tool_result` (keeps append-only blocks and thinking-block signatures untouched at the cost of extra tool plumbing in history).
- **Docs link:** `docs/sources.md#opencode`, `lessons/05-context/`, `lessons/08-providers/`.
