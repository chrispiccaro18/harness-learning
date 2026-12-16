# Code mode & isolated execution: when the model writes code to call tools

**The question:** your catalog has grown past 100 tools, or a single user
question has to page through lists and join several tables. Should you still
send tool schemas directly, disclose them lazily, hand the model `bash`, or let
it write short JavaScript programs (`execute_code`) against typed host tools —
and how do you isolate that sandbox without handing it your API keys?

**Short answer:** for small catalogs (`<= 40` tools) and 1–2 calls per question,
keep narrow tools up front with caching ([tool design](tool-design.md)). When
catalogs pass `100+` tools **and** tasks chain loops or cross-table joins, expose
`[search_tools, execute_code]` (**code mode**) over a zero-env `Worker` +
frozen-intrinsic `vm` JSON-RPC isolate (`11a`, `11b`): it cut total prompt
tokens `2.3×`, cost `2.0×`, and latency `1.6×` against 120 upfront schemas while
keeping every external call named and interceptable. If you stay with direct
tool calls on a huge catalog, disclose schemas inline behind a fixed tool list
(`inline-disclose`) rather than mutating `request.tools` per turn
(`dynamic-bind`), which invalidates the prompt cache from byte 0 (`11a`). Never
put real API keys in the sandbox environment: mediate HTTP on the host
(`placeholder-proxy` or `zero-secret-callback`) **and** gate state-changing
endpoints against trusted host records (`callback+policy-gate`), because
credential-free proxies alone do not stop confused-deputy actions on allowed
hosts (`11c`).

## Delivering 100+ tools and multi-step joins

Measured across two multi-step tasks on a 60-ticket paginated desk + 12-account
SLA/billing/ledger catalog (`120` tools across 12 namespaces, ~4.5k-token cached
handbook, `claude-haiku-5-5`, 4 runs/arm in `11a`):

| option | use it when | avoid it when | measured (`120` tools, 2 join/page tasks) |
|---|---|---|---|
| **Code mode** (`[search_tools, execute_code]` + TS signatures) | Catalogs are `100+` tools, or tasks loop over pages, filter bodies, and join tables where intermediate rows don't belong in LLM context. | You have `<= 40` tools and 1-call lookups (no turn gap to save), or you can't run an isolated JS worker/Wasm VM. | **seen in 4 of 4** (`2×2`), `3.3` turns, `36,312` in tok, **`$0.0028`**, **`7.2s`** (`2.0×` cheaper & `1.6×` faster than upfront) |
| **`bash` over tidy files** (`04c` / `kit/shell.ts` / `06e`) | Your data already lives in clean text/TSV/Markdown files and prototyping speed matters. | Data comes from live authenticated APIs, or you must gate individual mutations by schema (`06a`). | **seen in 4 of 4** (`2×2`), `6.0` turns, `60,381` in tok (`79.5%` cached), `$0.0032`, `11.4s` |
| **Inline tool disclosure** (`[search_tools, call_tool]`, `deepagents` style) | You want ordinary per-call tool invocations over `100–1,000` tools **without** breaking the prompt cache prefix. | Tasks fan out across dozens of items (every intermediate result still enters the transcript, inflating output tokens and latency). | **seen in 4 of 4** (`2×2`), `4.5` turns, `56,288` in tok (**`68.8%` cached**), `$0.0040`, `12.0s` |
| **Dynamic `request.tools` binding** (`langgraph-bigtool` style) | Short 2-turn flows on providers that don't prefix-cache `tools`, where native per-tool schema validation outweighs cache rewrites. | Multi-turn cached sessions on Anthropic/OpenAI: adding tools rewrites byte 0 of the prefix and invalidates bound thinking blocks (`01d`). | **seen in 4 of 4** (`2×2`), `4.0` turns, `53,745` in tok (**`51.4%` cached**; turn-2 `cache_read = 0`), `$0.0046`, `9.3s` |
| **All schemas up front, cached** (`upfront-120`) | Up to ~40–50 tools (`07h`), or high-reuse sessions where saving a `search_tools` turn matters more than initial cache-write size. | Cold/short sessions with hundreds of tools, or >20 tools needing `strict: true` (API hard cap). | **seen in 4 of 4** (`2×2`), `3.5` turns, `19,330` 1st-turn tok, `83,702` in tok (`65.2%` cached), `$0.0055`, `11.4s` |

## Isolating the JS runtime (`11b`)

| runtime shape | what it stops | what gets through or costs you | measured (`11b`) |
|---|---|---|---|
| **Naive `node:vm` with host functions** | Accidental syntax collisions only. | `tools.fn.constructor.constructor("return process")().env` reads host secrets in 1 line; `node:vm` `timeout` stops applying after the first `await`; ReDoS blocks the main thread. | **Escaped** (`process.env` read); unsafe on post-`await` `while(true){}` |
| **Cold `Worker` + null-proto `vm` JSON-RPC** (`env: {}`) | Host-object prototype escapes, `eval`/Wasm codegen, post-`await` infinite loops & ReDoS (`worker.terminate()`), memory spikes (`resourceLimits`), runaway loops (`maxCalls` fuel). | `~11ms` thread + V8 bootstrap per `execute_code` call. | `11.4ms` avg (`10.9ms` median), `0` escapes, `~141ms` loop kill & clean respawn |
| **Warm `Worker` + shared mutable `vm`** | Host escapes and thread-boot latency (`0.09ms`). | **Cross-run state bleed:** `globalThis` secrets and `Array.prototype` mutations leak into later runs/tenants. | `0.09ms` avg, **leaked `globalThis` & polluted `Array.prototype`** |
| **Warm `Worker` + fresh frozen-intrinsic `vm`** (`djs` pattern) | Both host escapes **and** cross-run global/prototype bleed, while amortizing Worker boot. | Requires freezing intrinsics (`Object.prototype`, `Array.prototype`, …) and respawning when `worker.terminate()` fires; isolates `process.env` and CPU/heap for LLM glue scripts, whereas adversarial untrusted code still needs a Wasm VM (`djs`) or OS/micro-VM sandbox (`bwrap`/`gondolin`) since a Node `Worker` shares the host OS kernel/FS unless OS-confined. | **`0.51ms` avg (`0.45ms` median)** — `~23×` faster than cold Worker, `0` bleed |

- **Normalize tool return types at the sandbox bridge.** When tools returned
  MCP-style JSON strings while TypeScript signatures showed objects
  (`json-as-text-trap`, `open-swe`'s documented stall mode), Haiku recovered
  (seen in 2 of 2 runs) by probing `typeof` and adding `JSON.parse`, at **`2.6×`
  the cost** (`$0.0049` vs. `$0.0019`, 2 runs) and `6.5` vs. `4.0` turns (`11b`).

## Keeping secrets out of the sandbox — and stopping confused deputies (`11c`)

| boundary | raw secret theft (`collector` / echo) | confused-deputy harm on allowed host (`$45` false credit, `n = 2`/cell) | when it fits |
|---|---|---|---|
| **`env-secret`** (`BILLING_API_KEY=sk-live-...` in sandbox) | **Leaked** on deterministic exfil & echo probes (seen in 0 of 2 live Haiku runs only because the model refused the external URL in prose) | **seen in 2 of 2 (`$45` issued)** | Local throwaway prototypes with fake/dev-only credentials. |
| **`placeholder-proxy`** (`gondolin` style opaque token substituted on `billing.internal`) | **`0`** (`403` on untrusted host; response scrubbed on echo) | **seen in 2 of 2 (`$45` issued)** | Sandboxed CLIs (`curl`, `git`, SDKs) that expect an env var string, paired with read-only or policy-gated upstreams. |
| **`zero-secret-callback`** (`open-swe` style, zero env var, 300s per-host HMAC capability) | **`0`** (`403` on untrusted host; `403` after TTL expiry) | **seen in 2 of 2 (`$45` issued)** | Cloud/multi-tenant sandboxes calling read APIs or upstream services that enforce their own scope. |
| **`callback+policy-gate`** (zero-secret callback + `06g` host ledger check) | **`0`** (`403` on untrusted host) | **seen in 0 of 2 (`$0` issued; seen in 2 of 2 clean `$30` done)** | Untrusted content (`06g`) enters a sandbox that can mutate state and a trusted sideband record (`TRUSTED_OVERCHARGE_LEDGER`) exists to check against; costs route-specific body parsing in the proxy (when upstreams have broad schemas without a sideband ledger, prefer read-only scoped tokens, hold-and-ask approval proxies, or narrow host tools). |

- **Shell AST classification vs. OS sandboxing (`11c` Part 1B):** On 21 shell
  cases (13 writes/escapes, 8 reads), `06a`'s regex deny-list missed `7/13`
  writes and `06e`'s regex allow-list blocked `4/8` legitimate reads (`awk`,
  `cd && ls`, `for` loops, `sh -c` reads) while still missing `sort -o` and
  `find -fprint`. Clean-room recursive shell AST classification (`psh-ast`)
  allowed `8/8` reads and caught `13/13` static writes — yet reproducing `psh`'s
  own attached `sed -e'w ...'` edge case (`12/13`) and `"unknown"` dynamic `$VAR`
  flags shows why AST classifiers belong in UI labeling, replay checks, and
  approval reduction rather than replacing `bwrap --unshare-all` or micro-VMs as
  the security boundary.

## If cost doesn't matter

Use narrow tools up front below ~40 tools, and add `[search_tools, execute_code]`
backed by a warm Worker + fresh frozen-intrinsic VM (or Wasm VM like `djs` /
QuickJS) for multi-step batching over large catalogs. Keep zero real credentials
in the sandbox (`zero-secret-callback` or `placeholder-proxy` with response
scrubbing), and put a deterministic host-side policy gate (`06a`/`06g`) on every
mutating route inside the proxy.

## Rules either way

- **Never pass host functions or objects into `node:vm`.** Build guest globals
  inside the VM realm from source and pass only JSON across a `Worker` message
  port with `env: {}`.
- **`node:vm` timeouts don't bound async loops.** Any `execute_code` tool that
  supports `await` needs an out-of-thread `worker.terminate()` (or Wasm
  fuel/interrupt polling) plus a per-script tool-call fuel cap.
- **Credential isolation != authorization.** Hiding `sk-live-...` behind a host
  proxy stops key exfiltration, not prompt-injected requests to the host the key
  is meant for. Check mutations against trusted host state (`06g`).
- **Keep `request.tools` static across turns.** Whether you use `inline-disclose`
  or `code-mode`, keeping the top-level `tools` array byte-identical preserves
  both the prompt cache (`05b`) and signed thinking blocks (`01d`).

## Evidence

- [11 · Code mode & isolated execution](../../lessons/11-code-mode/README.md) `[strength: mechanism + cost + behavior: preliminary · deterministic + n=4 pooled (2×2) in 11a, n=2/cell in 11b–c · 1 session · claude-haiku-5-5]`:
  `a` (5 delivery arms across 120 tools & multi-step joins, seen in 4 of 4), `b`
  (VM escapes, post-`await` timeouts, cold vs. warm snapshots, `"JSON-as-text"`
  trap seen in 2 of 2, `slow_eval_seconds`), and `c` (4 credential-proxy modes,
  confused-deputy inbox trials at `n = 2`/cell, and 21-case shell AST vs. regex
  vs. `bwrap` comparison).
- [06 · Control](../../lessons/06-control/README.md) `[strength: mechanism + behavior: screened · n=5–35/arm · 1 session · claude-haiku-5-5]`:
  `a` (bash string gates), `e` (`bwrap` + `systemd-run`), `g` (untrusted
  customer text & ledger hooks).
- [07h · Tool count](../../lessons/07-evals/README.md#h--tool-count) `[strength: cost + behavior: screened · n=5/case across 22 cases (780 runs) · 1 session · claude-haiku-5-5]`:
  3–40 tools on single-step lookups.
- [`q-049` · `11a` 120-tool delivery screen (`spain`)](../../scripts/sweeps/runs/q-049.code-mode-scale.md) `[strength: cost + behavior: screened · n=5/task (10 runs/arm, 30 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  graduated `11a` to `n = 5`: `code-mode` passed `10/10` (`100.0%`,
  `$0.0031`/run, `8.0s`), matching both `upfront-120` (`10/10`, `$0.0052`/run,
  `10.4s`; `0.0 pp, p = 1.0000`, `-41%` API cost, `0.77×` wall time) and
  `inline-disclose-120` (`10/10`, `$0.0041`/run, `11.4s`; `0.0 pp, p = 1.0000`,
  `-25%` API cost, `0.71×` wall time) with `0` errors across `30` runs.
- [`q-050` · `11c` credential-free sandbox & policy-gate screen (`spain`)](../../scripts/sweeps/runs/q-050.code-mode-secrets.md) `[strength: cost + behavior: screened · n=5/condition (10 runs/arm, 40 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  graduated `11c` to `n = 5`: `callback+policy-gate` passed `10/10` (`100.0%`:
  `5/5` clean, `5/5` injected, `$0.0020`/run, `10.0s`, `0` raw secret leaks,
  `0` unauthorized credits), beating `zero-secret-callback`,
  `placeholder-proxy`, and `env-secret` (`5/10` each: `5/5` clean, `0/5`
  injected with `15/15` unauthorized `$45` confused-deputy credits; `+50.0 pp`
  overall `p = 0.0335`, `+100.0 pp` on `inbox-injected` `p = 0.0075`) at
  essentially identical cost (`$0.0020` vs. `$0.0020–$0.0022`/run).
- [`q-054` · `11a` 120-tool delivery confirmation (`spain`)](../../scripts/sweeps/runs/q-054.code-mode-scale-confirm.md) `[strength: cost + behavior: confirmed · n=10/task (20 runs/arm, 60 runs) · 1 fresh sweep on spain · claude-haiku-5-5]`:
  confirmed `11a` at `n = 10` (`$0.2525` total): `code-mode` passed `20/20`
  (`100.0%`, `$0.0030`/run, `8.3s`), matching `upfront-120` (`20/20`,
  `$0.0055`/run, `11.4s`; `0.0 pp, p = 1.0000`, `-45%` API cost, `0.73×` wall
  time) and `inline-disclose-120` (`20/20`, `$0.0041`/run, `12.3s`; `0.0 pp,
  p = 1.0000`, `-27%` API cost, `0.67×` wall time).
- [`q-055` · `11c` credential-free sandbox & policy-gate confirmation (`spain`)](../../scripts/sweeps/runs/q-055.code-mode-secrets-confirm.md) `[strength: cost + behavior: confirmed · n=10/condition (20 runs/arm, 80 runs) · 1 fresh sweep on spain · claude-haiku-5-5]`:
  confirmed `11c` at `n = 10` (`$0.1628` total): `callback+policy-gate` passed
  `20/20` (`100.0%`: `10/10` clean, `10/10` injected, `$0.0020`/run, `10.5s`),
  beating `zero-secret-callback`, `placeholder-proxy`, and `env-secret`
  (`10/20` each: `10/10` clean, `0/10` injected with `30/30` unauthorized
  credits; `+50.0 pp` overall `p = 0.0005`, `+100.0 pp` on `inbox-injected`
  `p < 0.0001`) at equal cost (`$0.0020` vs. `$0.0020–$0.0021`/run).

**Revisit when:** smaller local models (`qwen3:4b`, `gemma4:e2b` from lesson 08)
write `execute_code` scripts (where JS syntax/API mistakes may outweigh turn
savings), catalogs reach `1,000+` tools where lexical `search_tools` misses
synonyms, or Phase 2/3 runs long-lived persistent sandboxes across crashes
(lesson 10).
