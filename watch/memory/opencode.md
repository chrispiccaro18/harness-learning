# Repo Memory: `anomalyco/opencode`

> Per-repo longitudinal learning for the watch pipeline. Updated after human-gated reviews (never auto-mutated). Fed into LLM triage so future runs know what we already noticed, what's noisy, and what to watch for.

## Harness Map
- `packages/core/src/session/` — main loop, background pre-compaction, cache warming, subagents.
- `packages/core/src/tool/` + `tool-output.ts` — tool definitions, argument repair, 2K-line/50KB file spill.
- `packages/core/src/permission/` — layered permission rules (last-match-wins within layer, approvals settle ask).
- `packages/core/src/codemode/` + `packages/codemode/src/` — code-mode `execute` tool and subagent execution.
- `packages/ai/src/` — extracted AI loop, Standard Schema tool codecs, and per-provider protocol adapters (`protocols/`).
- `packages/protocol/src/` — cross-provider compatibility layer.

## Evolution Log
- **2026-11-28 (`1a5b380`)**: Initial deep read logged in `docs/sources.md#opencode` (loop, background compaction, cache warming, permission layers, codemode, argument repair, home memory).
- **2026-12-01 (`commit:0d11353`, integrated)**: generate() returns TextResponse and rewrites forced-tool schema calls into JSON text via answerAsText for history reuse (watch/memory/opencode.md) [pattern: `forced-tool-structured-output-normalization`]

## Filter & Signal Lessons
- `packages/ai/src/` includes media clients (`image-client.ts`, `video-client.ts`, `speech-client.ts`, `transcription-client.ts`) that churn frequently without changing harness mechanics. Narrowed `watch_paths` to `loop.ts`, `tool.ts`, `llm.ts`, `ai.ts`, `schema/**`, and `protocols/**`.
- Fast-moving `dev` branch easily exceeds GitHub Compare API's 300-file cap within 2–3 days; rely on Tier-2 local blobless mirror for untruncated subsystem diffs.
- Pure type/field refactors across `packages/ai/src/` and `protocols/` (like `31a752b` flattening `finishReason.normalized` → `finish.reason`) touch 15+ files without changing loop behavior; spot-check `loop.ts` + `session/` callers before promoting to `revisit`.
- 300-commit archaeology (2026-12-01): added `packages/core/src/plugin/home-memory*.ts` and `packages/schema/src/agent.ts` (permission defaults), and ignored noisy `models-dev.ts`, `mcp/oauth.ts`, and image/video plugin files.

## Open Questions / Watch-For
- How `packages/ai/src/loop.ts` and `packages/ai/src/protocols/utils/responses-compaction.ts` evolve relative to `packages/core/src/session/`.
- Whether `0d11353`'s `answerAsText` rewrite of forced-tool structured output strips or preserves Anthropic thinking blocks when appended to conversation history.
- Whether `codemode` subagent isolation (`agent()` children kept quiet in compaction) changes their multi-agent handoff model.
- Whether `permission` denial reasons preserved for the model improve recovery vs. causing retry loops.
