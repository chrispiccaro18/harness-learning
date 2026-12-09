# Automated Observatory on `spain` (`observatory-watch.timer`)

Runs the external repo watch pipeline (`scripts/watch-repos.ts --advance` +
`scripts/watch-meta.ts`) twice weekly on `spain` (Mon & Thu 06:00), storing all
mutable state, blobless mirrors, digests, handoffs, shadow-model comparisons,
and Meta Briefs under `/srv/observatory` (surfaced in the Private Tasting Room
at `:8443`).

## 1. Create the dedicated read-only `watch-observatory` PAT

In GitHub → **Settings → Developer settings → Fine-grained personal access tokens**:
- **Name:** `watch-observatory`
- **Repository access:** Public Repositories (read-only) — **zero** write permissions on `chrispiccaro18/harness-learning`.
- **Why a separate token:** Raises GitHub API quota from 60 req/hr to 5,000 req/hr across the 11 watched repos without coupling a public upstream scraper to `rioja-spain` or `private-tasting-room-automation`. Tracked on the same 90-day rotation table in [docs/rioja.md](rioja.md).

## 2. Create `/srv/observatory` and `/etc/rioja/watch.env` on `spain`

```bash
sudo mkdir -p /srv/observatory/{state,scratch,traces/raw}
sudo chown -R agent-worker:agent-worker /srv/observatory
sudo chmod 2775 /srv/observatory

sudo install -o root -g agent-worker -m 0640 /dev/null /etc/rioja/watch.env
sudo tee /etc/rioja/watch.env >/dev/null <<'EOF'
OBSERVATORY_DIR=/srv/observatory
RIOJA_REPO=/srv/harness-lab/repo
WATCH_GITHUB_TOKEN=github_pat_REPLACE_ME
ANTHROPIC_API_KEY=sk-ant-REPLACE_ME
# Optional: shadow-run local Ollama alongside Haiku triage to measure agreement/cost/latency
WATCH_SHADOW_OLLAMA_MODEL=gemma4:e2b-lab16k
OLLAMA_HOST=http://100.64.92.4:11434
# Optional: GPU workers for deterministic Ollama digest parity & drift checks
OLLAMA_FRANCE_URL=http://100.64.92.4:11434
OLLAMA_ITALY_URL=http://100.98.166.20:11434
EOF
```

*(Also add `OBSERVATORY_DIR=/srv/observatory` to `/etc/rioja/tasting-room-ctl.env` and restart `tasting-room-ctl.service` so `:8443` displays the Observatory panel.)*

## 3. Install `observatory-watch.service` & `.timer` on `spain`

```bash
sudo install -o root -g root -m 0755 \
  /srv/harness-lab/repo/scripts/ops/observatory-run.sh \
  /usr/local/sbin/observatory-run.sh

sudo tee /etc/systemd/system/observatory-watch.service >/dev/null <<'EOF'
[Unit]
Description=Run Harness Lab Observatory (watch + watch:meta)
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=oneshot
User=agent-worker
Group=agent-worker
WorkingDirectory=/srv/harness-lab/repo
EnvironmentFile=/etc/rioja/watch.env
ExecStart=/usr/local/sbin/observatory-run.sh
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/observatory
ProtectHome=true
PrivateTmp=true
EOF

sudo tee /etc/systemd/system/observatory-watch.timer >/dev/null <<'EOF'
[Unit]
Description=Run Harness Lab Observatory twice weekly (Mon & Thu 06:00)

[Timer]
OnCalendar=Mon,Thu *-*-* 06:00:00
RandomizedDelaySec=10m
Persistent=true

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now observatory-watch.timer
# Smoke-test one run immediately:
sudo systemctl start observatory-watch.service
sudo journalctl -u observatory-watch.service -n 40 --no-pager
```

## 4. How repos get on the watchlist

Watched GitHub repositories live in [`watch/watchlist.json`](../watch/watchlist.json)
(currently 11 repos: `opencode`, `openclaw`, `codex`, `hermes-agent`, `pi`,
`orca`, `auto-ontology`, `open-swe`, `deepagents`, `gemini-cli`, `roborev`).
To add a new repo:
1. Run an `/ingest-source` pass (or open a PR) adding its entry (`repo`, `branch`,
   `seed_sha`, `watch_paths`, `subsystems`) to `watch/watchlist.json` and a
   starter `watch/memory/<name>.md`.
2. Merge the PR and pull `/srv/harness-lab/repo` on `spain` — the next
   `observatory-watch.timer` run picks it up automatically.

## 5. Benchmarking Haiku vs. local Ollama on the golden eval

```bash
# Haiku baseline:
npm run watch:eval

# Local Ollama on france:
npm run watch:eval -- --ollama gemma4:e2b-lab16k --ollama-host http://100.64.92.4:11434
npm run watch:eval -- --ollama qwen3:8b-lab16k --ollama-host http://100.64.92.4:11434
```
