# Local Cheese Agents & Idle-GPU Guardrails (`spain`, `france`, `italy`)

Every local Ollama agent ("cheese") and idle-time eval runner in the cluster
follows the same three-layer contract so background work stays `$0` API cost
and **never** contends with `rioja` sweeps or drains the UPS during an outage.

## Host & Local Model Map

| Host | GPU / VRAM | Installed Ollama Models (`-lab16k`) | `.sweep.lock`? | Best Fit |
| :--- | :--- | :--- | :--- | :--- |
| **`spain`** | GTX 1660 Ti (6 GB) | `gemma4:e2b-lab16k` | No (hub-only GPU) | Daily/weekly briefs (`manchego`, `cabrales`), shadow triage |
| **`france`** | 12 GB | `gemma4:e2b`, `gemma4:e4b`, `qwen3:8b`, `llama3.1:8b`, **`qwen3:14b`**, **`mistral-nemo:12b`** | Yes | Heavier reasoning, skeptical receipt audits, cross-family quorum |
| **`italy`** | 8 GB | `gemma4:e2b`, `gemma4:e4b`, `qwen3:8b`, `llama3.1:8b` | Yes | High-throughput trace tagging, ablations, nightly canaries & soak tests |

## Three-Layer Yield Contract (`scripts/ops/cheese-guard.ts`)

1. **Systemd preflight gate (`france` & `italy`):**
   Every worker-node `.service` unit sets:
   ```ini
   ConditionPathExists=!/srv/harness-lab/.sweep.lock
   ```
   When `rioja` holds `/srv/harness-lab/.sweep.lock` on a worker, `systemd`
   skips the run cleanly without spawning Node or touching Ollama.
2. **Cooperative yield between Ollama calls:**
   Multi-item scripts wrap their loop in `runWithCheeseYield()` (or call
   `checkCheeseGuard()` before each call). If `rioja` drops `.sweep.lock`
   mid-batch, the agent finishes its current 5–15s Ollama call, saves partial
   progress, and exits `0` instead of failing or competing for VRAM.
3. **NUT UPS power gate (`portugal`):**
   `checkCheeseGuard()` reuses `scripts/nut.ts` (`NUT_UPS=ups@100.79.55.68`,
   TTL-cached every 20s in loops) and yields immediately if the UPS reports
   `OB` (on battery) or `LB` (low battery). Unreachable UPS defaults to
   fail-open unless `nutFailClosed: true` is passed.

## Standard Hardening & Output Layout

- Every cheese follows `manchego`'s pattern:
  1. **Deterministic collector first** (reads git/files/telemetry in plain TypeScript).
  2. **Bounded local Ollama synthesis** (`thinking: { type: "disabled" }` on
     `gemma4:e2b-lab16k`, with clean deterministic fallback if Ollama is down).
  3. **JSON artifact under `/srv/observatory/scratch/<cheese>/YYYY-MM-DD.json`**,
     surfaced in the Private Tasting Room (`:8443`).
- Use `renderCheeseSystemdUnits()` in `scripts/ops/cheese-guard.ts` to keep
  systemd units consistent (`NoNewPrivileges=true`, `ProtectSystem=strict`,
  `ProtectHome=true`, `PrivateTmp=true`, scoped `ReadWritePaths=`).

## Active Cheeses

- **`manchego`** ([docs/manchego.md](manchego.md)): daily 07:00 cluster ops brief on `spain` (`gemma4:e2b-lab16k`, `scratch/ops/`).
- **`cabrales`** ([docs/cabrales.md](cabrales.md)): daily 07:15 weekly lab catch-up & "needs your eyes" digest on `spain` (`gemma4:e2b-lab16k`, `scratch/cabrales/`).
- **`parmigiano`** ([docs/parmigiano.md](parmigiano.md)): daily 04:15 failed-trace classifier scanning `spain:/srv/traces/` using `italy`'s `gemma4:e4b-lab16k` (`scratch/parmigiano/`, yields via `/srv/chorizo/lock/owner.json` + NUT UPS).
- **`brie`** ([docs/brie.md](brie.md)): daily 04:45 fresh-context skeptical receipt & guide auditor scanning closed `q-NNN` receipts on `spain` using `france`'s `qwen3:14b-lab16k` (`scratch/brie/`, yields via `/srv/chorizo/lock/owner.json` + NUT UPS).
- **`burrata`** ([docs/burrata.md](burrata.md)): nightly 02:15 round-robin local-model portability runner executing 1 cloud sweep script per night at `n=2` on `italy` (`gemma4:e4b-lab16k`) + `france` (`qwen3:14b-lab16k`) (`scratch/burrata/matrix.json`, live 5s yield polling via `/srv/chorizo/lock/owner.json` + NUT UPS).
