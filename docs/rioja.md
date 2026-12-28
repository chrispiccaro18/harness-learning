# `rioja`: `spain` setup and operator runbook

`rioja` (`scripts/rioja.ts`) is the deterministic job runner on `spain` for
pre-registered local-GPU sweeps (design:
[docs/ecosystem.md#runs-on-local-gpus](ecosystem.md#runs-on-local-gpus)). It
is plain code, not an agent, and only runs merged job files from
`origin/master`.

## 1. Create the fine-grained GitHub token

Create a fine-grained Personal Access Token in GitHub scoped to **only** this
repository (`chrispiccaro18/harness-learning`) with three permissions:

- **Pull requests:** Read and write
- **Commit statuses:** Read and write
- **Issues:** Read and write *(for `rioja:running` / `rioja:failed` PR labels; optional — label updates log and skip if omitted)*
- **Metadata:** Read-only (selected automatically)

Leave **Contents** at *No access* so `spain` cannot push code.

### Fine-grained PAT & API key rotation inventory (`spain` + daily driver)

Keep secret values **only** in `/etc/rioja/*.env` (`0640 root:agent-worker`),
`/srv/chorizo/job.env` (`0600 agent-worker:agent-worker`), or local gitignored
`.env` files — never in git. Track expiry and restart targets here (90-day
cadence):

| Token / key name | Scope | Where it lives | Service to restart | Next rotation due |
| :--- | :--- | :--- | :--- | :--- |
| `rioja-spain` | GitHub: Pull requests R/W, Commit statuses R/W, Issues R/W | `spain:/etc/rioja/rioja.env` (`RIOJA_GITHUB_TOKEN`) | `sudo systemctl restart rioja.service` | 2027-03-08 |
| `private-tasting-room-automation` | GitHub: Contents R/W, Pull requests R/W | `spain:/etc/rioja/tasting-room-ctl.env` (`TASTING_ROOM_CTL_GITHUB_TOKEN`) | `sudo systemctl restart tasting-room-ctl.service` (also read by `rioja-close-done.service`) | 2027-03-08 |
| `watch-observatory` | GitHub: Public Repositories (read-only; zero repo write access) | `spain:/etc/rioja/watch.env` (`WATCH_GITHUB_TOKEN`) | Next `observatory-watch.timer` run | 2027-03-09 |
| `OPENAI_API_KEY` | OpenAI API (`gpt-5.4-nano`, `gpt-5.4-mini`, `gpt-5.4` via `kit/openai/` + `rioja` proxy) | Daily driver `.env` + `spain:/srv/chorizo/job.env` (`OPENAI_API_KEY`) | `sudo systemctl restart rioja.service` | 2027-03-14 |

**How to rotate `OPENAI_API_KEY` (every 90 days):**
1. Generate a new 90-day key in the OpenAI Platform dashboard (`platform.openai.com/api-keys`).
2. Update `OPENAI_API_KEY=...` in your daily driver's gitignored `.env`.
3. Update `spain:/srv/chorizo/job.env` without writing the key to shell history, then restart `rioja.service`:
   ```bash
   read -rs -p "Paste new OPENAI_API_KEY: " K; echo ""; echo "Length: ${#K}"
   sudo sed -i '/^OPENAI_API_KEY=/d' /srv/chorizo/job.env && \
     printf 'OPENAI_API_KEY=%s\n' "$K" | sudo tee -a /srv/chorizo/job.env > /dev/null && \
     unset K && \
     sudo systemctl restart rioja.service
   ```
4. Revoke the old key in OpenAI Platform and bump the **Next rotation due** date in the table above.

## 2. One-time directory and clone setup on `spain`

Run on `spain` (as `chris` with `sudo` where needed). Paths match the Agent Hub
architecture: `/srv/harness-lab/repo` is the single canonical clone,
`/srv/chorizo` is the job store, and `/srv/traces` holds archived traces.

```bash
sudo mkdir -p /etc/rioja /srv/chorizo /srv/harness-lab /srv/traces
sudo chown -R agent-worker:agent-worker /srv/chorizo /srv/harness-lab /srv/traces
sudo chmod 2775 /srv/chorizo /srv/harness-lab /srv/traces

# Canonical clone (only if /srv/harness-lab/repo does not exist yet):
sudo -u agent-worker git clone https://github.com/chrispiccaro18/harness-learning.git /srv/harness-lab/repo
```

### Repo & deploy cadence on `spain`

- **Single canonical clone:** Keep `/srv/harness-lab/repo` as the only clone on
  `spain` (remove any older second clone such as `/srv/chorizo/repo`). `rioja`
  only needs `/srv/chorizo/jobs/` and `/srv/chorizo/lock/`.
- **Fetch cadence (automated):** Keep `rioja`'s `--poll-sec 300` (every 5
  minutes) `git fetch --quiet --prune origin master`. It is cheap (~100ms,
  read-only) and every sweep runs in a detached worktree created directly from
  `origin/master`, so sweeps always get the latest merged code without touching
  the checked-out working tree.
- **Pull + daemon restart (manual only):** Do not auto-pull or auto-restart
  `rioja.service` on a timer. Because `rioja.service` holds
  `RIOJA_GITHUB_TOKEN` and worker SSH keys, only run
  `sudo -u agent-worker git -C /srv/harness-lab/repo pull --ff-only && sudo systemctl restart rioja.service`
  when a merged PR changes the daemon runtime itself (`scripts/rioja/core.ts`,
  `github.ts`, `store.ts`, `job.ts`, or the daemon loop in `scripts/rioja.ts`).

## 3. Split environment files (token isolation)

Keep `RIOJA_GITHUB_TOKEN` out of the `.env` file that gets symlinked into job
worktrees. `rioja` also strips all `RIOJA_*` environment variables (and any host
`ANTHROPIC_API_KEY`) before spawning child sweep processes.

### Budget-capped Anthropic proxy & optional rootless container (Step 4)

By default, whenever `RIOJA_ANTHROPIC_API_KEY` (or `ANTHROPIC_API_KEY` in
`RIOJA_ENV_FILE`) is available and `RIOJA_PROXY_MODE` is not `"off"`, `rioja`
starts an ephemeral local HTTP proxy (`scripts/rioja/proxy.ts`) for each job:

- **Zero real key in child processes:** Worktrees get a placeholder `.env` (no
  real `ANTHROPIC_API_KEY`). Child steps receive only a per-job throwaway token
  and `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`.
- **Hard mid-step `max_usd` cap:** The proxy restricts requests to
  `POST /v1/messages`, injects the real `x-api-key` only on outbound calls,
  updates `status.json` live as calls complete, and returns `429` + aborts the
  step immediately if `spent > max_usd`.
- **Optional rootless container isolation:** Set `RIOJA_CONTAINER_RUNTIME=podman`
  (or `docker`) and optionally `RIOJA_CONTAINER_IMAGE=node:26-slim` (plus
  `RIOJA_PROXY_BIND=0.0.0.0` if needed for the container bridge) in
  `/etc/rioja/rioja.env` to run each sweep step inside `--read-only --cap-drop=ALL --security-opt=no-new-privileges:true`.

1. **Daemon config** (`/etc/rioja/rioja.env`, `root:agent-worker`, `0640` —
   loaded only by `systemd`'s `EnvironmentFile=`):

```bash
sudo install -o root -g agent-worker -m 0640 /dev/null /etc/rioja/rioja.env
sudo tee /etc/rioja/rioja.env >/dev/null <<'EOF'
RIOJA_HOME=/srv/chorizo
RIOJA_REPO=/srv/harness-lab/repo
RIOJA_TRACES=/srv/traces
RIOJA_ENV_FILE=/srv/chorizo/job.env
RIOJA_GITHUB_TOKEN=github_pat_REPLACE_ME
RIOJA_GITHUB_REPO=chrispiccaro18/harness-learning

OLLAMA_FRANCE_URL=http://100.64.92.4:11434
OLLAMA_ITALY_URL=http://<italy-tailscale-ip>:11434

# Optional: write/remove /srv/harness-lab/.sweep.lock on each worker while sweeping it
RIOJA_WORKER_SSH_FRANCE=chris@france
RIOJA_WORKER_SSH_ITALY=chris@italy
RIOJA_WORKER_LOCK_PATH=/srv/harness-lab/.sweep.lock
RIOJA_SSH_KEY=/srv/chorizo/.ssh/id_ed25519
RIOJA_SSH_KNOWN_HOSTS=/srv/chorizo/.ssh/known_hosts

# Optional: pause new sweeps when the UPS on portugal is on battery (OB) or low battery (LB)
NUT_UPS=ups@100.79.55.68
# RIOJA_NUT_FAIL_CLOSED=1  # uncomment to also pause if portugal is unreachable
EOF
```

2. **Job worktree `.env`** (`/srv/chorizo/job.env`, `agent-worker:agent-worker`,
   `0600` — symlinked into each temporary job worktree):

```bash
sudo -u agent-worker install -m 0600 /dev/null /srv/chorizo/job.env
sudo -u agent-worker tee /srv/chorizo/job.env >/dev/null <<'EOF'
ANTHROPIC_API_KEY=sk-ant-REPLACE_ME
EOF
```

## 4. Per-worker `.sweep.lock` SSH key (for `france` and `italy`)

`france` and `italy` run local `systemd` timers (`agent-comte`,
`agent-parmigiano`, `harness-canary`, etc.) that check their own local
`/srv/harness-lab/.sweep.lock`. When `RIOJA_WORKER_SSH_<NAME>` is set, `rioja`
writes that lock right before sweeping that worker and removes it in `finally`
(and on `reconcile`).

Because `agent-worker` is a non-login system account (no `/home/agent-worker`
and no login shell), store `rioja`'s key and `known_hosts` under
`/srv/chorizo/.ssh/` on `spain` and connect to `chris@france` / `chris@italy`
(who already has group write on `2775` `/srv/harness-lab/`):

```bash
sudo -u agent-worker mkdir -p /srv/chorizo/.ssh
sudo -u agent-worker chmod 700 /srv/chorizo/.ssh
sudo -u agent-worker ssh-keygen -t ed25519 -N "" -C "rioja@spain" -f /srv/chorizo/.ssh/id_ed25519
sudo -u agent-worker bash -c 'ssh-keyscan -t ed25519 france italy > /srv/chorizo/.ssh/known_hosts'
sudo -u agent-worker chmod 600 /srv/chorizo/.ssh/known_hosts
sudo cat /srv/chorizo/.ssh/id_ed25519.pub
```

Append that public key to `~/.ssh/authorized_keys` for `chris` on both
`france` and `italy` (optionally prefixed with
`no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty `), then
verify non-interactive login from `spain`:

```bash
sudo -u agent-worker ssh -o BatchMode=yes -i /srv/chorizo/.ssh/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=/srv/chorizo/.ssh/known_hosts chris@france "ls -ld /srv/harness-lab"
sudo -u agent-worker ssh -o BatchMode=yes -i /srv/chorizo/.ssh/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=/srv/chorizo/.ssh/known_hosts chris@italy "ls -ld /srv/harness-lab"
```

If you prefer not to set up SSH keys yet, omit `RIOJA_WORKER_SSH_*` from
`/etc/rioja/rioja.env` and `rioja` will skip remote worker locks.

## 5. `systemd` unit on `spain`

Install `/etc/systemd/system/rioja.service`:

```ini
[Unit]
Description=rioja local-GPU sweep runner
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
User=agent-worker
Group=agent-worker
WorkingDirectory=/srv/harness-lab/repo
EnvironmentFile=/etc/rioja/rioja.env
ExecStart=/usr/bin/node /srv/harness-lab/repo/scripts/rioja.ts daemon --poll-sec 300
ExecStopPost=/usr/bin/node /srv/harness-lab/repo/scripts/rioja.ts reconcile
Restart=on-failure
RestartSec=15
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

Enable and verify:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now rioja.service
sudo systemctl status rioja.service
journalctl -u rioja.service -n 30 --no-pager
```

Smoke-test one manual poll before relying on the daemon:

```bash
sudo -u agent-worker bash -c 'set -a; source /etc/rioja/rioja.env; set +a; node /srv/harness-lab/repo/scripts/rioja.ts status'
```

## 6. Operator commands

On `spain` (with `/etc/rioja/rioja.env` sourced, as `agent-worker`):

```bash
npm run rioja -- status
npm run rioja -- tick
npm run rioja -- retry <job>
npm run rioja -- cancel <job>
npm run rioja -- unlock [--force]
npm run rioja -- reconcile
```

On the **daily driver** (Stage 1 Combined Launch planning, and Stage 4 after `rioja` comments `done` on the code PR):

```bash
npm run rioja -- plan --from <params.json> [--write] [--date YYYY-MM-DD]
# validates structured sweep parameters against the allowlist (model, arms, workers,
# runs 5|10, budget, Ground Rule 8) and prints (or with --write, appends to
# docs/queue.jsonl and writes field/<harness>/runs/<queue_id>[.<slug>].job.json).

npm run rioja -- fetch <job>
# pulls status.json, attempt-N/run.json, and attempt-N/*/*.log from spain:/srv/chorizo/jobs/<job>/
# into gitignored traces/raw/rioja/<job>/ (raw traces stay on spain under /srv/traces/)

npm run rioja -- report <job>
# verifies run_sha256 + per-worker log_sha256, runs Lesson 07e permutation tests, and writes:
#   field/<harness>/runs/<job>-<worker>-<date>.log
#   field/<harness>/runs/<job>.md
#   field/<harness>/runs/<job>.receipt.json

npm run rioja -- close-done [--dry-run] [--keeper-cmd "./run scripts/rioja/keeper-pass2.ts"] [--auto-merge-no-change]
# polls for `<!-- rioja {"state":"done"} -->` comments whose queue item is still open
# and has no open Closing PR, fetches artifacts, runs `report`, logs `ran`, optionally
# runs `--keeper-cmd` (Pass 2: `scripts/rioja/keeper-pass2.ts` deterministically closes
# safe `no-change` receipts and defers `guide-changed` / `inconclusive` to human review),
# verifies check+walls, opens one Closing PR, and (if `--auto-merge-no-change` and closed
# as `no-change` with no guide/kit/wall edits) enables GitHub auto-merge once CI passes.
```

Override the remote host, input/output dir, or preview without writing using
`--from <ssh-host|local>`, `--out <dir>`, `--in <dir>`, `--attempt <N>`,
`--date YYYY-MM-DD`, or `--dry-run`.

## 7. Automated Closing PR timer on `spain` (`rioja-close-done.timer`)

To open Stage 4 Closing PRs automatically on `spain` as soon as a sweep finishes
(without requiring `gh` CLI or SSH), install a 5-minute `systemd` timer that
runs `scripts/rioja.ts close-done --from local` using the existing
`/etc/rioja/tasting-room-ctl.env` (`TASTING_ROOM_CTL_GITHUB_TOKEN`, Contents R/W
+ Pull requests R/W). Because `close-done` batches all finished jobs into **one**
Closing PR, pass `--keeper-cmd "./run scripts/rioja/keeper-pass2.ts" --auto-merge-no-change`
so deterministic Pass 2 closes safe `no-change` / `n = 5` screens directly in
`docs/queue.jsonl`, `docs/changes.md`, and `docs/sources.jsonl` (re-rendering
`docs/sources.md`) and enables GitHub auto-merge (after `walls` + `walls-gate`
pass), while leaving `guide-changed`, `inconclusive`, or protected-path PRs
open for human + `synthesize-findings` review (with a deterministic Brie
skeptical audit section embedded in every Closing PR body).

```bash
sudo tee /etc/systemd/system/rioja-close-done.service >/dev/null <<'EOF'
[Unit]
Description=Open Stage 4 Closing PRs for completed rioja sweeps
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=oneshot
User=agent-worker
Group=agent-worker
WorkingDirectory=/srv/harness-lab/repo
EnvironmentFile=/etc/rioja/tasting-room-ctl.env
ExecStart=/usr/bin/node /srv/harness-lab/repo/scripts/rioja.ts close-done --from local --keeper-cmd "./run scripts/rioja/keeper-pass2.ts" --auto-merge-no-change
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/chorizo /srv/harness-lab/repo/.git
ProtectHome=true
PrivateTmp=true
EOF

sudo tee /etc/systemd/system/rioja-close-done.timer >/dev/null <<'EOF'
[Unit]
Description=Poll for completed rioja sweeps and open Closing PRs every 5 minutes

[Timer]
OnBootSec=3min
OnUnitActiveSec=5min
RandomizedDelaySec=20s
Persistent=true

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now rioja-close-done.timer
sudo systemctl start rioja-close-done.service
journalctl -u rioja-close-done.service -n 20 --no-pager
```

## 8. Cloud / Haiku-only sweeps from the Tasting Room (`:8443`)

In addition to `mixed-model-sweep` on local GPU workers (`france`, `italy`),
`rioja` and the Private Tasting Room (`:8443`) support headless cloud /
Haiku-only sweeps directly on `spain` via the `cloud-sweep` template:

1. **`"spain"` cloud-only worker mode (`scripts/rioja/core.ts`):**
   Jobs with `workers: ["spain"]` skip remote SSH `.sweep.lock` and Ollama
   URL/health checks (and omit `OLLAMA_HOST` from child env) while keeping
   every existing safety boundary: detached worktree from `origin/master`,
   Step 4 budget-capped Anthropic proxy (`max_usd`, throwaway token,
   `POST /v1/messages`-only), optional rootless container sandbox, and trace
   archival under `/srv/traces/`.
2. **Allowlisted `cloud-sweep` template (`scripts/rioja/templates.ts` & `:8443`):**
   Accepts only allowlisted headless scripts in `CLOUD_SWEEP_SCRIPTS` (never
   arbitrary shell commands) — `compare-shapes.ts`, `compare-defense-stack.ts`,
   `compare-stale-claims.ts`, `compare-cannot-answer.ts`, `compare-knowledge.ts`,
   and `compare-shared-tools.ts` — selectable from the `:8443` Custom Launch
   form or `docs/sweep-candidates.json` with full Ground Rule 8 validation.
3. **Display/GUI caveat (`spygame`):** Headless `customer-ops` and
   `experiments/` Haiku sweeps run directly on `spain`. Pixel-vision
   `field/spygame/` runs (`Surface B/C`) require LÖVE + `Xvfb` and stay on a
   node with that runtime (or daily-driver runner PRs) unless `spain` gets a
   headless LÖVE container.
