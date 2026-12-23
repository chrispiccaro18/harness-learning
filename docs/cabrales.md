# `cabrales`: Spanish Blue-Cheese Weekly Lab Catch-Up Agent on `spain`

`cabrales` (`scripts/ops/cabrales.ts`) runs on `spain` to give you a concise,
human-readable weekly catch-up brief (plus on-demand refresh from `:8443`) of
what moved in Harness Lab over the last 7 days:

1. **Deterministic collector:** reads `origin/master:docs/queue.jsonl` (opened,
   ran, closed, spend, and open items awaiting close/synthesis) plus the latest
   Observatory drift warnings, field trace counters (dead rules, drifted
   lockfiles), and watch meta picks under `/srv/observatory/scratch/`.
2. **UPS-aware local GPU summary on `spain`:** checks `portugal` NUT UPS via
   `scripts/ops/cheese-guard.ts` (zero `.sweep.lock` contention with
   `france`/`italy`), then hands the compact JSON snapshot to `spain`'s own
   local Ollama (`http://127.0.0.1:11434`, `gemma4:e2b-lab16k`, `$0` API cost).
   Falls back cleanly to a deterministic brief if Ollama is unavailable or the
   UPS is on battery.
3. **Private Tasting Room (`:8443`):** writes
   `/srv/observatory/scratch/cabrales/YYYY-MM-DD.json`, displayed in the
   **Observatory & Watch** tab with a **Refresh Catch-Up** button.

## Install `cabrales-digest.timer` on `spain` (daily 07:15)

```bash
sudo tee /etc/systemd/system/cabrales-digest.service >/dev/null <<'EOF'
[Unit]
Description=Cabrales weekly lab catch-up digest on spain
After=network-online.target tailscaled.service ollama.service
Wants=network-online.target

[Service]
Type=oneshot
User=agent-worker
Group=agent-worker
WorkingDirectory=/srv/harness-lab/repo
Environment=OBSERVATORY_DIR=/srv/observatory
Environment=RIOJA_REPO=/srv/harness-lab/repo
Environment=CABRALES_MODEL=gemma4:e2b-lab16k
Environment=CABRALES_OLLAMA_HOST=http://127.0.0.1:11434
Environment=NUT_UPS=ups@100.79.55.68
ExecStart=/usr/bin/node /srv/harness-lab/repo/scripts/ops/cabrales.ts --work-dir /srv/observatory --days 7
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/observatory
ProtectHome=true
PrivateTmp=true
EOF

sudo tee /etc/systemd/system/cabrales-digest.timer >/dev/null <<'EOF'
[Unit]
Description=Run Cabrales weekly lab catch-up brief daily at 07:15

[Timer]
OnCalendar=*-*-* 07:15:00
RandomizedDelaySec=2m
Persistent=true

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now cabrales-digest.timer
# Smoke-test immediately:
sudo systemctl start cabrales-digest.service
sudo journalctl -u cabrales-digest.service -n 30 --no-pager
```

*(See [docs/cheeses.md](cheeses.md) for the shared cluster cheese guardrails.)*
