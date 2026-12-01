# Cross-Repo Harness Patterns

> Longitudinal map of recurring and diverging harness mechanisms observed across watched repos. Framed as options with tradeoffs (never winners/losers). Triage reads the pattern index here to spot when a second repo adopts or diverges from a pattern we already track.

## Pattern Index

### `background-pre-compaction`
- **Mechanism:** Summarize older turns in the background before the context window fills, holding the summary until compaction is actually needed so the prompt cache isn't invalidated early.
- **Seen in:** `anomalyco/opencode` (`1a5b380`, `packages/core/src/session/`), `openai/codex` (`1ba4c7b`, speculative remote `async_compaction` in `codex-rs/core/src/async_compaction.rs`, trading discarded-request token billing for hidden tail latency).
- **Contrasting options:** Cache-TTL frozen in-memory tool-result projection (`openclaw/openclaw` `198cb20d`), backward-FIFO tool masking + 2-pass `<state_snapshot>` (`google-gemini/gemini-cli` `60f8082`), auxiliary-model middle compaction with tool pruning first (`NousResearch/hermes-agent` `c700d85c`), non-destructive event-based projection + evicted-history spill (`langchain-ai/deepagents` `865eacb`).
- **Docs link:** `docs/sources.md#opencode`, `notes/openclaw-harness.md`, `notes/codex-harness.md`, `notes/hermes-agent-harness.md`, `notes/deepagents-harness.md`, `lessons/05-context/`.

### `tool-output-file-spill`
- **Mechanism:** Write large tool outputs to a file on disk and return only a preview + file path (`fullOutputPath`) to the model.
- **Seen in:** `anomalyco/opencode` (`1a5b380`, 2K lines / 50KB threshold; renamed to `fullOutputPath` in `#67421`), `langchain-ai/deepagents` (`865eacb`, 20k tokens / 80k chars with 5+5 head/tail preview), `google-gemini/gemini-cli` (`60f8082`, 40k chars / 64KB spillover), `NousResearch/hermes-agent` (`c700d85c`, 50KB head/tail + spill file on `execute_code`).
- **Contrasting options:** In-context shaping/truncation (`04d`), middle truncation (`antigravity`), code-mode filtering before context entry.
- **Docs link:** `docs/sources.md#opencode`, `notes/deepagents-harness.md`, `notes/gemini-cli-harness.md`, `notes/hermes-agent-harness.md`.

### `permission-layer-precedence`
- **Mechanism:** Combining default, project, user, and runtime permission rules into one verdict.
- **Seen in:** `anomalyco/opencode` (last-match-wins within layer, approvals only settle `ask`), `google-gemini/gemini-cli` (`60f8082`, numeric `tier + priority/1000`, first-match-wins + default-deny TOML Plan Mode), `openclaw/openclaw` (`198cb20d`, 8-layer tool policy pipeline with glob-intersection symbols + monotonic `minSecurity`/`maxAsk` sub-worker floors + two-phase approval registration), `openai/codex` (`1ba4c7b`, OS-sandbox-first + Starlark `execpolicy` + `GuardianSubagent`), `stablyai/orca` (`4821bdf7`, 3-party `allow_once`/`personOnly`), and `NousResearch/hermes-agent` (`c700d85c`, layered approvals + Guardian LLM + 3-denial circuit breaker).
- **Docs link:** `docs/sources.md#opencode`, `docs/sources.md#google-gemini-cli`, `notes/openclaw-harness.md`, `notes/codex-harness.md`, `notes/orca-harness.md`, `notes/hermes-agent-harness.md`.

### `codemode-tool-compression`
- **Mechanism:** Hide a large tool catalog behind a single `execute` tool where the model writes short code calling typed tools, plus a catalog search/filter (skipping oversized tools).
- **Seen in:** `anomalyco/opencode` (`packages/codemode/src/`, `packages/core/src/codemode/`), `openai/codex` (`1ba4c7b`, V8 JS/TS `codex-rs/code-mode*` worker over gRPC + BM25 `tool_search`), `earendil-works/pi` (`b64d80094`, QuickJS/`djs` + BM25 `searchTools()`), `langchain-ai/open-swe` (`8d96298`, QuickJS `eval` + `search_tools`), and `NousResearch/hermes-agent` (`c700d85c`, Python `execute_code` PTC + 3-tool BM25 disclosure).
- **Contrasting options:** Up-front full tool list with prompt caching (`07h`), curated 9-tool read-only MCP allow-list (`NVIDIA/auto-ontology` `a00a390`), deferred BM25/keyword tool search (`07h`).
- **Docs link:** `docs/sources.md#opencode`, `notes/codex-harness.md`, `notes/pi-harness.md`, `notes/open-swe-harness.md`, `notes/hermes-agent-harness.md`, `lessons/07-evals/`.

### `subagent-compaction-isolation`
- **Mechanism:** Controlling whether child subagent activity leaks into parent compaction summaries and status reports.
- **Seen in:** `anomalyco/opencode` (`135270b`, keeping `codemode` `agent()` children quiet in subagent reports and compaction), `langchain-ai/deepagents` (`865eacb`, `isolated` vs. cached-prefix `mode="fork"` subagents), `stablyai/orca` (`4821bdf7`, per-worktree isolation + SQLite Dispatch/Mailbox).
- **Contrasting options:** Structured line-schema handoffs (`09a`), full-trace sharing (`Cognition`).
- **Docs link:** `lessons/09-composition/`, `notes/deepagents-harness.md`, `notes/orca-harness.md`.

### `forced-tool-structured-output-normalization`
- **Mechanism:** Implement provider-portable structured output via a forced tool call, then rewrite the assistant's forced tool-call block into plain JSON text (`answerAsText`) so the returned `TextResponse.message` can be appended directly into multi-turn history without synthesizing a dummy `tool_result`.
- **Seen in:** `anomalyco/opencode` (`0d11353`, `packages/ai/src/llm.ts` `generate()`).
- **Contrasting options:** Native JSON-schema structured outputs (`output_config.format`, avoiding synthetic tool calls where supported), or preserving raw forced `tool_use` + synthetic `tool_result` (keeps append-only blocks and thinking-block signatures untouched at the cost of extra tool plumbing in history).
- **Docs link:** `docs/sources.md#opencode`, `lessons/05-context/`, `lessons/08-providers/`.
