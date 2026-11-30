# `earendil-works/pi-claude-code`: First-Hand Harness Analysis

- **Repository:** [`earendil-works/pi-claude-code`](https://github.com/earendil-works/pi-claude-code) (`@earendil-works/pi-claude-code`, v0.1.0, MIT)
- **Pinned commit:** `d5b5e04c314d3452d357174d16d10dda34daa2d2` (`d5b5e04`, committed `2026-11-05`, `fix: rebuild user messages from Pi history to drop native reminders (#27)`)
- **Read first-hand:** `2026-11-30` (all 27 tracked files: `README.md`, `ARCHITECTURE.md`, all 11 files in `src/`, and all 9 test files in `tests/`)
- **Evidence kind:** *described* (outside, Earendil Works; code, architecture doc, and 1,846 lines of fake-CLI/loopback-HTTP unit tests; no live API benchmarks or token/cost telemetry)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **CLI-as-thin-transport (`claude -p --input-format stream-json --output-format stream-json`) + inert MCP tool inventory** (`src/claude-cli.ts:991-1026`, `src/inert-mcp.mjs:10-37`) | Lets Pi own conversation history, approvals, compaction, and tool execution while using the user's Claude Pro/Max subscription without scraping OAuth credentials (`ARCHITECTURE.md:13-22`). | Fragile coupling to undocumented Claude Code CLI flags, internal reminders, and billing policy (Anthropic's May 2026 policy announcement, currently on hold, could reroute `claude -p` to API-rate credits, `README.md:9-24`). | [`02 · Agent loop`](../lessons/02-agent-loop/README.md), [`08 · Providers`](../docs/syllabus.md#08--providers) |
| **Loopback `TurnRelay` HTTP proxy (`ANTHROPIC_BASE_URL`) per worker** (`src/turn-relay.ts:130-355`, `src/claude-cli.ts:989-990`) | Enforces **at most one** upstream `/v1/messages` request per Pi turn (blocking native retries after inert MCP denials), captures raw SSE (signed thinking, tool args, usage, stop reasons) before Claude Code post-processes them, and ties cancellation to both socket and child process. | Adds a local HTTP MITM layer that handles auth headers transiently and must parse/rewrite wire JSON in lockstep with Anthropic's Messages API and Claude Code's request shapes. | [`06 · Control`](../docs/guides/control.md), [`08 · Providers`](../docs/syllabus.md#08--providers) |
| **Canonical user-message rebuild in the relay** (`src/claude-cli.ts:746-806`) | Strips Claude Code's injected `<system-reminder>` blocks (auto-memory, `CLAUDE.md`, account email, attachments) from user messages and tool-result tails while keeping downscaled images and coordinate-mapping notes; fails closed on misalignment. | Any future Claude Code change that reorders, merges, or alters block types causes hard turn failures instead of silent drift—safe against corruption, brittle across CLI upgrades. | [`05 · Context`](../docs/guides/long-sessions.md), [`08 · Providers`](../docs/syllabus.md#08--providers) |
| **Warm worker process reuse for linear continuations only** (`src/claude-cli.ts:892-893,1076-1109,1326-1365`) | Avoids spawning a new `claude` process and replaying full history on consecutive text-only turns (max 2 processes, 5-min TTL, SHA-256 fingerprint + frame-history hash). | Any **tool-use boundary** discards the warm process (`src/claude-cli.ts:1095-1103`) because Claude Code records the inert MCP denial internally—so tool-heavy loops pay cold-spawn + full-history replay on almost every turn. | [`02 · Agent loop`](../lessons/02-agent-loop/README.md), [`05 · Caching`](../docs/guides/caching.md), [`08 · Providers`](../docs/syllabus.md#08--providers) |
| **Signed replay carrier + stabilized initial system messages + ≤4 cache breakpoints** (`src/transcript.ts:41-51,189-205`, `src/claude-cli.ts:665-728,850-890`) | Preserves exact signed `thinking`/`redacted_thinking` across cold replays when visible projection is unchanged; snapshots Claude Code's initial env/date system messages and caps `cache_control` at ≤4 so tool rounds keep prefix cache hits. | Stores a full native message clone in `diagnostics`; edited assistant messages or model switches drop signed thinking and sanitize tool IDs (`src/transcript.ts:61-89`). | [`01 · Raw calls`](../lessons/01-raw-calls/README.md), [`05 · Caching`](../docs/guides/caching.md), [`08 · Providers`](../docs/syllabus.md#08--providers) |
| **Usage-credit overage guard (`isUsingOverage`) & env conflict refusal** (`src/billing.ts:1-49`, `src/claude-cli.ts:563-582,1236-1240`) | Prevents silent fallback from subscription limits to pay-as-you-go credits or `ANTHROPIC_API_KEY`/Bedrock/Vertex/Foundry; marks billing errors non-retryable. | Overage detection happens *after* the turn's upstream response returns, so the first overage turn is still billed before Pi stops. | [`06 · Control`](../docs/guides/control.md), [`08 · Providers`](../docs/syllabus.md#08--providers) |

---

## Architecture & Concrete Mechanisms

- **Inert MCP tool inventory (`src/inert-mcp.mjs:10-37`, `src/claude-cli.ts:991-1026`):** Spawns `claude -p` with `--tools ""`, `--setting-sources ""`, `--max-turns 1`, `--permission-mode dontAsk`, `--no-session-persistence`, and an MCP server `pi` that serves Pi's tools (`mcp__pi__<name>`) and denies every `tools/call` with `"Denied: Claude Code tools are inert; only Pi executes tools."` (`inert-mcp.mjs:30`). Normalizes schemas by stripping `"null"` from `type`/nullable `anyOf` and deleting top-level `oneOf`/`allOf`/`anyOf` (`src/transcript.ts:254-288`).
- **Loopback `TurnRelay` (`src/turn-relay.ts:130-355`):** Sets `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>/turn/<token>`, rejects any second `POST /v1/messages` per turn (`400 PI_CLAUDE_CODE_TURN_RELAY_CONSUMED`), and tees raw SSE (`AnthropicCapture`) directly to Pi's `EventTranslator` so signed thinking, tool args, usage, and native stop reasons survive Claude Code's `error_max_turns`.
- **Canonical user-message rebuild (`src/claude-cli.ts:746-806`):** Matches Pi's canonical blocks in order against Claude Code's wire blocks, dropping injected `<system-reminder>` blocks while preserving Claude Code's downscaled images + coordinate notes and relocating any `cache_control` marker off dropped blocks. Snapshots turn-1 system messages and enforces ≤4 `cache_control` markers (`665-728`).
- **Zero-turn history seeding & warm reuse (`src/transcript.ts:248-250`, `src/claude-cli.ts:945-1162`):** Seeds prior turns with `shouldQuery: false`; reuses warm processes (max 2, 5m TTL) only for text-only continuations, discarding on every tool-use boundary. Supports `mid-conversation-tool-changes-2026-07-01` via `__pi_deferred_placeholder__` on models with `supportsMidConvoToolChanges` (`src/transcript.ts:321-388`).

---

## Tests, Benchmarks & Verified Limitations

- **Tests:** 9 files, 1,846 lines (`node:test` + fake `claude` scripts + loopback `http.Server`, zero live API calls) covering reminder stripping, image retention, ≤4 cache breakpoints, warm reuse/tool-boundary discard, Windows `.cmd`/`.ps1` escaping, and billing guards. Zero live latency/cache benchmarks.
- **Verified limitations:** Policy/billing fragility (`README.md:9-24`), cold-replay tax on every tool call (`claude-cli.ts:1095-1103`), stripped `oneOf`/`allOf`/`anyOf` schemas, model-gated mid-conversation tool changes, and first overage turn still billed.

---

## How It Expands Harness Lab's Tradeoff Map

- **Third provider seam ([`08 · Providers`](../docs/syllabus.md#08--providers)):** Beside direct official SDKs (`kit/anthropic/`) and local HTTP compatibility layers (`kit/ollama/`), `pi-claude-code` demonstrates **wrapping a vendor coding CLI as a thin transport**. It shows that even a "thin" wrapper must actively defend history ownership (stripping hidden `<system-reminder>` blocks, stabilizing date/env system messages, managing ≤4 cache breakpoints) or the wrapped CLI silently mutates prompts and busts the cache.

---

## Related Repos, Papers & Tools Referenced

- **Pi (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`)** & **Claude Code CLI (`@anthropic-ai/claude-code`)**.
- **Anthropic May 2026 subscription / Agent SDK billing announcement** & **Zed's write-up** (`README.md:13-24`).
