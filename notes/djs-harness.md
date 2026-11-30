# Inside `earendil-works/djs`: Durable `no_std` Rust/Wasm JS/TS Engine for Codemode

*Read first-hand on 2026-11-30 from [`earendil-works/djs`](https://github.com/earendil-works/djs) at commit `21eda41a0` (tag `v0.3.1`, 2026-11-30).*

---

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Single contiguous `u32`-offset arena (`Vec<u8>`) + prebuilt 192 KB base image** (`heap/arena.rs`, `js/src/reader.ts`) | **0.08 ms** fresh VM startup (vs. 0.24 ms `quickjs-wasi`), **0.5 MiB** idle RAM, **5.5–8.7× faster** outbound data reads straight out of wasm linear memory with zero extra VM allocation; pointer-free arena copying. | Untyped `u32` offsets (checked by verifier/stress tests rather than Rust's borrow checker); 4 GiB wasm32 ceiling (~1 GiB practical cap with semi-space GC); shipped wasm uses `unsafe-heap` (drops bounds checks to save ~24% instructions, relying on wasm instance isolation). | `06e` (per-run isolation vs. OS bubblewrap), `07` (codemode runtime latency) |
| **Stackless, non-recursive interpreter + fuel counter + uncatchable `djs_interrupt` poll** (`interp/run.rs`, `run/suspend.rs`, `heap/work.rs`) | Cleanly suspends/resumes between any two instructions (even inside `map`, getters, regex backtracking, or 10k-deep JS recursion); polls `env.djs_interrupt` every 64K work units (~0.1 ms) so `/(a+)+$/` never hangs the host thread (unlike Psychoscript). | Cannot recurse from Rust into JS (re-entrant builtins must be bytecode, `@native` state machines, or `Retry`/`PushResult` frame continuations); tiny builtin calls (`trim`, `slice`, `Map.set`) are 15–53% slower than QuickJS C calls. | `06d` (hard limits & clean stops), `06e` (runaway script containment) |
| **Logical named-field snapshots at idle points + source recompilation with dual bytecode hashes** (`vm/snapshot/`) | Survives process restarts *and* engine upgrades across renumbered opcodes/intrinsics/atoms and changed code of non-waiting closures (~3.1k LOC vs. ~26.5k LOC for retired continuation dumps; ~2.4–2.6 KB small pause, ~50 µs export / ~189 µs import). | Can only snapshot at **idle points** (empty stack/jobs/inbox); refuses snapshots if a *waiting* function's bytecode changed (falls back to deterministic replay from recorded `deliveries`); refuses `WeakRef`, `FinalizationRegistry`, and mutated builtins (`frozenBuiltins: true`). | `06d` (crash recovery & replay), `07` (durable codemode) |
| **Single-pass AST-less compiler with inline TypeScript erasure** (`compiler/parser.rs`, `ts.rs`) | Runs model-written TypeScript directly (including `enum`, `namespace`, parameter properties, TC39 decorators) with near-zero compile overhead and no external transpile step. | No type checking; no JSX or cross-file `const enum`; no whole-function AST optimizations (escape analysis, inlining); lexer must speculatively scan/rewind to disambiguate `<T>`, arrows, and destructuring. | `04c` / `07` (models writing typed glue scripts) |
| **Host-driven async tool calls + `frozenBuiltins` + `jsonBoundary`** (`js/src/sandbox.ts`, `docs/guide/pi.md`) | Tool calls remain **typed, named, interceptable host calls** (`tools.read`, `@mcp/github#search`) that fan out via `Promise.all` and can be gated/logged by call ID—fixing `bash`'s opacity while giving the model full JS/TS control flow. | 1,000 tiny tool calls pay VM exit/re-entry overhead (1.94 ms vs. QuickJS 1.69 ms); strict-only JS subset (no sloppy mode, direct `eval`, `Intl`, `Temporal`, timers, I/O, or ES modules in wasm). | `04c` (one general tool vs. narrow tools), `06a`/`06e` (gating vs. sandboxing) |
| **Opt-in deterministic mode (virtual clock, seeded PRNG, strong weak refs, ordered `deliveries` log)** (`docs/guide/determinism.md`) | Byte-identical heaps across native & wasm and any fuel slicing; exact replay (`sandbox.replay(journal)`) and cross-build fallback (`begin(code, params, { deliveries })`) with automatic divergence detection (`SandboxError("diverged")`). | Must be opted into upfront; `Date.now()`/`performance.now()` advance only on async deliveries; `WeakRef` becomes strong; Map/Set rehash after every GC; fallback replay re-executes sync host functions (`text`, `store`, `console`). | `06d` (journal + replay & divergence checks), `03` (deterministic replay testing) |

---

## 1. Architecture & Why `pi` Is Replacing QuickJS

`djs` is a `#![no_std]` + `alloc` Rust JS/TS engine targeting `wasm32-unknown-unknown`, designed to replace `quickjs-wasi` in `pi`'s **codemode** (and also embedded natively inside `gondolin-hooks-djs` for Tier-2 HTTP policy hooks). Per `docs/guide/pi.md:3-12` and `docs/guide/benchmarks.md`, it addresses five bottlenecks of QuickJS in agent codemode:
1. **Zero-copy outbound data reads (`js/src/reader.ts:1-120`)**: Reads 64-bit NaN-boxed values straight out of wasm linear memory using offsets generated into `js/src/layout.generated.ts` (5.5–8.7× faster than QuickJS JSON serialization, 0 extra VM memory). Large inbound strings/bytes bypass staging via `vm_string_reserve` / `vm_bytes_reserve` (`docs/guide/host.md:278-305`).
2. **Single contiguous `u32`-offset arena (`heap/arena.rs:13-33`)**: Every cell is 8-byte aligned from offset `0`; allocation bumps into a 16 KiB `ZERO_AHEAD` frontier and never collects inline (setting `gc_pending = true` for safepoint collection, `heap/mod.rs:597-609`). A fresh VM is a memcpy of the prebuilt 192 KB base image (`Vm::from_base_vec`, **0.08 ms**).
3. **Single-pass AST-less compiler with inline TS erasure (`compiler/parser.rs:87-160`, `ts.rs:128-175`)**: Emits phase-1 stack bytecode directly, resolves captured locals into heap `BoxCell`s in one post-pass (`compiler/resolve.rs`) so closures never point into stack frames, and settles TS/JS ambiguities via lexer-only rewind (`ts_try`/`ts_lookahead`). `djs strip-types` matches Bloomberg's `ts-blank-space` byte-for-byte.
4. **Stackless non-recursive interpreter (`interp/run.rs:1-16,1285-1388`)**: *"It never recurses on the Rust stack: a JS call pushes a frame record on the arena value stack and continues the loop."* Re-entrant operations (getters, Proxies, iterators) push arena frames with `Continuation` tags (`PushResult`, `Retry`, `Each`) instead of recursing in Rust. Of 459 builtins, most run as ordinary suspendable bytecode, 8 are `@native` Rust state machines (`sort`), and 50 have `@fast` leaf paths.
5. **Minimal unsafe surface (`crates/djs-core/src/lib.rs:4-15`)**: `#![forbid(unsafe_code)]` except two isolated opt-in features: unchecked arena loads/stores (`unsafe-heap`, wasm build only) and the single `env.djs_interrupt` import (`host-interrupt`).

---

## 2. Suspend / Snapshot / Resume Deep Dive

### Mid-Script Suspension & Macrotask Inbox (`interp/run.rs:790-816`, `run/suspend.rs:186-205`, `run/promise.rs:708-780`)
- **Async host calls (`OBJ_HOST_ASYNC != 0`)**: Allocate a pending `Promise`, record an open `HostCall` cell in the heap, and return the promise immediately so scripts can fire parallel calls via `Promise.all`.
- **Frame copying on `await`**: `suspend_frame` copies `stack[bp..sp)` into a `ValueArray` inside an `ObjectClass::Generator` object alongside `pc`, `hp - bp`, and `state = AWAITING`, then pops the frame. Because captured variables live in heap `BoxCell`s, the suspended frame has zero absolute stack pointers.
- **Reaching `Status::Idle`**: Host tool resolutions enter `Interp::INBOX`. `run()` drains the JS microtask queue (`Roots::JOBS`), pops one inbox settlement, drains microtasks again, and returns `Status::Idle` when `SP == 0`, `JOBS` is empty, and `INBOX` is empty (leaving only open async `HostCall`s).

### Logical Snapshots Across Process Crashes *and* Engine Upgrades (`vm/snapshot/`)
`djs` separates build-bound raw arena `images` (`Vm::image()`) from **logical snapshots** (`DJSNAP` v2, `vm/snapshot/mod.rs:8-61`), which replaced a retired ~26.5k LOC JS continuation-dumper (`docs/heap-snapshots-revisited.md:3-55`):
- **Idle-only gate (`export.rs:156-184`, `schema.rs:41`):** Refuses unless `RunState` is `Idle | Done | Threw`, `JOBS`/`INBOX`/`SP` are empty, `!h.prefix_written()` (no mutated builtins), and no `WeakRef`/`FinalizationRegistry` exists.
- **Named-field records, never compiled code (`vm/snapshot/mod.rs`, `import.rs:622-679`, `hash.rs:30-173`):**
  - Serializes self-describing sections (types, strings, builtins by registry path, intrinsics by name, host functions/values by identity so `ALL_TOOLS` and `tools` are *never* duplicated into snapshots, script sources, function byte spans + hashes, live records above `base_end`, VM fuel/clock/PRNG/open calls + host-attached JSON `states`).
  - On load, `djs` recompiles every script from source, verifies **waiting functions** (`pinned == true`) with `template_hash` (opcode names, byte offsets, immediates, exception tables) and **non-waiting closures** (`pinned == false`) only with `interface_hash` (params/captures)—so engine upgrades freely optimize non-waiting closures. Before executing a single instruction, `check.rs:281-371` verifies every suspended `Generator` frame's `pc` and operand stack depth plus full `Heap::verify`.
  - Empirically, across 196 merges of `djs`, fine-grained keys broke only **6 times** vs. ~75% for build-keyed snapshots like Psychoscript (`docs/heap-snapshots-revisited.md:29-33`).
- **Cross-build refusal fallback (`js/src/sandbox.ts:1340-1382`):** When a newer build *does* refuse a snapshot, `pi` re-runs deterministically from `deliveries` saved alongside the snapshot (`sandbox.begin(code, params, { deliveries })`), answering async calls from the log and throwing `SandboxError("diverged")` if calls/args differ.

### What the Host *Still* Owns for External Side Effects
`djs` preserves VM memory, **not** external-world consistency (`docs/guide/pi.md:19-24,48-62`, `docs/guide/determinism.md:135-139`):
1. **Before-dispatch snapshotting & call-ID keys:** If the host crashes after a tool runs externally but before the next snapshot records settlement, the snapshot still lists `call.id` as open—so the host (and downstream tool) must deduplicate or re-attach by `call.id` / idempotency key (validating Harness Lab `06d`!).
2. **Sync side effects during fallback replay:** During a refused-snapshot `deliveries` re-run, async host calls are skipped, **but sync host calls (`text`, `image`, `store`, `console.*`) execute again**, so the host must stub or suppress duplicate sync outputs.
3. **In-flight cancellation on early exit:** Returning early or calling `exit()` (`RunExit`) leaves still-running async calls in `run.dropped`, which the host must cancel via `AbortSignal`.
4. **External world drift:** Files, tickets, or balances outside the VM can change while a script sits snapshotted.

---

## 3. Determinism, Resource Caps & Sandboxing

- **Determinism (`docs/guide/determinism.md`, `vm/mod.rs:348-366`):** Host injects virtual clock (`startedAt`, advancing only on `vm_resolve_host_call_at`), seeded `xorshift64*` PRNG (also seeding flood-resistant string/Map hash keys), deterministic safepoint GC, post-GC Map/Set rehashing, and strong `WeakRef`s; `vm_canonical_hash` verifies byte-identical heap graphs across native & wasm.
- **Fuel, work debt, and uncatchable interrupts (`heap/work.rs:30-141`, `docs/guide/limits.md`):** Opcodes cost 0–5 fuel; leaf ops (`JSON.parse`, `sort`, `split`, regex backtracking) charge in 1/16ths and enforce `work_limit` (`OUT_OF_BUDGET`). The single wasm import `env.djs_interrupt()` is polled every 65,536 work units (~0.1 ms) and returns uncatchable `Status::INTERRUPTED`.
- **Memory & stack caps (`arena.rs:244-252`, `heap/mod.rs:592-594`):** `memoryLimit` reserves `min(cap/32, 1 MiB)` for catchable OOM handlers (or `fatal_out_of_memory: true` for policy embedders like Gondolin); native scratch buffers are bounded by `heap.room()`; value stack capped at 1M slots (8 MiB), parser depth at 550.
- **Zero-prelude guardrails (`docs/guide/language.md:226-246`, `js/test/durable.test.ts:123-160`):** `frozenBuiltins: true` blocks prototype mutation natively; `jsonBoundary` rejects cycles/BigInts/functions at the call site; `missingMember` hints throw "did you mean..." on typoed `tools.<name>` reads (`04b`!).

---

## 4. Conformance, Size & Benchmarks (`docs/guide/status.md`, `benchmarks.md`)

- **Conformance:** **39,325 / 39,365 active test262 tests (99.9%)** (14,232 skipped by design: `noStrict`, `intl402`, `annexB`, `Temporal`, `SharedArrayBuffer`, `direct-eval`, TCO); **654 / 665** match `dquickts` differentially.
- **Binary size:** `djs_wasm.wasm` is **1,163 KB** raw / **499 KB** gzip / **419 KB** brotli (192 KB base image compresses to 45 KB in custom section `djs_base`; Unicode tables lazy-loaded).
- **Speed & startup (geomean across 9 harvested `pi` codemode clusters, `djs` = 1.00×):**
  - Startup & idle RAM: `djs` **0.08 ms / 0.5 MiB** vs. `quickjs-wasi` 0.24 ms / 1.3 MiB, `quickjs-emscripten` 0.24 ms / 16.0 MiB, `monty` (Python) 0.56 ms / 3.9 MiB.
  - Workload runtime: `djs` **1.00×** | `QuickJS` 1.41× | `QuickJS-NG` 1.44× | `quickjs-wasi` 1.62× | `Psychoscript` 1.64× | `quickjs-emscripten` 1.94× | `monty` 2.16×.
  - Bridge throughput: **3.0–3.3× faster inbound** and **5.5–8.7× faster outbound** than QuickJS / `quickjs-wasi` (`edit a 1 MB file`: **0.237 ms** vs. 1.7 ms `quickjs-wasi`). Loses slightly on 1,000 tiny calls (`1.94 ms` vs. QuickJS `1.69 ms`).
- **Runaway-script trap suite (9 traps, 1 s / 64 MiB cap, `benchmarks.md:503-557`):**
  - `djs` and `quickjs-wasi` pass **9/9**. `quickjs-emscripten` overshoots 64 MiB to **358 MiB**; Bellard's QuickJS drops interrupted promise jobs; **`Psychoscript` (pure JS) blows past 64 MiB to 1,337–1,420 MiB RSS and permanently hangs the host Node thread on `/(a+)+$/` backtracking** (killed at 10 s).

---

## 5. How `djs` Expands the Tradeoff Map (`04c`, `06d`, `06e`, `07`)

1. **Adds a third tool-surface option alongside narrow typed tools and raw `bash` (`04c`, `06a`, `07`):** Codemode over typed host tools lets the model write loops, filters, `Promise.all`, and exact counting inside a wasm sandbox while every external effect still crosses `run.calls` as a named, schema-validated `{ id, fn, args }` call that a `before`-hook can gate (`06a`). Directly testable alongside narrow tools, deferred tool search, and `bash` in `07`'s tool-count eval.
2. **Sub-turn VM snapshots vs. turn-level journal replay (`06d`):** Logical heap snapshots add a sub-turn recovery option—preserving local script variables and in-flight `Promise.all` state across multi-minute waits without re-calling the LLM—while pairing with `06d`'s rule that external side-effect safety still lives in call-ID / idempotency keys.
3. **Wasm linear-memory VMs (`djs`) vs. host-process JS interpreters (`psychoscript`) (`06e`):** Each option accepts different tradeoffs. A pure-JS interpreter like `psychoscript` avoids a Wasm binary footprint and benefits from zero-copy host strings on short, trusted scripts (`0.175 ms` vs. `0.237 ms` on `edit 1 MB file`), while `djs`'s runaway-trap benchmarks show that when running untrusted or unbounded model code, Wasm linear memory + fuel-polled regex interruption avoids the 1.4 GiB RSS spikes and `/(a+)+$/` host-thread hangs seen without linear-memory/regex bounds.

---

## 6. Related Repos & References Found in `djs`

- **`earendil-works/pi`** (branch `djs-durable`, source of ~3,000 harvested codemode scripts), **`earendil-works/dquickts`** (QuickJS+TS differential oracle), and **`earendil-works/gondolin`** (embeds `djs` for Tier-2 HTTP policy hooks).
- **`psychoscript`** (`opencode` / Anomaly — benchmarked & inspired `djs`'s named-record + source-recompile snapshot design), **`@pydantic/monty`** (Rust/Wasm Python codemode engine, 4.8 MB brotli wasm), **`quickjs-wasi`** / **QuickJS** / **QuickJS-NG** / **`quickjs-emscripten`**.
- **`piccolo`** (kyren's stackless Rust Lua VM — suspension model reference), **`pico`** (arena-based codemode VM compared in `docs/lessons-from-pico.md`), and Bloomberg's **`ts-blank-space`** (TS erasure oracle).
