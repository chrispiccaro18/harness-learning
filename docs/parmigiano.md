# `parmigiano`: Failed-Trace Classifier (`spain` → `italy` `gemma4:e4b-lab16k`)

`parmigiano` (`scripts/ops/parmigiano.ts`) scans archived sweep traces under
`/srv/traces/q-*` on `spain`, extracts anomalous runs (API errors, tool errors,
`max_tokens` truncations, high turn counts, and repeated tool loops), and
classifies the top anomalies into a 6-category harness failure taxonomy using
**`italy`'s GPU** (`gemma4:e4b-lab16k` over Tailscale, `$0` API cost).

## Why it runs on `spain` and calls `italy` over Tailscale

- `/srv/traces/q-*` and `/srv/observatory/scratch/` both live on `spain` — zero
  trace copying or rsync.
- Before **every** Ollama call, `runWithCheeseYield()` (`scripts/ops/cheese-guard.ts`)
  checks `/srv/chorizo/lock/owner.json` (zero SSH!) and `portugal` NUT UPS.
  - If `rioja` starts a sweep using `italy`, `parmigiano` yields cleanly after
    the current 2–4s call and classifies remaining anomalies deterministically.
  - If `rioja` is running a cloud-only sweep on `spain`, `italy` is free and
    `parmigiano` runs without interruption.
- Writes `/srv/observatory/scratch/parmigiano/YYYY-MM-DD.json`, surfaced in the
  Private Tasting Room (`:8443` **Health & Telemetry** tab) with a **Refresh
  Audit** button.

## Install `parmigiano-traces.timer` on `spain` (daily 04:15)

```bash
sudo tee /etc/systemd/system/parmigiano-traces.service >/dev/null <<'EOF'
[Unit]
Description=Parmigiano failed-trace classifier on spain using italy GPU
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=oneshot
User=agent-worker
Group=agent-worker
WorkingDirectory=/srv/harness-lab/repo
Environment=OBSERVATORY_DIR=/srv/observatory
Environment=RIOJA_HOME=/srv/chorizo
Environment=RIOJA_TRACES=/srv/traces
Environment=PARMIGIANO_MODEL=gemma4:e4b-lab16k
Environment=PARMIGIANO_OLLAMA_HOST=http://100.98.166.20:11434
Environment=NUT_UPS=ups@100.79.55.68
ExecStart=/usr/bin/node /srv/harness-lab/repo/scripts/ops/parmigiano.ts --traces /srv/traces --work-dir /srv/observatory --recent-jobs 12 --max-traces 15
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/observatory
ProtectHome=true
PrivateTmp=true
EOF

sudo tee /etc/systemd/system/parmigiano-traces.timer >/dev/null <<'EOF'
[Unit]
Description=Run Parmigiano failed-trace classifier daily at 04:15

[Timer]
OnCalendar=*-*-* 04:15:00
RandomizedDelaySec=5m
Persistent=true

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now parmigiano-traces.timer
# Smoke-test immediately:
sudo systemctl start parmigiano-traces.service
sudo journalctl -u parmigiano-traces.service -n 30 --no-pager
```

*(See [docs/cheeses.md](cheeses.md) for the shared cluster cheese guardrails.)*
