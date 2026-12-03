# `alesha-pro/evalatro`: First-Hand Harness Analysis

- **Repository:** [`alesha-pro/evalatro`](https://github.com/alesha-pro/evalatro) (ISC license, TypeScript)
- **Pinned commit:** `89c07d4fb5071256a84079c3812bdcb14ebdbda1` (`89c07d4`, committed `2026-11-16`)
- **Read first-hand:** `2026-11-30` (`src/agent/`, `src/llm/`, `src/state/`, `src/game/`, `src/tools/`, `src/scoring/`, `src/server/`, `src/bench/`, `scripts/schema-golden.mjs`, `test/tool-schemas.golden.json`)
- **Evidence kind:** *described* (outside; architecture, scoring, and contract tests in source; public multi-model leaderboard results live externally at `evalatro.dev` and are not committed in-repo)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Stateless per-move `[system, user]` call + model-authored `notes` scratchpad** (`src/llm/openai-adapter.ts:265-273,372-383`) | Bounds prompt tokens over 100–300 move games without transcript compaction or sliding windows; keeps provider surface minimal (no multi-turn tool-result threading). | Loses verbatim move history; relies on the model to self-summarize every turn. Because `notes` is stripped before Zod validation and falls back to raw `reasoning` when omitted, the advertised 1,200-char cap is unenforced and reasoning traces can bloat the next prompt. | [`05 · Context`](../docs/guides/long-sessions.md), [Phase 2](../field/spygame/PLAN.md) |
| **Always send all 12 action tools; gate legality via prompt `legal_actions` + runtime rejection** (`src/llm/openai-adapter.ts:275`, `src/tools/registry.ts:174-184`) | Stable tool schema prefix across turns (cache-friendly) and a clean signal for whether a model reads state constraints (`legality` term in score). | Models can invoke out-of-state tools and pay an illegal-move penalty instead of being constrained by per-state tool filtering or dynamic masking. | [`04 · Tool design`](../docs/guides/tool-design.md), [`05 · Caching`](../docs/guides/caching.md), [`07 · Evals`](../docs/guides/evals.md) |
| **Single-source Zod tool registry shared by LLM benchmark, MCP server, and `legalToolNames(state)`** (`src/tools/registry.ts:5-184`, `src/server.ts:17-32`) | Eliminates drift between callable tools, MCP exposure, and state-advertised legal actions (after an earlier hand-written list manufactured illegal moves). | Coupling Zod runtime schemas to JSON Schema rendering broke silently on a Zod 3→4 major bump (`_def.typeName` removed), requiring a golden schema fixture (`test/tool-schemas.golden.json`) and dual-version test script. | [`03 · Fake model`](../lessons/03-fake-model/README.md), [`04 · Tool design`](../docs/guides/tool-design.md) |
| **Client-side fog-of-war state masking** (`src/state/summarizer.ts:88-100`) | Prevents models from reading face-down card identities that `balatrobot` leaks, keeping benchmark parity with human vision on fog-of-war bosses. | Adds a harness-side translation layer that must track upstream mod quirks; masks `enhancement`/`edition`/`seal` to `null` even if visual card-back cues existed. | [`04 · Tool design`](../docs/guides/tool-design.md), [Phase 2](../field/spygame/PLAN.md) |
| **Malformed output → sentinel illegal move + single `tool_choice: "required"` retry** (`src/llm/openai-adapter.ts:158-243,392-414`) | Runs never crash on format failures; format/rules compliance is folded directly into the 0–100 benchmark score, while text-only responses get one automatic rescue retry. | Retry is asymmetric (only `no_tool_call` / `no_tool_call_length`, not `bad_tool_args` or game rejections) and overwrites `ctx.lastError` during retry, dropping any prior game-rejection message. | [`02 · Agent loop`](../lessons/02-agent-loop/README.md), [`06 · Control`](../docs/guides/control.md), [`08 · Providers`](../docs/lab.md#providers) |
| **Dual-mode (`tools` vs `json`) adapter + reactive HTTP 400 field stripping** (`src/llm/openai-adapter.ts:274-354`) | One OpenAI-compatible adapter spans frontier cloud APIs and weaker local servers (`Ollama`, `vLLM`, `LM Studio`) without per-provider forks. | Regex-based stripping of `tool_choice`, `response_format`, `temperature`, `max_tokens` is fragile against provider wording changes and silently alters sampling parameters mid-run. | [`08 · Providers`](../docs/lab.md#providers) |
| **Pure transcript rescoring (`progress × legality × 100`) + `codeHash` official/community split** (`src/scoring/score.ts:53-138`, `src/server/runs.ts:56-148`) | Server never trusts client-reported scores or wins; hard sanity checks reject impossible transcripts while soft flags downgrade modified harnesses to "community" instead of discarding them. | `codeHash` is self-reported and excludes dependencies (`zod`), so it catches accidental drift rather than adversarial tampering; `moves` omits raw prompts/responses and `notes`, limiting post-hoc replay. | [`07 · Evals`](../docs/guides/evals.md) |

---

## Architecture & Concrete Mechanisms

### 1. Game Loop, Decisions & Stuck Detection (`src/game/loop.ts`, `src/game/decide.ts`)
Evalatro separates `runGame` from `DecideFn = (state: SummarizedState, ctx: DecideCtx) => Promise<Decision>`. Every player—including the zero-token deterministic baseline `naiveDecide` (`src/game/decide.ts:65-97`, picking flush > pair(s) > discard low cards and skipping shop/pack choices)—plugs into the same seam (`src/game/loop.ts:66-70`).
- **Reset validation:** Forces `MENU` via `client.menu()` before starting a seeded run, avoiding deferred Lua `viewed_back` nil errors inside `start()` (`loop.ts:109-133`).
- **Error feedback & loop guards:** Any thrown error (unknown tool, Zod `BAD_ARGS`, or `balatrobot` rejection) increments `rec.illegalActions`, refreshes state, and feeds `lastError` + `lastAction` into the next turn's `DecideCtx` (`loop.ts:168-181`). Default `maxDecisionsPerGame: 0` (`config.ts:161`); non-terminal exits trigger at `10` consecutive illegal moves (`loop.ts:95,199-202`) or `15` moves with unchanged `progressSig(state)` (`loop.ts:56-63,96,203-209`).
- **Outcomes:** `won`, `lost`, and `stuck` are leaderboard-scored; `cap` and `error` are excluded as infrastructure failures (`loop.ts:223-231`, `README.md:241-242`).

### 2. Stateless Per-Move Context & Carried `notes` Scratchpad (`src/llm/openai-adapter.ts`)
`buildChatPayload` sends a fresh 2-message array (`system` + `user`) on every turn (`openai-adapter.ts:265-273`):
> *"Stateless per turn + a carried 'notes' scratchpad: each call sends the current state and the model's own note from last turn (cheap long-horizon memory that keeps token cost bounded over a 100-300 move game)."* (`src/llm/openai-adapter.ts:372-374`)

The user message embeds: optional `⚠ Your previous action was REJECTED` block (`252-257`), full JSON `SummarizedState`, `Legal actions now: ...`, and `Your notes from last turn: ${ctx.notes ?? "(none)"}` (`258-263`). `SYSTEM_PROMPT.md:5` gives rules and the 12-tool table with *"no strategy, hints, or move suggestions"*.

### 3. Single-Source Tool Registry & Fog-of-War Masking (`src/tools/registry.ts`, `src/state/summarizer.ts`)
- **12 LLM action tools** (`play_hand`, `discard`, `select_blind`, `skip_blind`, `shop_buy`, `shop_sell`, `shop_reroll`, `cash_out`, `next_round`, `use_consumable`, `pack_pick`, `rearrange_jokers`), all taking 0-based positional indices (`registry.ts:32-174`). `legalToolNames(state)` filters `ACTION_TOOLS` by `t.states.includes(state)` (`182-184`), and the MCP server (`src/server.ts:17-32`) registers from the same array.
- **State masking (`summarizer.ts:88-100`):** Because `balatrobot` exposes face-down cards, `summarizeCards` masks any card with `c.state?.hidden` to `{ key: "?", label: "(face down)", suit: "?", rank: "?", enhancement: null, edition: null, seal: null, hidden: true }`.
- **Dual Zod 3/4 schema conversion:** `toJsonSchema` prefers Zod 4's `z.toJSONSchema(schema, { io: "input" })` and falls back to a hand-written Zod 3 walker (`toJsonSchemaV3`) preserving `minItems`/`maxItems` and `minLength`/`maxLength` (`registry.ts:234-316`).

### 4. Error Handling, Retries & Scoring (`src/llm/openai-adapter.ts`, `src/scoring/score.ts`, `src/server/runs.ts`)
- **3-way reasoning extraction:** `reasoningText` merges `message.reasoning` (OpenRouter), `message.reasoning_content` (DeepSeek/vLLM), and `message.reasoning_details` (`openai-adapter.ts:104-120`).
- **Sentinel illegal moves & retries:** `parseChatResponse` maps bad output to sentinel names (`no_response`, `no_tool_call`, `no_tool_call_length`, `bad_tool_args`, `parse_error`, `missing_tool`) (`122-243`). In `tools` mode, `no_tool_call` / `no_tool_call_length` triggers one retry with `tool_choice: "required"` (`276,283-287,392-414`). On HTTP 400, `sanitizePayloadForProviderError` strips unsupported `tool_choice`, `response_format`, `temperature`, or `max_tokens` via error regexes (`289-354`).
- **Scoring & server rescoring:** `score = round1(progress * legality * 100)`, capped at `99.9` unless `won === true` (`score.ts:53-74`). `handleSubmitRun` recomputes `won` and `score` from the transcript, rejects impossible transcripts (HTTP 422), and marks `official = 1` only if `codeHash` (SHA-256 of 7 contract files, `codehash.ts:21-29`) matches `known-hashes.ts` with no soft flags (`server/runs.ts:56-148`).

---

## Tests, Benchmarks & Verified Limitations

- **Offline tests (`package.json:18-25`):** `src/llm/test-adapter.ts` (registry invariants, parsing, sentinels, HTTP 400 stripping), `src/scoring/test-score.ts`, `scripts/schema-golden.mjs` + `test/tool-schemas.golden.json` + `scripts/check-zod4.mjs` (pinning rendered JSON Schema across Zod 3 and Zod 4 after a real Zod 4 regression stripped parameter types, `registry.ts:215-221`), and setup/teardown tests. No fake-model loop test drives `runGame`. Default matrix is 5 fixed seeds (`BENCH01`–`BENCH05`) × 1 run/seed (`config.ts:157-160`).
- **Verified bugs & limitations:**
  1. **`notes` 1,200-char cap is never enforced at runtime:** `actionNotes = z.string().max(1200).optional()` (`registry.ts:27`) is only advertised in JSON Schema. `splitToolNotes` (`openai-adapter.ts:93-98`) strips `notes` *before* `tool.schema.parse(args)` (`registry.ts:196`), `json` mode skips Zod on `parsed.notes` (`openai-adapter.ts:239`), and `loop.ts:161` stores `decision.notes` verbatim.
  2. **Omitting `notes` copies raw reasoning into the next turn's scratchpad:** In `tools` mode (`openai-adapter.ts:218`), `notes: split.notes ?? (think || undefined)` falls back to `visibleReasoning(msg)` (potentially up to `DEFAULT_MAX_TOKENS = 16_384` tokens), and even failed `no_tool_call` turns overwrite prior curated notes (`openai-adapter.ts:200`).
  3. **Asymmetric retry & lost `lastError`:** Only `no_tool_call` / `no_tool_call_length` gets a `tool_choice: "required"` retry (`283-287,392-402`), and `retryCtx` overwrites `lastError` and clears `lastAction` (`395-399`), erasing any prior game-rejection message.
  4. **No raw prompt/response or `notes` logging:** `loop.ts:190-194` and `bench/db.ts:45-62` omit raw HTTP payloads, raw responses, and `notes`; submissions >8 MiB strip `reasoning`/`state` (`submit.ts:72-76`).
  5. **Local `modelStats` vs. leaderboard mismatch:** `bench/db.ts:168-171` queries all rows without filtering out `error` and `cap` outcomes (unlike `README.md:241-242`).
  6. **Stale example MCP client:** `src/agent/player.ts:87-108` checks legacy names (`"start"`, `"play"`) instead of `"start_run"`/`"play_hand"`.

---

## How It Expands Harness Lab's Tradeoff Map

1. **Stateless state + self-authored scratchpad vs. append-only transcript ([`05 · Context`](../docs/guides/long-sessions.md), [Phase 2](../field/spygame/PLAN.md)):** Opposite end of the spectrum for 100–300 move Markov-ish tasks: discard conversation history every turn, re-render authoritative state, and carry one `notes` slot. Its own bugs show that harness-side size enforcement and separating "notes omitted" (keep prior) from "notes updated" (replace) are essential.
2. **Golden rendered tool-schema snapshots ([`03 · Fake model`](../lessons/03-fake-model/README.md), [`04 · Tool design`](../docs/guides/tool-design.md)):** Complements golden traces by pinning rendered JSON Schema (`test/tool-schemas.golden.json`) to catch silent dependency-induced schema drift (Zod 3→4) that neither TypeScript nor runtime tool execution catches.
3. **Static full toolset + prompt legality list vs. dynamic per-state filtering ([`04 · Tool design`](../docs/guides/tool-design.md), [`05 · Caching`](../docs/guides/caching.md)):** Keeps the tool prefix constant and turns state-rule adherence into a measurable `legality` score, contrasting directly with [`BalatroLLM`](balatrobot-balatrollm-harness.md)'s per-state tool swapping.
4. **OpenAI-compatible portability fractures ([`08 · Providers`](../docs/lab.md#providers)):** Reactive HTTP 400 field stripping (`tool_choice`, `response_format`, `temperature`, `max_tokens`) and 3-field reasoning extraction document concrete compatibility gaps across cloud and local OpenAI-compatible servers.
5. **Decoupled transcript rescoring ([`07 · Evals`](../docs/guides/evals.md)):** Sharing one pure scorer (`src/scoring/score.ts`) between local runs and server-side verification mirrors `07c` trace re-grading while showing `hard` vs. `soft` integrity checks.

---

## Related Repos, Papers & Tools Referenced

- **[`coder/balatrobot`](https://github.com/coder/balatrobot)** — Balatro HTTP/JSON-RPC mod powering the game environment (`README.md:6,89,198`).
- **[`ethangreen-dev/lovely-injector`](https://github.com/ethangreen-dev/lovely-injector)** & **[`Steamodded/smods`](https://github.com/Steamodded/smods)** — Balatro modding stack.
- **`evalatro-leaderboard`** — separate Cloudflare Workers + D1 leaderboard backend (`README.md:318`).
- **`@modelcontextprotocol/sdk`** (`^1.29.0`) — stdio MCP server exposing the shared tool registry (`src/server.ts:1`).

## Moved from docs/sources.md (walls step 5)

- **The harness decides what the model sees:** "balatrobot reports a card's
  true value even when it is face-down, so we must mask hidden cards
  ourselves." Legal actions come from the same registry as the tools, so
  the names can't drift.
- **12 narrow tools, all sent every turn.** Each takes indices and an
  optional `notes`. The prompt gives the rules and the interface, "but **no
  strategy, hints, or move suggestions**". That's right for a benchmark of
  the model. The spygame player is a tool, so it can be given help.
- **Harness bugs showed up as model mistakes.** From the code comments:
  - a hand-written action list "named actions like "buy_card"/"reroll"
    that didn't match the tools, manufacturing illegal moves"
  - a library upgrade dropped the parameter types, and "the benchmark kept
    running while measuring models' guesses about argument types instead of
    their play"
  - a missing `maxItems` meant "models played 8 cards"

  The fix was a golden file of the rendered tool schemas
  (`test/tool-schemas.golden.json`).
- **Read with care:**
  - There are no per-model results in the repo. The default bench is 5
    seeds with one run each.
  - No fake model drives the game loop in its tests.
  - The notes are capped at 1,200 characters in the schema (`registry.ts:27`),
    but `splitToolNotes` (`openai-adapter.ts:93-98`) strips `notes` before Zod
    validation so the cap is never enforced. If the model leaves notes out (or
    fails with `no_tool_call`), raw reasoning becomes the next turn's notes.
  - The `tool_choice: "required"` retry overwrites `ctx.lastError` and clears
    `lastAction` (`openai-adapter.ts:395-399`), dropping any prior game rejection.
  - `sanitizePayloadForProviderError` (`openai-adapter.ts:289-354`) strips
    unsupported `tool_choice`/`response_format`/`temperature`/`max_tokens` via
    HTTP 400 error regexes, and `reasoningText` merges three provider fields.
  - The exact prompt, raw response, and `notes` aren't stored, so a request
    can't be rebuilt from the logs; local `modelStats()` (`bench/db.ts:168-171`)
    doesn't filter out `error`/`cap` outcomes unlike the leaderboard.
- **For this repo:**
  - Phase 2's step 4 plans a transcript with resume and compaction.
    Evalatro has no transcript at all. Compare the two on the spygame:
    cost per move, and whether a player that can't see its past repeats
    its mistakes.
  - Step 2: masking hidden state in the harness is "what a person sees on
    screen, not the internal state".
