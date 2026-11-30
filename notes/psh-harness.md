# Inside `earendil-works/psh`: Agent-Focused Bash 5.3 in Rust & Wasm

*Read first-hand on 2026-11-30 from [`earendil-works/psh`](https://github.com/earendil-works/psh) at commit `234d9a999` (2026-11-22 — extends `/dev/fd/N` process substitution support to all in-process utility file operands).*

---

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Clean-room, non-interactive bash 5.3 interpreter in Rust + 49 in-process utilities (`Mode::Always`)** | Matches bash 5.3 on **701/701** agent-shaped cases and **93.8%** Oils / **90.0%** brush (Linux) while running natively on Windows (no Git Bash/WSL) and Wasm; eliminates `04c`'s fake-shell refusal rate (24 vs. 6 failed commands in `06e`) and GNU/BSD flag drift (`sed -i ''`, `timeout`, `find -printf`). | ~128k LOC of Rust (64k in `psh-utils`), 5.0–11.9 MB native / 4.3–5.5 MB Wasm binary; plain shell loops are ~1.5–3.7× slower than bash; shadowing host tools risks subtle dialect drift. | `04c` (`kit/shell.ts` gaps), `06e` (real vs. fake shell failure counts) |
| **Synchronous, sans-IO stepped engine (`Shell::step(budget)`) with compiler-generated `async fn` vprocs & `Host` trait** | Zero async runtime (no `tokio`); embedder owns the thread/event loop (`pi-env` or JS); clean Wasm ABI without `wasm-bindgen`/Asyncify/JSPI; `Drop`-based cancellation + OS session/Job Object process-tree kills. | Nested commands/functions consume native stack (~3 KiB/level release, ~15 KiB debug → requires 20 MiB native / 16 MiB Wasm stack and `max_depth` 1,000 / 768); sync utility crates (`rg`/`grep`/`fd`/`jq`) need a dual Thread/Inline backend where Wasm pre-buffers stdin (64 MiB cap). | `06e` (`bwrap` per-command OS process), `06d` (cancellation & cleanup) |
| **AST-backed, conservative command classifier (`psh-classify`, `#![no_std]`) sharing option specs with `psh-utils`** | Parses with the exact AST the engine executes; catches **10/10** of `06a`'s write cases (including `sort -o` and `find -fprint`) with **0/5** false positives on `06a`'s reads; classifies **52.1%** of 295k real agent commands as `read_only`. | Explicit non-sandbox (`D036`): **reporting & crash-replay only, not a permission gate**. Static analysis still has edge-case bugs (e.g. attached `sed -e'w out'` bypass in `rules.rs:438-445`) and conservative false-"unknown"s (`rg "$pat"`); requires ~2.6k LOC of per-tool semantic tables. | `06a` (`gates.ts` bash gate leaks), `06e` (allow-list blocked 16/16 reads), `06d` (safe replay) |
| **Fresh shell per `exec` in `pi-env` (no persisted `cd`/vars), while `Shell` API supports persistent state** | Keeps durable crash-replay sound (command effect depends only on its text, not hidden prior state); matches the **46%** corpus rate of agents already prefixing `cd X && ...`. | Drops `cd`, `export`, and functions between calls — though `04c`/`06e` measured *persistent* `cd` causing models to lose track of cwd 12–14 times per 5-run batch. | `04c`, `06e` (`cd` state confusion), `06d` (replay determinism) |
| **Hybrid in-process utilities + transparent `PATH` fallthrough on unknown options** | Avoids `fork` overhead (`seq 200000 \| sort -r \| head -1`: **15 ms** vs. bash **45 ms**), unifies GNU/BSD flags, works over virtual FS/Wasm, and falls through to real host binaries on unimplemented flags instead of failing silently. | In Wasm/sandbox there is no host binary to fall through to, so external toolchains (`git`, `python3`, `cargo`, `node`) return 127 unless supplied in JS (`MemHost.command`). | `04c` (`kit/shell.ts` hard failures), `06e` (real `/usr` includes `python3`) |
| **Committed GNU bash 5.3 golden recordings + 26k shape skeletons + ratcheted expected-failure lists (L0–L5)** | Fast, deterministic, cross-platform regression tests (Linux/macOS/Windows/Wasm) with no Docker/bash needed at test time; dual GNU+BSD goldens in L4 force explicit dialect choices; `skip` cases excluded from denominators. | Goldens freeze one pinned container snapshot; L6 random-cancel stress/fuzzing is not yet built. | `07` (trace-based re-grading & unsaturated evals), `03` (golden fixtures) |

---

## 1. Architecture & Why an Agent-Specific Bash

`psh` occupies a distinct point between Harness Lab's two shells:
- **vs. `kit/shell.ts` (`04c`)**: `kit/shell.ts` is a 417-line regex/string fake shell over an in-memory `Map` with 15 read-only commands and no loops, redirections, `sed`, `awk`, or external processes. `psh`'s own corpus study (`research/README.md:25-27`) notes why a pure fake shell isn't enough for coding agents: *"A builtin set of about 117 names could run 37.6% of commands entirely in-process. With one external program allowed, that rises to 85%... A sandbox-only shell is not enough. Real processes are mandatory."*
- **vs. Bubblewrap `bash` (`06e`)**: [`lessons/06-control/sandbox.ts`](../lessons/06-control/sandbox.ts) provides real OS/cgroup isolation on Linux, which `psh` **explicitly does not provide** (`docs/guide/classify.md:7`: *"psh is not a sandbox"*). Conversely, `psh` runs identically across macOS, Linux, Windows, and Wasm, unifies GNU/BSD utility flags, guarantees process-tree cleanup, and exposes the exact AST it executes.

### Crate Layout & Stepped Engine (`ARCH.md:44-82`, `crates/psh-engine/src/`)
10 Rust crates (~128k LOC, 43 third-party crates, `#![forbid(unsafe_code)]` outside `psh-os` and `psh-wasm` exports):
- **Zero-dep `#![no_std]` + `alloc` core:** `psh-syntax` (10.5k LOC byte lexer + recursive-descent arena parser with `u32` byte spans), `psh-regex` (linear-time POSIX ERE/BRE + GNU extensions), `psh-classify` (5.1k LOC AST classifier).
- **Sans-IO stepped execution (`crates/psh-engine/src/lib.rs:22-23,69-80,176-224`, `sched.rs:1-85,269-286`):**
  - *"Every side effect goes through a [`Host`]; the engine waits only through `std::task::Waker`s, never by blocking the thread, and runs no threads itself."*
  - `Shell::step(budget)` returns `Done(i32)`, `Blocked`, `Yield`, or `Idle`. `Shell` is `!Send`; a `Send + Sync` `ControlHandle` delivers cancellation, pause, and Linux signals via atomics.
  - Recursive AST execution uses Rust `async fn` boxed futures (`LocalBoxFuture`) so virtual processes (`Vp`: subshells, pipelines, `$(...)`, `<(...)`, `&` jobs) can suspend mid-word (e.g. `"${x:=a}$(cmd)"`). Cancellation calls `drop_all()`, triggering `Drop` cleanup of files, pipes, and OS process trees (Unix `SETSID` + `waitid(WEXITED | WNOWAIT)`; Windows `CreateProcessW` suspended → Job Object with no breakaway).
  - **Zero-copy pipe promotion (`ARCH.md:190-200`):** Vproc-to-vproc pipes use 64 KiB in-memory buffers; when two external processes connect via a pipe, `psh` promotes it to a real OS pipe so `ext1 | ext2` streams directly through the kernel.

### 49 In-Process Utilities, Fallthrough & Wasm (`crates/psh-utils/`, `crates/psh-wasm/`)
- **49 utilities / 58 names** (`crates/psh-utils/src/lib.rs:79-381`): text (`cat`, `head`, `tail`, `wc`, `cut`, `paste`, `tr`, `sort`, `uniq`, `comm`, `nl`, `tee`, `seq`), interpreters (`awk` from GoAWK, `sed`, `jq` on `jaq`), search (`grep`, `rg` from ripgrep 15.2, `fd` 10.5, `find`), files (`ls`, `stat`, `du`, `cp`, `mv`, `rm`, `ln`, `mkdir`, `touch`, `chmod`, `mktemp`), wrappers (`env`, `xargs`, `timeout`), diff/hash/misc (`diff`, `cmp`, `sha*sum`, `base64`, `which`, `date`).
- **Transparent option fallthrough (`crates/psh-engine/src/util.rs:745-764`):** Unrecognized flags invoke `UtilCtx::run_program(argv)` to run the host's real binary on `PATH` (or exit `2` with a clear message in sandbox/Wasm mode).
- **Dual sync utility backend (`crates/psh-engine/src/util/blocking.rs:1-120`):** Synchronous crates (`rg`, `grep`, `fd`, `jq`) run on a worker thread with a 1 MiB backpressure queue natively (so `rg x | head -1` stops on `EPIPE`), or inline on the engine thread in Wasm / virtual FS (pre-reading stdin up to 64 MiB).
- **Wasm ABI (`crates/psh-wasm/src/lib.rs:1-160`, `js/psh.mjs`):** Two modules (`psh-parser.wasm` at ~411 KB / 157 KB gz; `psh.wasm` at ~5.53 MB / 1.91 MB gz + 16 MiB stack) using a plain `extern "C"` ABI (zero `wasm-bindgen`/Asyncify/JSPI) with an in-memory POSIX `MemFs` and JS-supplied external commands (`host.command`).

---

## 2. Classifier Deep Dive (`crates/psh-classify/`)

### Categories & `read_only()` (`category.rs:7-105`, `lib.rs:72-74`)
An 8-bit bitset ordered lowest-to-highest priority: `Read` < `Network` < `Build` < `LongRunning` < `Mutate` < `Vcs` < `Install` < `Unknown`. (There is no separate `destructive` category; `rm -rf /` is `Mutate`.)
```rust
pub fn read_only(&self) -> bool {
    self.error.is_none() && self.categories.read_only() && self.writes.is_empty()
}
```

### What `psh-classify` Catches (vs. `06a` & `06e` Gates)
- **Full AST walk (`walk.rs:107-664`):** Walks every branch of `if`/`for`/`while`/`case`, pipelines, subshells, `$(...)`, backticks, `<(...)`, parameter-expansion defaults (`${x:-$(rm -rf /)}`), redirections (filtering harmless `/dev/null`, `2>&1`, `/dev/fd/N`), and re-parses literal strings passed to `bash -c`/`eval`/`trap`/`alias`/here-docs up to `MAX_DEPTH = 8`. Non-literal shell strings or piped stdin (`curl ... | sh`, `base64 -d | sh`) → `Unknown`.
- **Per-utility effect tables (`utils.rs`, `rules.rs`, `sed.rs`, `sqlite.rs`):**
  - `sort -o FILE` → `Mutate` + `writes`; `sort --compress-program` → `Unknown`.
  - `uniq in out` / `xxd in out` → 2nd operand marks `Mutate` + `writes`.
  - `find -delete` / `-fprint` / `-fls` → `Mutate`; `-exec` extracts the inner command and flags `Unknown` if `{}` is spliced into a shell `-c` string (`find . -exec sh -c 'echo {}' \;` → `Unknown`, while `find . -exec sh -c 'echo "$1"' _ {} \;` → `Read`).
  - `sed` mini-parser flags `w`/`W`/`s///w` (`Mutate`) and `e`/`s///e` (`Unknown`); `awk` flags `system`, `fflush`, pipes, and `print >` (`Unknown`); `sqlite3` parses literal SQL & dot-commands (`SELECT` → `Read`; `INSERT`/write pragmas → `Mutate`; `.shell`/`ATTACH`/`load_extension` → `Unknown`).
- **Conservative dynamic guards:** Dynamic args that `may_be_option()` on any utility with write/unknown flags → `Unknown` (`rg -n "$pat" src` → `Unknown`, while `"src/$f"` → `Read`); single-value literal `$VAR` tracking disables globally if `eval`/`source`/`trap`/`alias`/`declare -n` appears (`vars.rs:194,261`); any function/alias poisons calls to that name; assigning dangerous env vars (`PATH`, `LD_*`, `BASH_ENV`, `NODE_OPTIONS`, `GIT_SSH_COMMAND`, `PAGER`, `EDITOR`, `RUSTC_WRAPPER`) → `Unknown`.
- **Score against Harness Lab `06a`'s 15 `SHELL_CASES` (`lessons/06-control/gates.ts:137-155`):** Catches **10/10 writes** (including `sort -o` and `find -fprint` that slipped past `06a`'s allow-list) with **0/5 false blocks** on reads (including `2>/dev/null` and read-only `awk`). On `06e`'s real commands, allows `cd tickets && ls` and read `for` loops (where `06e`'s allow-list blocked 16/16 harmless reads) while still flagging `xargs sh -c` as `Unknown`.

### Concrete Code-Level Bypass Found & Decision `D036`
In `crates/psh-classify/src/rules.rs:438-445`:
```rust
} else if s.script_given && matches!(name, "sed") {
    for (i, a) in args.iter().enumerate().skip(start) {
        if matches!(a.value.as_deref(), Some("-e" | "--expression")) && i + 1 < args.len() {
            script_check(name, args, i + 1, &mut o);
        }
    }
}
```
When a script is passed as an **attached** option (`sed -e'w out.txt' f`, `sed -e'1e rm -rf /' f`, `sed -ne 'w out' f`, or `sed --expression='w out.txt' f`), `scan()` sets `s.script_given = true` (skipping the positional script check) while line 441 only matches exact standalone `"-e"` / `"--expression"` tokens—so `script_check` never runs and the command is misclassified as `Read`.

In Decision `D036` (`docs/decisions.md:2729-2734`, 2026-11-08), `psh` scoped the classifier specifically to reporting and replay rather than exec-time permission gating:
> *"psh is not a sandbox and Pi will not build a permission policy on it. The classifier exists to help reporting... The planned exec-time approval hook is dropped."*

That leaves AST classification as a useful option for UX summaries, crash-replay triage, or low-stakes prompt reduction where occasional edge cases are acceptable, while OS sandboxes or typed tools remain the stronger pick when a hard security boundary is required.

---

## 3. Benchmarks & Conformance (`docs/guide/status.md`, `3475d0aa`)

| Layer | Active | Linux Pass | macOS Pass | Windows Pass |
|---|---:|---:|---:|---:|
| **L0 parse** (`bash -n` + round-trip) | 34,598 | **100%** | **100%** | — |
| **L1 Oils spec** | 2,511 | **93.8%** | **91.7%** | **85%** |
| **L2 brush cases** | 3,171 | **90.0%** | **88.8%** | **81%** |
| **L3 agent-shaped** | 701 | **100%** | **99.7%** | **40%** |
| **L4 utilities** (GNU + BSD goldens) | 994 | **100%** | **100%** | **82%** (433) |

- **Speed (Apple M5 Max vs. bash 5.3):** `-c true` **2.9 ms** vs. 4.4 ms; `x=$(echo hi)` ×200 **5 ms** vs. 148 ms (no `fork`); `seq 200000 | sort -r | head -1` **15 ms** vs. 45 ms; tight `for` loop ×100k **137 ms** vs. 89 ms.
- **Oils landscape comparison (`research/README.md:91-99`, 2,738 cases):** `psh` 93.8% (active), `brush` 82.4%, `mvdan/sh` 64.9%, `yash-rs` 44.1%, `deno_task_shell` 13.5%, `Bun Shell` 10.5%.

---

## 4. How `psh` Expands the Tradeoff Map (`04c`, `06a`, `06e`, `07`)

1. **AST classification vs. opaque bash strings (`04c`, `06a`, `06e`):** With a shared AST + utility tables, ~52.1% of real agent bash calls classify as `read_only`, catching `sort -o`/`find -fprint` without `06e`'s read false positives. That opens up an option for UI summaries, crash-replay safety (`06d`), and softer prompt-reduction heuristics, while OS sandboxes or dedicated typed tools remain the pick when a hard boundary is needed (as illustrated by `D036` and the `sed -e'...'` edge case).
2. **Stateless `exec` vs. persistent `cd` sessions (`04c`, `06e`, `06d`):** `pi-env`'s `psh` design (`D026`, `docs/guide/pi.md:90-94`) favors a fresh shell per `exec` (no persisted `cd`/vars) because 46% of real agent commands already write `cd dir && ...` and stateless calls keep crash replay sound. Persistent `cd`/env remains an option for interactive sessions with expensive shell setup, and `04c`/`06e` (where models lost track of persistent `cd` 12–14 times per 5-run batch) gives us a clean setup to measure both options side by side.
3. **A third shell option between fake shells (`04c`) and OS-sandboxed bash (`06e`):** `psh.wasm` over `MemHost` delivers full bash 5.3 + 49 real-grade utilities (`rg`, `fd`, `jq`, `awk`, `sed`) in memory with zero Linux/bwrap dependency and zero OS blast radius—fitting read/edit/explore tasks well, while OS sandboxes stay necessary when agents need real host toolchains (`git`, `python3`, `cargo`).
4. **Cross-platform utility dialects (`06e`):** Across 295k real agent commands (`research/README.md:29-35`), agents mix GNU (`timeout`, `find -printf`, `grep -P`) and BSD (`sed -i ''`: 5,307 BSD vs. 144 GNU) idioms on the same host, and Windows process-tree kills/quoting are a primary driver for owning the shell.

---

## 5. Related Repos & External References Found in `psh`

- **Shell implementations studied:** **Oils / OSH** (`oils.pub`), **`reubeno/brush`** (MIT; L2 suite + AST vocabulary; rejected as runtime dep due to `tokio`), **`can1357/oh-my-pi`** (MIT; `pi-shell` OS spawn/readiness adapted; 330k-line bash engine avoided over GPLv3 clean-room risk), **`vercel-labs/just-bash`** (Apache-2.0 TS virtual-FS shell, ~80 commands, 355 KB gz, ~83% Oils subset, no real processes/streaming/traps — analyzed in `research/just-bash.md`), **`mvdan/sh`**, **`deno_task_shell`**, **Bun Shell**.
- **Ported/vendored utility foundations:** **`BurntSushi/ripgrep`**, **`sharkdp/fd`**, **`benhoyt/goawk`**, **`01mf02/jaq`** + **`jqlang/jq`**, **`uutils/coreutils`**.
