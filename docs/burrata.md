# `burrata`: Nightly Round-Robin Local-Model Portability Runner (`spain` → `italy` + `france`)

`burrata` (`scripts/ops/burrata.ts`) turns idle overnight GPU time on `italy`
(`gemma4:e4b-lab16k`) and `france` (`qwen3:14b-lab16k`) into a living **Local
Portability Matrix** for your cloud-validated sweep scripts (`$0` API cost):

1. **Round-robin selection:** picks the next untested (or oldest-tested)
   single-model sweep script from `BURRATA_SWEEP_SCRIPTS` (14 headless
   `scripts/sweeps/compare-*.ts` scripts).
2. **Zero cloud API spend:** strips `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and
   `RIOJA_*` from the child process environment and points `@anthropic-ai/sdk`
   at each worker's native Ollama `/v1/messages` endpoint (`ANTHROPIC_BASE_URL`,
   `ANTHROPIC_API_KEY=ollama-local`, `MODEL=<ollama_model>`).
3. **Live cooperative yield:** checks `/srv/chorizo/lock/owner.json` (per-worker)
   and `portugal` NUT UPS before starting **and** every 5s during execution,
   sending `SIGTERM` immediately if `rioja` grabs that GPU or UPS switches to
   battery.
4. **Private Tasting Room (`:8443`):** writes
   `/srv/observatory/scratch/burrata/matrix.json` (plus `YYYY-MM-DD.json`),
   surfaced in the **Health & Telemetry** tab with a **Run Next Sweep** button.

## Install `burrata-portability.timer` on `spain` (daily 02:15)

```bash
sudo tee /etc/systemd/system/burrata-portability.service >/dev/null <<'EOF'
[Unit]
Description=Burrata nightly local-model portability runner (spain -> italy + france)
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=oneshot
User=agent-worker
Group=agent-worker
WorkingDirectory=/srv/harness-lab/repo
Environment=OBSERVATORY_DIR=/srv/observatory
Environment=RIOJA_HOME=/srv/chorizo
Environment=RIOJA_REPO=/srv/harness-lab/repo
Environment=OLLAMA_ITALY_URL=http://100.98.166.20:11434
Environment=OLLAMA_FRANCE_URL=http://100.64.92.4:11434
Environment=BURRATA_ITALY_MODEL=gemma4:e4b-lab16k
Environment=BURRATA_FRANCE_MODEL=qwen3:14b-lab16k
Environment=NUT_UPS=ups@100.79.55.68
ExecStart=/usr/bin/node /srv/harness-lab/repo/scripts/ops/burrata.ts --work-dir /srv/observatory --runs 2 --workers italy,france
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/observatory
ProtectHome=true
PrivateTmp=true
EOF

sudo tee /etc/systemd/system/burrata-portability.timer >/dev/null <<'EOF'
[Unit]
Description=Run Burrata local-model portability sweep nightly at 02:15

[Timer]
OnCalendar=*-*-* 02:15:00
RandomizedDelaySec=5m
Persistent=true

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now burrata-portability.timer
# Smoke-test immediately (runs 1 script at n=2 on italy + france):
sudo systemctl start burrata-portability.service
sudo journalctl -u burrata-portability.service -n 30 --no-pager
```

*(See [docs/cheeses.md](cheeses.md) for the shared cluster cheese guardrails.)*
