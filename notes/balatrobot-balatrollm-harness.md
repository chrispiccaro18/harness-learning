# `coder/balatrobot` & `coder/balatrollm`: First-Hand Harness Analysis

- **Repositories:**
  - [`coder/balatrobot`](https://github.com/coder/balatrobot) — pinned at `e7c6db8a9ad88318f6e4128eefd6e61aafc94885` (`e7c6db8`, committed `2026-06-17`, Lua + Python CLI/manager, v1.5.2)
  - [`coder/balatrollm`](https://github.com/coder/balatrollm) — pinned at `6269c592ac4d4534934701f42773256342457b69` (`6269c59`, committed `2026-04-19`, Python)
- **Read first-hand:** `2026-11-30` (Lua server/dispatcher/validator/gamestate/endpoints, Python manager/bot/client/llm/strategy/collector/executor/config, `default`/`conservative`/`aggressive` strategy folders, and both test suites)
- **Evidence kind:** *described* (outside, Coder; source code, templates, and tests read directly; external leaderboard scores on `balatrobench.com` were not read here)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **In-process Lua JSON-RPC 2.0 HTTP server inside LÖVE (`balatrobot`)** (`balatrobot/balatrobot.lua:71-78`, `balatrobot/src/lua/core/server.lua:1-4`) | Synchronous-looking request/response over standard HTTP (`POST /`), direct access to `G.*` state, event-driven completion callbacks, and OpenRPC discovery (`rpc.discover`). Works with any external client (`BalatroLLM`, `Evalatro`, `curl`). | Single-client, non-blocking socket polled once per `love.update` frame (`Connection: close` per request); animated actions require UI-element polling inside `G.E_MANAGER` events (`play.lua:134-151`, `buy.lua:207-278`) and a separate `love.update` hook for `GAME_OVER` because pause halts the event queue (`gamestate.lua:821-834`). | [Phase 2 (Bridge)](../field/spygame/PLAN.md) |
| **Raw game-state serialization exposes face-down cards (`balatrobot`)** (`balatrobot/src/lua/utils/gamestate.lua:266-307, 360-370`) | Keeps the API mod general for debuggers, spectators, and oracle bots; flags `state.hidden = true` so clients know which cards are face-down. | Information hiding becomes every client's responsibility. Any template or client that forgets to check `card.state.hidden` leaks hidden state to the model (as happens in `balatrollm`'s `SMODS_BOOSTER_OPENED` hand listing, `GAMESTATE.md.jinja:234-236`). | [`04 · Tool design`](../docs/guides/tool-design.md), [Phase 2](../field/spygame/PLAN.md) |
| **Fresh single-turn `user` message + harness-kept last-10-actions memory** (`balatrollm/src/balatrollm/bot.py:223-244`, `MEMORY.md.jinja:7-10`) | Bounded token cost across 100–300+ move runs; zero transcript compaction logic needed; last `error` and last `failed` message stay visible for immediate self-correction. | Loses multi-turn reasoning continuity and relies on the model re-deriving plans from state + 10 raw calls; because `bot.py:354` omits top-level `reasoning` when appending `_history`, `MEMORY.md.jinja:9` renders blank reasoning strings in practice. | [`05 · Context`](../docs/guides/long-sessions.md), [Phase 2](../field/spygame/PLAN.md) |
| **Deterministic code phases vs. LLM phases** (`balatrollm/src/balatrollm/bot.py:200-216`) | Saves LLM calls, latency, and illegal-move risk on mechanical transitions (`ROUND_EVAL -> cash_out`). | Hard-coding `BLIND_SELECT -> select` (`"always selects and never skips blinds"`, `bot.py:206-208`) bakes a gameplay policy into the harness because Tag handling wasn't finished (`docs/strategies.md:205`), hiding a real strategic choice (skip-tag vs. blind reward). | [Phase 2](../field/spygame/PLAN.md) |
| **Dynamic per-state tool swapping (`get_tools(state)`) + `cache_control` on strategy text** (`balatrollm/src/balatrollm/bot.py:235-246`, `strategy.py:150-159`) | Narrows the model's choices to legal phase tools (`SELECTING_HAND`: 5, `SHOP`: 6, `SMODS_BOOSTER_OPENED`: 1), reducing illegal cross-phase tool calls. | On Anthropic's API, `tools` precede messages in the prompt-cache prefix: swapping `tools` per state creates a separate cache prefix per phase (extra cache writes and possible TTL misses). Also sent through `openai.AsyncOpenAI` (defaulting to OpenRouter), so `cache_control` delivery depends on the provider route. | [`05 · Caching`](../docs/guides/caching.md), [`07 · Evals`](../docs/guides/evals.md), [`08 · Providers`](../docs/lab.md#providers) |
| **Personas as self-contained data folders** (`balatrollm/src/balatrollm/strategy.py:53-102`, `strategies/{default,conservative,aggressive}/`) | Clean separation of strategy guidance (`STRATEGY.md.jinja`), state rendering (`GAMESTATE.md.jinja`), memory formatting (`MEMORY.md.jinja`), and tool descriptions (`TOOLS.json`); personas can inject inline state alerts (`⚠️ BELOW $25`) and tool warnings without touching Python code. | Duplicates templates and tool schemas across folders (drift risk); `GAMESTATE.md.jinja` and `TOOLS.json` both document tools, and `SMODS_BOOSTER_OPENED` template fields drifted from `balatrobot`'s schema (`card.value.enhancement` vs. `card.modifier.enhancement`). | [`04 · Tool design`](../docs/guides/tool-design.md), [Phase 2](../field/spygame/PLAN.md) |
| **Separate `error` vs. `failed` move accounting + 3-in-a-row abort** (`balatrollm/src/balatrollm/bot.py:55-56, 370-408`, `collector.py:154, 204-215`) | Cleanly separates model formatting failures (`error`: no tool call / bad JSON) from game-rule rejections (`failed`: `BalatroError`), giving sharper diagnostics in `stats.json` and `MEMORY.md.jinja`. | Resetting the opposite counter on each failure (`bot.py:381-382, 401-402`) creates an infinite-loop edge case when `error` and `failed` calls alternate; meanwhile `Collector._consecutive_failures` counts both for the overlay UI. | [`04 · Tool design`](../docs/guides/tool-design.md), [`06 · Control`](../docs/guides/control.md), [`07 · Evals`](../docs/guides/evals.md) |
| **Per-request screenshot + OpenAI Batch JSONL trace + `save`/`load` fixtures** (`balatrollm/src/balatrollm/bot.py:255-282`, `collector.py:250-288`, `balatrobot/tests/lua/conftest.py:280-339`) | Complete replayable audit trail (`requests.jsonl`, `responses.jsonl`, `gamestates.jsonl`, `screenshots/request-NNNNN.png`) for post-hoc viewers (`BalatroBench`) and cached `.jkr` save fixtures for integration tests. | `balatrollm` has unit tests for `StrategyManager`, `Collector`, and `LLMClient`, but no fake-model unit tests for `Bot` itself—letting the `_history` reasoning-field mismatch and alternating-failure bug slip past CI. | [`03 · Fake model`](../lessons/03-fake-model/README.md), [`07 · Evals`](../docs/guides/evals.md) |

---

## Architecture & Concrete Mechanisms

### 1. `coder/balatrobot` (Lua Mod + Python Process Manager)

#### LÖVE / Steamodded Mod Architecture
`balatrobot` is a Steamodded mod (`balatrobot/balatrobot.json:19-21`: `"dependencies": ["Steamodded (>=1.~)"]`) whose entrypoint `balatrobot.lua` configures headless/fast/render-on-API overrides via `BB_SETTINGS.setup()`, loads 20 endpoint modules (`health`, `gamestate`, `save`, `load`, `screenshot`, `set`, `add`, `menu`, `start`, `skip`, `select`, `play`, `discard`, `cash_out`, `next_round`, `reroll`, `buy`, `pack`, `rearrange`, `sell`, `use` — plus 4 test endpoints when `BALATROBOT_DEBUG=1`), initializes the TCP server and dispatcher, and wraps `love.update`:

```lua
-- balatrobot/balatrobot.lua:72-78
local love_update = love.update
love.update = function(dt) ---@diagnostic disable-line: duplicate-set-field
  -- Check for GAME_OVER before game logic runs
  BB_GAMESTATE.check_game_over()
  love_update(dt)
  BB_SERVER.update(BB_DISPATCHER)
end
```

`src/lua/settings.lua` patches LÖVE for bot throughput:
- Fixed `dt` in `love.update`: `4.99 / 60.0` in headless mode vs. `1.0 / 60.0` in headed mode (`balatrobot/src/lua/settings.lua:69-75`).
- `BALATROBOT_HEADLESS=1` shrinks the window to `1x1` at `(-1000, -1000)` and replaces `love.draw` and `love.graphics.present` with no-ops (`balatrobot/src/lua/settings.lua:122-189`).
- `BALATROBOT_RENDER_ON_API=1` (mutually exclusive with headless, `settings.lua:264-267`) sets `BB_RENDER = true` on each dispatched API call (`dispatcher.lua:136-138`) so only API-active frames render (`settings.lua:194-221`).

On the Python side, `src/balatrobot/manager.py` provides `BalatroInstance`, an async context manager that launches platform-specific game processes (`linux`, `macos`, `windows`, `native`), polls `health` over JSON-RPC until `"status": "ok"` (`manager.py:55-75`), and handles graceful termination / force-kill (`manager.py:104-130`).

#### JSON-RPC 2.0 HTTP Server & 4-Tier Validation
`src/lua/core/server.lua` implements a single-client, non-blocking HTTP/1.1 server using LuaSocket (`socket.tcp()`, `settimeout(0)`, `listen(1)`). It accepts only `POST /` with a 64 KB body cap (`server.lua:13, 368-377`), parses JSON-RPC 2.0 (`jsonrpc == "2.0"`, non-null integer or string `id`, `server.lua:290-341`), and closes the connection after each response (`Connection: close`, `server.lua:56, 424`).

`src/lua/core/dispatcher.lua` routes requests through 4 validation tiers (`dispatcher.lua:1-5, 134-232`):
1. **Protocol validation:** requires string `method`; handles `rpc.discover` by returning `src/lua/utils/openrpc.json` (`dispatcher.lua:147-160`).
2. **Schema validation (`core/validator.lua`):** checks required fields and types (`string`, `integer`, `boolean`, `array` + item types, `table`). Crucially, `Validator.validate` loops over `pairs(schema)` (`validator.lua:79-90`), so **unknown extra fields in `params` are silently ignored** (which is why `balatrollm` can pass `reasoning` inside tool arguments without triggering `BAD_REQUEST`).
3. **Game state validation:** checks `G.STATE` against `endpoint.requires_state` and returns `INVALID_STATE` (`-32002`) naming the allowed states (`dispatcher.lua:182-207`).
4. **Execution:** wraps `endpoint.execute(params, send_response)` in `pcall`, returning `INTERNAL_ERROR` (`-32000`) on uncaught Lua errors (`dispatcher.lua:225-231`). Error codes are mapped in `src/lua/utils/errors.lua:7-20`: `INTERNAL_ERROR` (`-32000`), `BAD_REQUEST` (`-32001`), `INVALID_STATE` (`-32002`), `NOT_ALLOWED` (`-32003`).

#### Game-State Serialization & Hidden Card Exposure
`src/lua/utils/gamestate.lua` extracts a JSON-friendly snapshot (`state`, `round_num`, `ante_num`, `money`, `won`, `deck`, `stake`, `seed`, `used_vouchers`, `hands`, `round`, `blinds`, `jokers`, `consumables`, `cards`, `hand`, `shop`, `vouchers`, `packs`, `pack`).

- **UI description extraction without hover side effects:** `get_card_ui_description` calls `card:generate_UIBox_ability_table()` directly and runs a recursive `cleanup_ui_nodes` pass to remove `DynaText`/Moveable objects from `G.I.MOVEABLE` to prevent memory leaks (`gamestate.lua:91-168`).
- **Face-down cards ARE exposed in full:** `extract_card` unconditionally populates `key`, `label`, `value` (`suit`, `rank`, `effect`), `modifier`, and `cost`, and only sets `state.hidden = true` when `card.facing == "back"` (`gamestate.lua:266-307, 360-370`):
  ```lua
  -- balatrobot/src/lua/utils/gamestate.lua:296-299
  -- Hidden (facing == "back")
  if card.facing and card.facing == "back" then
    state.hidden = true
  end
  ```
  Masking face-down cards is therefore left entirely to the client.

#### Action Execution & Asynchronous Completion
Gameplay endpoints simulate UI interactions (e.g., `card:click()` + `G.FUNCS.play_cards_from_highlighted(play_button)` in `play.lua:70-81`, or `G.FUNCS.buy_from_shop(btn)` in `buy.lua:200-204`) and then register a non-blocking `trigger = "condition"` event on `G.E_MANAGER` that polls until animations and state transitions settle before calling `send_response(BB_GAMESTATE.get_gamestate())` (`play.lua:92-163`, `buy.lua:207-278`).

Because Balatro pauses `G.E_MANAGER` when `G.STATE == G.STATES.GAME_OVER`, `play.lua:86-90` sets `BB_GAMESTATE.on_game_over = send_response`, which `love.update` checks on every frame (`balatrobot.lua:75`, `gamestate.lua:829-834`).

For testing and debugging, `balatrobot` also exposes `save` / `load` (compressing `.jkr` save files via `save_run()` + `nativefs`, `save.lua:69-88`), `set` (mutating money/chips/ante/round/hands/discards/shop, `set.lua:98-189`), `add` (spawning jokers, consumables, vouchers, packs, or playing cards with arbitrary modifiers via `SMODS.add_card`, `add.lua:356-435`), and `screenshot` (`love.graphics.captureScreenshot` -> PNG via `nativefs.write`, `screenshot.lua:43-66`).

---

### 2. `coder/balatrollm` (Python LLM Harness & Benchmark Runner)

#### Fresh-Turn Loop & Last-10-Actions Memory
`src/balatrollm/bot.py` runs one game per `Bot` instance. On every LLM turn, `_get_llm_response` constructs a **single-message `messages` array** with no conversation transcript (`bot.py:223-244`):

```python
# balatrollm/src/balatrollm/bot.py:223-244
strategy_content = self.strategy.render_strategy(gamestate)
gamestate_content = self.strategy.render_gamestate(gamestate)
memory_content = self.strategy.render_memory(
    history=self._history[-10:],
    last_error=self._last_error_msg,
    last_failure=self._last_failed_msg,
)

messages = [
    {
        "role": "user",
        "content": [
            {
                "type": "text",
                "text": strategy_content,
                "cache_control": {"type": "ephemeral"},
            },
            {"type": "text", "text": gamestate_content},
            {"type": "text", "text": memory_content},
        ],
    }
]
```

There is no `system` role message; all three Jinja-rendered blocks go into one `user` message as multi-part content blocks.

#### Deterministic Code Phases vs. LLM Phases
`_run_game_loop` (`bot.py:182-216`) dispatches on `gamestate["state"]`:
- **LLM phases:** `"SELECTING_HAND"`, `"SHOP"`, `"SMODS_BOOSTER_OPENED"` call `_get_llm_response` and `_execute_tool_call`.
- **Deterministic code phases:**
  - `"ROUND_EVAL"` always calls `cash_out` (`bot.py:204-205`).
  - `"BLIND_SELECT"` always calls `select` (`bot.py:206-208`):
    ```python
    case "BLIND_SELECT":
        # NOTE: This bot always selects and never skips blinds
        gamestate = await self._balatro.call("select")
    ```
    `docs/strategies.md:205` explains why: *"BLIND_SELECT always calls `select` (never `skip`) because Tags are not supported yet by `balatrobot`; skipping blinds would collect Tags the bot can't use."* (Note: `balatrobot` at `e7c6db8` *does* implement `skip` and `get_tag_info` in `gamestate.lua:521-571`, so this is a lagging harness policy.)
- **Terminal / transition states:** `"GAME_OVER"` sets `_finish_reason = "lost"` and breaks; `gamestate.get("won", False)` sets `_finish_reason = "won"` and breaks; any other state sleeps 1s and polls `gamestate` (`bot.py:189-192, 209-215`).

#### Dynamic Per-State Tool Swapping vs. `cache_control`
On each LLM turn, `bot.py:246` fetches `tools = self.strategy.get_tools(gamestate["state"])`, which returns only the subset of OpenAI function schemas for that state (`SELECTING_HAND`: 5 tools; `SHOP`: 6 tools; `SMODS_BOOSTER_OPENED`: 1 tool; `BLIND_SELECT`: 2 tools defined in `TOOLS.json` but unused by `bot.py`). All tool definitions set `"strict": false` (`strategies/default/TOOLS.json:7`), and `DEFAULT_MODEL_CONFIG` sets `"parallel_tool_calls": False, "tool_choice": "auto"` (`config.py:18-26`).

Meanwhile, `strategy_content` (730 lines of rules, worked scoring examples, and strategy guide in `default/STRATEGY.md.jinja`) carries `"cache_control": {"type": "ephemeral"}` (`bot.py:238`), sent through `openai.AsyncOpenAI` (`llm.py:47-51`) with default `base_url = "https://openrouter.ai/api/v1"` (`config.py:190`). Because Anthropic's prompt cache hashes `tools` before `messages`, swapping `tools` per state creates separate cache prefixes per phase rather than sharing one prefix across the run—and whether `cache_control` is forwarded at all depends on the OpenAI-compatible gateway.

#### Personas as Data Folders
`StrategyManager` (`strategy.py:53-159`) and `StrategyManifest` (`strategy.py:13-51`) load each persona (`default`, `conservative`, `aggressive`) from a 5-file directory under `src/balatrollm/strategies/<name>/`: `manifest.json`, `STRATEGY.md.jinja`, `GAMESTATE.md.jinja`, `MEMORY.md.jinja`, and `TOOLS.json`.

Personas customize **more than the strategy prose**: diffing `default` vs. `conservative` shows `conservative/GAMESTATE.md.jinja` injects inline state warnings (`⚠️ BELOW $25 INTEREST THRESHOLD`, `Interest Earned: ...`, `⚠️ RISKY: 1/4 chance to break` on Glass cards), and `conservative/TOOLS.json` appends policy warnings directly into tool descriptions (`WARNING: Selling jokers is strongly discouraged in conservative strategy.`, `Only reroll if you have $30+ to maintain interest threshold.`).

#### Error vs. Failed Move Accounting, 3-in-a-Row Termination & Telemetry
`bot.py:304-408` distinguishes two failure classes:
- **`error` call (`_handle_error_call`):** LLM returned no `tool_calls`, missing `name`/`arguments`, or invalid JSON (`bot.py:315-336`). Logged as `calls_error`, stored in `_last_error_msg`, increments `_consecutive_errors`.
- **`failed` call (`_handle_failed_call`):** Valid tool call rejected by `balatrobot` with `BalatroError` (`bot.py:358-359`). Logged as `calls_failed`, stored in `_last_failed_msg`, increments `_consecutive_faileds`.
- **Termination:** `Collector.MAX_CONSECUTIVE_FAILURES = 3` (`collector.py:154`). Hitting 3 consecutive `error` calls aborts with `finish_reason = "consecutive_error_calls"`; 3 consecutive `failed` calls aborts with `"consecutive_failed_calls"`. Transport errors (`httpx.TransportError`) record a `"failed"` call and attempt a recovery `gamestate` call before raising `connection_abort` (`bot.py:361-368`). `LLMClient` retries transient API/JSON errors 3 times with exponential backoff (1s, 2s) and aborts after 3 consecutive 240s timeouts (`llm.py:39-40, 84-135`).
- **Telemetry & Screenshots:** `Collector` (`collector.py:150-453`) writes OpenAI Batch API–formatted `requests.jsonl` and `responses.jsonl`, `gamestates.jsonl`, `task.json`, `strategy.json`, `stats.json`, overlay pointers (`latest.json`, `previous.json`, `batch.json`), and saves a screenshot (`screenshots/request-NNNNN.png`) after every LLM response (`bot.py:266-272`). `Executor` (`executor.py:18-114`) runs Cartesian products of `strategy × model × deck × stake × seed` (`config.py:248-268`) across a pool of parallel `BalatroInstance` ports.

---

## Tests, Benchmarks & Verified Limitations

### Test Coverage
- **`balatrobot`:** 7 CLI/manager test files under `tests/cli/` plus 23 pytest integration test files under `tests/lua/` that spawn real headless `BalatroInstance` processes (`tests/lua/conftest.py:56-102`) and use declarative `.jkr` save-state fixtures (`tests/fixtures/fixtures.json`) auto-generated and cached via `save`/`load` (`tests/lua/conftest.py:280-339`).
- **`balatrollm`:** 6 unit test files under `tests/unit/` (including golden-file tests for rendered templates and structural tests for `TOOLS.json`) plus 2 integration tests under `tests/integration/`. **Gap:** no unit tests for `Bot` or `Executor` (no fake-model loop tests).

### Benchmarks
- Neither repo stores benchmark scores in-tree; `balatrollm/README.md:32` points to `https://balatrobench.com/` and `coder/balatrobench` (not read here). `balatrollm/config/example.yaml:58-75` shows OpenRouter benchmark configs and notes at lines 64-66 that `seed` is rejected with 400 by some providers like Google.

### Verified Limitations & Code-Level Bugs (Confirmed First-Hand)
1. **History `reasoning` is silently dropped in `MEMORY.md.jinja` (`balatrollm`):** `bot.py:354` appends `{"method": fn_name, "params": fn_args}` (where `"reasoning"` lives *inside* `fn_args`, not at top level), while `strategies/default/MEMORY.md.jinja:9` renders `{{ entry.reasoning }}`—evaluating to empty string in Jinja2. `tests/unit/test_strategy.py:194-199` missed this because its fixture manually placed `"reasoning"` at top level.
2. **Alternating `error` and `failed` calls bypass the 3-in-a-row abort (`balatrollm`):** `_handle_error_call` (`bot.py:381-382`) resets `self._consecutive_faileds = 0`, and `_handle_failed_call` (`bot.py:401-402`) resets `self._consecutive_errors = 0`, allowing an unbounded loop if the two alternate.
3. **Face-down hand cards leaked & mismatched schema fields in `SMODS_BOOSTER_OPENED` (`balatrollm`):** `strategies/default/GAMESTATE.md.jinja:234-236` renders `G.hand.cards` during pack opening without checking `card.state.hidden` (unlike `SELECTING_HAND` at lines 102-122). Lines 218, 222, 225-227 also read `card.value.rarity`, `card.value.min_highlighted`, `card.value.enhancement`, `card.value.edition`, and `card.value.seal`, whereas `balatrobot/src/lua/utils/gamestate.lua:227-283` places `enhancement`, `edition`, and `seal` under `card.modifier` and emits neither `rarity` nor `min_highlighted`.
4. **Discarded `gamestate` poll on every loop tick (`balatrollm`):** `bot.py:197-198` runs `await asyncio.sleep(0.5); await self._balatro.call("gamestate")` without assigning the return value, adding latency and an RPC call while keeping the stale `gamestate`.
5. **Stats crash on short/aborted runs (`balatrollm`):** `collector.py:393, 443-452` asserts `len(responses) >= 2` and calls `statistics.stdev(...)` (which raises `StatisticsError` for `n < 2`). If a game ends with 0–1 valid responses, `write_stats` fails silently in `bot.py:173-176` and `bot.py:178` re-invokes `_calculate_stats` outside `try/except`.
6. **Boss Blind highlight interference (`balatrobot`):** `play.lua:65-68` explicitly notes: *"Clear any existing highlights before selecting new cards prevent state pollution. This is a bit of a hack but could interfere with Boss Blind like Cerulean Bell."*
7. **Unknown tool params silently accepted (`balatrobot`):** `validator.lua:79-90` only checks keys declared in `endpoint.schema`, ignoring extra keys (which masks schema drift like `balatrollm` forwarding `reasoning` to game endpoints).

---

## How It Expands Harness Lab's Tradeoff Map

1. **In-process HTTP JSON-RPC vs. stdin/stdout JSON lines ([Phase 2 Bridge](../field/spygame/PLAN.md)):** `balatrobot` embeds an HTTP/1.1 JSON-RPC 2.0 server inside LÖVE's `love.update` loop, buying language-agnostic access, OpenRPC inspectability, and multi-client reuse (`BalatroLLM` and `Evalatro` share the same mod) at the cost of per-frame socket polling and animation/pause synchronization workarounds. A stdin/stdout step-harness bridge avoids networking and animation polling when the game already has a headless step loop, at the cost of tighter process coupling.
2. **Bridge-level vs. client-level information hiding ([`04 · Tool design`](../docs/guides/tool-design.md), [Phase 2](../field/spygame/PLAN.md)):** `balatrobot` serializes raw internal card identity alongside `state.hidden = true`, pushing masking onto clients. That lets one mod serve both oracle debuggers and fair players, but creates a leak surface whenever a client template forgets a `hidden` check (`GAMESTATE.md.jinja:234-236`). Masking inside the bridge prevents leaks by construction, at the cost of needing a separate debug view.
3. **Stateless fresh-turn + harness action window vs. self-authored notes vs. append-only transcript ([`05 · Context`](../docs/guides/long-sessions.md), [Phase 2](../field/spygame/PLAN.md)):** Three distinct options for 100–300 move games now sit on the map: append-only transcript + compaction (`05d`, preserves reasoning and cache prefix, pays growing context), fresh turn + model-written `notes` (`Evalatro`, bounded tokens and preserves intent, drops exact action log), and fresh turn + harness-kept last-10 actions + last error/failure (`BalatroLLM`, bounded tokens and guaranteed factual action log, loses multi-turn intent unless reasoning is wired through).
4. **Per-state tool swapping vs. fixed tool list ([`05 · Caching`](../docs/guides/caching.md), [`07 · Evals`](../docs/guides/evals.md)):** `BalatroLLM` swaps `tools` per game phase (`get_tools(state)`), whereas `Evalatro` sends all 12 tools every turn. Swapping narrows the action space at each step, but fragments prompt-cache prefixes whenever tools precede messages. Which tradeoff wins depends on model illegal-move rate vs. cache-write overhead.
5. **Deterministic code phases vs. hidden policy choices ([Phase 2](../field/spygame/PLAN.md)):** Moving mechanical transitions (`ROUND_EVAL -> cash_out`) into code saves tokens and eliminates trivial errors; moving `BLIND_SELECT -> select` into code crosses into policy ("never skip blinds")—acceptable for a baseline benchmark, but a blind spot for a verification player meant to exercise all game mechanics.
6. **Personas as full-stack data folders vs. system-prompt-only personas ([Phase 2](../field/spygame/PLAN.md)):** `BalatroLLM` customizes three surfaces per persona—strategy prose, inline state alerts (`⚠️ BELOW $25`), and tool descriptions—giving stronger steering at the decision point (matching `07` Stage 2) at the cost of template duplication and schema drift across folders.
7. **Why fake-model loop tests matter even with golden template tests ([`03 · Fake model`](../lessons/03-fake-model/README.md), [`07 · Evals`](../docs/guides/evals.md)):** `BalatroLLM`'s golden tests on `StrategyManager` missed three integration bugs inside `Bot` because `Bot` had no scripted-model unit tests. Replaying full requests through the loop catches glue-code drift that isolated template tests miss.

---

## Related Repos, Papers & Tools Referenced

- **[`besteon/balatrobot`](https://github.com/besteon/balatrobot)** — original upstream Balatro mod that `coder/balatrobot` forked (`balatrobot/README.md:31`).
- **[`coder/balatrobench`](https://github.com/coder/balatrobench)** & **`balatrobench.com`** — benchmark leaderboard and run viewer built on `balatrobot` + `balatrollm` (`balatrollm/README.md:27, 32`).
- **Steamodded (`SMODS`)** — Balatro mod loader required by `balatrobot` (`balatrobot/balatrobot.json:20`).
- **DebugPlus** — optional Balatro debugging mod integrated in `balatrobot/src/lua/utils/debugger.lua:121-141`.
- **OpenRPC** — JSON-RPC 2.0 discovery spec served via `rpc.discover` (`balatrobot/src/lua/utils/openrpc.json`, `dispatcher.lua:147-160`).
- **OpenRouter** — default OpenAI-compatible gateway in `balatrollm/src/balatrollm/config.py:190` and `config/example.yaml:55-75`.
- **[`alesha-pro/evalatro`](../docs/sources.md#alexey-fateev-evalatro)** — shares `coder/balatrobot` as its game server, taking opposite choices on fixed 12-tool list, model-written notes, and explicit hidden-card masking.

## Moved from docs/sources.md (walls step 5)

- **The tool list changes with the game's state** (`get_tools(state)`),
  while the strategy text carries `cache_control`. On Anthropic's API the
  tools come first in the cached prefix, so each state's tool set gets a
  cached prefix of its own, and a state that comes back within the cache's
  lifetime reads its own. The cost is an extra cache write per state, or
  misses when states are far apart, which is a reading to take, not a
  known bug. It also sends requests through an OpenAI-compatible client,
  so whether `cache_control` reaches Anthropic depends on the route.
- **Read with care:** the results are on balatrobench.com and weren't read
  here. Full code inspection also turned up concrete bugs missed because `Bot`
  has no fake-model unit tests (despite golden tests on `StrategyManager`):
  `bot.py:354` omits top-level `reasoning` so `MEMORY.md.jinja:9` renders blank
  reasoning; `_handle_error_call` and `_handle_failed_call` reset each other's
  3-in-a-row abort counter (`bot.py:381-382,401-402`); `SMODS_BOOSTER_OPENED` in
  `GAMESTATE.md.jinja:218-236` leaks face-down hand cards and reads
  `card.value.*` instead of `card.modifier.*`; and `balatrobot`'s `validator.lua`
  silently ignores unknown params while `gamestate.lua` exposes full face-down
  card identity alongside `state.hidden = true`. (Also, `balatrobot` at `e7c6db8`
  already implements `skip` and `get_tag_info`, so `BLIND_SELECT`'s "never skip"
  policy lags the mod.) Personas customize more than prose: `conservative` injects
  inline `⚠️` alerts into `GAMESTATE.md.jinja` and warnings into `TOOLS.json`.
- **For this repo:**
  - Phase 2's bridge: balatrobot is the shape to copy, an API served from
    inside the running game.
  - Phase 2's context: BalatroLLM and Evalatro both drop the transcript,
    and keep different memories. BalatroLLM's harness keeps the last 10
    actions, and Evalatro's model writes its own notes. Compare both with
    05d's strategies.
  - Tools: Evalatro sends all 12 tools every turn and lets the game reject
    illegal moves, and BalatroLLM swaps them by state. That's the "defer or
    mask" row on a game, measured by 05b's cache readings and the
    illegal-move rate.
  - Thread 2: a phase with one right move belongs in code, but "never skips
    blinds" is a policy. A player meant to find balance problems has to be
    able to make that choice.
  - Phase 2's step 7: personas as folders of data.
