# `SWE-agent/mini-swe-agent`: First-Hand Harness Analysis

- **Repository:** [`SWE-agent/mini-swe-agent`](https://github.com/SWE-agent/mini-swe-agent) (v2.4.6, Python >= 3.10, MIT)
- **Pinned commit:** `04d809ceab9df28f9adaed044884180159172930` (`04d809c`, committed `2026-09-03`)
- **Read first-hand:** `2026-11-30` (core `agents/`, `models/`, `environments/`, `config/`, `run/`, `exceptions.py`, and `tests/`)
- **Evidence kind:** *described* (from code & tests) + *measured* (public SWE-bench Verified bash-only leaderboard cited in README; no raw benchmark run logs committed in-repo; outside, SWE-agent team)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Single `bash` tool, stateless per-call subprocess** (`subprocess.Popen` / `docker exec` / `bwrap`, no persistent shell) (`environments/local.py:61-92`, `docker.py`) | Zero shell-prompt-detection heuristics, immune to a command killing the shell session, trivial swap across 7 environment backends, zero packages to install in target containers. | No persistent `cd` or `export` across turns; model must repeat `cd ... &&` or write env files. Impossible to gate individual sub-actions semantically (only regex whitelist over raw command strings). | [`04 · Tool design`](../docs/guides/tool-design.md) (`04c`), [`06 · Control`](../docs/guides/control.md) (`06a`, `06e`) |
| **Completely linear append-only history** (`self.messages.extend(...)`, no compaction, no history processor) (`agents/default.py:88-124`) | Trajectory == exact model input (ideal for debugging, replay, RL/FT without scaffold overfitting); preserves prompt cache prefix naturally. | Unbounded context growth until `ContextWindowExceededError` (in `abort_exceptions`, terminating the run). No built-in compaction or sliding window. | [`01 · Raw calls`](../lessons/01-raw-calls/README.md), [`05 · Caching`](../docs/guides/caching.md), [`05 · Long sessions`](../docs/guides/long-sessions.md) |
| **Exception-driven control flow (`InterruptAgentFlow` hierarchy carrying message dicts)** (`exceptions.py:1-26`, `agents/default.py:96-124`) | Clean 35-line `while True` loop in `DefaultAgent.run()`; uniform trajectory recording because every interrupt (`Submitted`, `LimitsExceeded`, `TimeExceeded`, `FormatError`, `UserInterruption`) carries the exact message(s) to append. | Control flow jumps across layers (`env.execute()` raises `Submitted`, `model.query()` raises `FormatError`). Requires explicit `try/finally` in `InteractiveAgent.execute_actions()` (`interactive.py:129-139`) so partial tool outputs still get paired `tool_result` messages. | [`02 · Agent loop`](../lessons/02-agent-loop/README.md), [`06 · Control`](../docs/guides/control.md) |
| **v2 native tool calling default vs. v1 regex text parsing** (`LitellmModel` vs. `LitellmTextbasedModel`) (`actions_toolcall.py:11-27`, `actions_text.py:15-40`) | Native `BASH_TOOL` supports parallel tool calls (`swebench.yaml:183`), `tool_call_id` pairing, and avoids backtick escaping collisions; text-based fallback (`mswea_bash_command` fence) remains available for models without tool-calling APIs. | README still carries v1-era text ("doesn't even need to use the tool-calling interface", `README.md:42`), while v2 defaults to tool calls (`v2_migration.md:84`). Native message shapes vary across `/completion` vs. `/response` endpoints, complicating trajectory parsers (`v2_migration.md:122-130`). | [`04 · Tool design`](../docs/guides/tool-design.md), [`08 · Providers`](../docs/syllabus.md#08--providers) |
| **Stdout sentinel submission (`echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT` on line 1 with `returncode == 0`)** (`environments/local.py:45-56`, `docker.py:140-151`) | Avoids a second tool schema; works identically in tool-call and text-based modes; submission payload is just remaining stdout lines (e.g., `&& cat patch.txt`). | Fragile coupling to stdout: any accidental printing of the sentinel string on line 1 with exit code 0 terminates the run; `swebench.yaml:106-110` has to warn the model not to combine patch creation with submission. | [`04 · Tool design`](../docs/guides/tool-design.md), [`06 · Control`](../docs/guides/control.md) |
| **Middle-truncation in Jinja `observation_template` (5,000 head + 5,000 tail chars when `>= 10,000`)** (`config/default.yaml:114-141`, `swebench.yaml:131-158`) | Prevents a single noisy command from blowing up context while keeping both error headers and trailing stack traces; tells the model how many chars were elided and how to re-query selectively. | Hard 10k char cliff with no spill-to-disk path; raw output is still persisted in `msg["extra"]["raw_output"]`, so trajectories grow even when model context is capped. | [`04 · Tool design`](../docs/guides/tool-design.md) (`04d`), [`05 · Context`](../docs/guides/long-sessions.md) |
| **Single-breakpoint moving cache control (`set_cache_control(..., mode="default_end")`)** (`models/__init__.py:55-60`, `cache_control.py:15,21,49-67`) | Auto-enabled for Anthropic/Claude models; clears prior markers and marks only the latest message ephemeral so prefix caching advances every turn. | Asserts `len(entry["content"]) == 1` (`cache_control.py:15,21`), which raises `AssertionError` on multi-block content lists (e.g., thinking + text or multimodal); requires a workaround for `role == "tool"` (`cache_control.py:43-46`). | [`05 · Caching`](../docs/guides/caching.md), [`08 · Providers`](../docs/syllabus.md#08--providers) |
| **Interactive 3-mode CLI (`confirm` / `yolo` / `human`) + regex `whitelist_actions`** (`agents/interactive.py:162-167`) | Low-friction local use with live mode switching (`/y`, `/c`, `/u`), `Ctrl-C` steering (`UserInterruption`), and `confirm_exit` for follow-up tasks. | `whitelist_actions` matches raw bash strings via `re.match` (`interactive.py:163`), vulnerable to chained commands (`ls && rm -rf /`) if regexes aren't anchored; `confirm` prompts once per turn batch, not per individual command. | [`06 · Control`](../docs/guides/control.md) (`06a`, `06f`) |
| **Strict cost tracking + global & per-instance limits (`step_limit`, `cost_limit`, `wall_time_limit_seconds`, `GLOBAL_MODEL_STATS`)** (`agents/default.py:132-147`, `models/__init__.py:13-42`) | Hard stop on runaway loops and batch sweeps; `FormatError` still bills the call before raising (`default.py:101-102`). Fails closed (`RuntimeError`) if litellm cannot compute cost unless `cost_tracking="ignore_errors"`. | Local/unregistered models crash by default until `MSWEA_COST_TRACKING=ignore_errors` or a custom `litellm_model_registry` JSON is supplied (`litellm_model.py:115-125`). | [`06 · Control`](../docs/guides/control.md) (`06d`), [`08 · Providers`](../docs/syllabus.md#08--providers) |

---

## Architecture & Concrete Mechanisms

### 1. Exact LOC & Component Decomposition
Despite the README's *"Just some 100 lines of python for the agent class"* (`README.md:26`), v2.4.6 is slightly larger because of Pydantic configs, wall-clock limits, consecutive format-error tracking, and trajectory serialization:
- `src/minisweagent/agents/default.py`: **190 LOC** (`AgentConfig` + `DefaultAgent`; the core `run()` + `step()` + `query()` + `execute_actions()` loop is ~68 lines, `default.py:88-157`).
- `src/minisweagent/agents/interactive.py`: **209 LOC** (`InteractiveAgent` subclass adding `human`/`confirm`/`yolo` modes, `KeyboardInterrupt` steering, `confirm_exit`, and interactive limit extension).
- `src/minisweagent/exceptions.py`: **26 LOC** (`InterruptAgentFlow` base + `Submitted`, `LimitsExceeded`, `TimeExceeded`, `UserInterruption`, `FormatError`).
- `src/minisweagent/models/litellm_model.py`: **164 LOC**; `litellm_textbased_model.py`: **48 LOC**; `environments/local.py`: **92 LOC**; `docker.py`: **161 LOC**; `extra/bubblewrap.py`: **151 LOC**.

All three core seams (`Model`, `Environment`, `Agent`) are structural `typing.Protocol` interfaces (`src/minisweagent/__init__.py:43-80`). In v2, action parsing and observation formatting moved **from `Agent` into `Model`** (`docs/advanced/v2_migration.md:166`), and `cost`/`n_calls` moved **from `Model` into `Agent`** (`v2_migration.md:168`).

### 2. Agent Loop, Limits & Exception Control Flow
`DefaultAgent.run()` (`default.py:88-124`) initializes `self.messages` with rendered `system_template` and `instance_template`, then loops until `self.messages[-1].get("role") == "exit"`:
- `FormatError` bills `e.messages[0]["extra"]["cost"]`, increments `n_consecutive_format_errors`, and appends an `exit` message once `max_consecutive_format_errors` (default `3`, `default.py:32`) is reached.
- `InterruptAgentFlow` appends `*e.messages` uniformly for `Submitted`, `LimitsExceeded`, `TimeExceeded`, and `UserInterruption`.
- Limits are checked before every model call (`default.py:132-147`): `step_limit` (`250` in `swebench.yaml:112`), `cost_limit` (`$3.0` default), `wall_time_limit_seconds`, plus thread-safe `GLOBAL_MODEL_STATS` (`models/__init__.py:13-42`).
- `finally: self.save(self.config.output_path)` (`default.py:120-121`) writes the full `mini-swe-agent-1.1` JSON trajectory on every step.
- Every environment's `_check_finished()` (`local.py:45-56`, `docker.py:140-151`, `bubblewrap.py:119-130`) checks stdout line 1 for `"COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT"` with `returncode == 0` and raises `Submitted`.

### 3. v2 Native Tool Calling vs. v1 Text Parsing
- **v2 Default (`LitellmModel`, `actions_toolcall.py:11-27`):** Passes `tools=[BASH_TOOL]` (`name: "bash"`, required `command` string) with parallel tool calls enabled (`swebench.yaml:183`). `format_toolcall_observation_messages()` (`actions_toolcall.py:79-113`) pads any unexecuted actions after an early interrupt with `not_executed` tool-result messages so every `tool_call_id` stays paired.
- **v2 Responses API (`LitellmResponseModel`, `litellm_response_model.py:29-47`):** Calls `litellm.responses(input=...)` and flattens stored `object == "response"` messages into `output` items on each turn.
- **v1 Legacy (`LitellmTextbasedModel`, `actions_text.py:15-40`):** Extracts commands via `r"```mswea_bash_command\s*\n(.*?)\n```"` (renamed from `` ```bash `` in v2 to avoid prose collisions, `v2_migration.md:48`) and requires `len(actions) == 1`.
- **Truncation-aware format errors:** Both parsers pass `finish_reason` into `format_error_template` (`litellm_model.py:134`, `litellm_textbased_model.py:36`); `mini.yaml:130-131` and `swebench.yaml:160-161` branch on `finish_reason == "length"` to tell the model it hit the output limit rather than giving a generic syntax error.

### 4. Stateless Execution, Output Truncation & Provider Handling
- **7 stateless environment backends** (`environments/__init__.py:8-16`): `local` (`Popen(..., start_new_session=True)` + `os.killpg(..., SIGKILL)` on timeout, `local.py:72-92`), `docker` (detached `sleep 2h` + `docker exec`), `singularity` (`--contain --cleanenv --fakeroot`), `bubblewrap` (experimental, Linux-only; read-only `/usr`, `/bin`, `/lib`, `/lib64`, `/etc`, tmpfs `/tmp`, writable `cwd`, **omits `--unshare-net`**, `bubblewrap.py:38-65`), `contree`, `swerex_docker`, `swerex_modal`.
- **Output truncation:** Jinja `observation_template` (`default.yaml:114-141`, `swebench.yaml:131-158`) keeps full output below 10,000 chars and middle-truncates `>= 10,000` to `5,000` head + `elided_chars` + `5,000` tail.
- **Anthropic quirks & retries:** `_reorder_anthropic_thinking_blocks()` (`anthropic_utils.py:11-28`) moves `thinking`/`redacted_thinking` blocks to the front of assistant `content`. `tenacity.Retrying` (`retry.py:9-25`) retries up to 10 attempts (4–60s exponential backoff), aborting immediately on `ContextWindowExceededError`, `UnsupportedParamsError`, `AuthenticationError`, etc. (`litellm_model.py:50-57`).

---

## Tests, Benchmarks & Verified Limitations

- **Test suite:** **460 `def test_` functions** across `tests/`. Ships three deterministic fake models (`src/minisweagent/models/test_models.py`): `DeterministicModel`, `DeterministicToolcallModel`, and `DeterministicResponseAPIToolcallModel` (with `/sleep`, `/warning`, `{"raise": ...}` test directives, `test_models.py:75-87`), parametrized across all three formats in `tests/agents/test_default.py`.
- **Benchmark claims:** `README.md:28` cites *"Scores >74% on the SWE-bench verified benchmark"*. Runner scripts are in-repo (`run/benchmarks/swebench.py`, `programbench.py`), not raw logs.
- **Verified limitations:**
  1. **No context compaction:** Long runs hit `ContextWindowExceededError` and abort (`litellm_model.py:54`).
  2. **Cache-control multi-block assertion:** `cache_control.py:15,21` asserts `len(entry["content"]) == 1`, raising `AssertionError` on multi-block content (e.g., thinking + text).
  3. **Regex whitelist gating weakness:** `InteractiveAgent._should_ask_confirmation()` uses `re.match(r, action)` on raw bash strings (`interactive.py:163`), inheriting `06a`'s chaining bypasses.
  4. **Bubblewrap keeps host network:** `bubblewrap.py:38-65` omits `--unshare-net`.
  5. **Docs lag v2 slightly:** `README.md:42,71` and `docs/faq.md:33,45` still describe v1's no-tool-calling triple-backtick mode, whereas v2 defaults to native tool calling.

---

## How It Expands Harness Lab's Tradeoff Map

1. **Stateless subprocess bash vs. stateful PTY vs. narrow tools ([`04 · Tool design`](../docs/guides/tool-design.md), [`06 · Control`](../docs/guides/control.md)):** Gives a concrete rationale (`docs/faq.md:102-119`) for stateless `subprocess`/`docker exec` in sandboxed SWE harnesses (no prompt-detection heuristics, shell crashes, or interrupt corruption, trading away persistent `cwd`/env vars).
2. **Exception-as-message control flow ([`02 · Agent loop`](../lessons/02-agent-loop/README.md), [`06 · Control`](../docs/guides/control.md)):** Raising `InterruptAgentFlow(*messages)` from any layer keeps the core loop tiny while guaranteeing every exit/interruption is serialized into the linear transcript, at the cost of `try/finally` pairing discipline.
3. **Model-owned wire protocol vs. harness-canonical messages ([`03 · Fake model`](../lessons/03-fake-model/README.md), [`08 · Providers`](../docs/syllabus.md#08--providers)):** Storing native provider messages (`message["extra"]` sidecar) lets one 190-LOC agent drive Chat Completions, Responses API, and text-based models, at the cost of trajectory parsers handling multiple wire schemas.
4. **Truncation-aware format recovery ([`04 · Tool design`](../docs/guides/tool-design.md), [`08 · Providers`](../docs/syllabus.md#08--providers)):** Branching format errors on `finish_reason == "length"` distinguishes output cutoffs from syntax errors.
5. **Linear history as an RL/FT & caching asset vs. long-session ceiling ([`05 · Caching`](../docs/guides/caching.md), [`05 · Long sessions`](../docs/guides/long-sessions.md)):** Zero history rewriting makes `trajectory == prompt` and keeps prefixes cache-stable for bounded-horizon tasks (`<= 250` steps), but cannot sustain unbounded sessions without a compactor.

---

## Related Repos, Papers & Tools Referenced

- **[`SWE-agent/SWE-agent`](https://github.com/SWE-agent/SWE-agent)** & **SWE-agent paper** (Yang et al., NeurIPS 2024, [arXiv:2405.15793](https://arxiv.org/abs/2405.15793)).
- **[`SWE-bench/SWE-bench`](https://github.com/SWE-bench/SWE-bench)**, **[`SWE-bench/SWE-smith`](https://github.com/SWE-bench/SWE-smith)**, **[`SWE-agent/SWE-ReX`](https://github.com/SWE-agent/SWE-ReX)**, **`CodeClash`**, **`ProgramBench`**.
- **Sandboxes & providers:** `bubblewrap`, Singularity/Apptainer, Docker/Podman, ConTree (`nebius/contree-sdk`), Modal, LiteLLM, OpenRouter.
