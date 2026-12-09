# `manchego`: Spanish Cheese Cluster-Ops Summary Agent on `spain`

`manchego` (`scripts/ops/manchego.ts`) runs on `spain` to give you a concise,
human-readable morning digest (plus on-demand refresh from `:8443`) of the
4-host Tailscale cluster (`spain`, `france`, `italy`, `portugal`):

1. **Deterministic collector:** probes systemd services & timers, failed units,
   root + `/srv/archive` disk usage, `md0` RAID-1 status, NUT UPS power
   (`ups@100.79.55.68`), and 24h journal errors.
2. **Local GPU summary on `spain`:** sends the compact JSON snapshot to
   `spain`'s own local Ollama (`http://127.0.0.1:11434`, `gemma4:e2b-lab16k` on
   `spain`'s GTX 1660 Ti — zero `.sweep.lock` contention with `france`/`italy`
   and `$0` API cost). Falls back cleanly to a deterministic summary if local
   Ollama is unavailable.
3. **Private Tasting Room (`:8443`):** writes `/srv/observatory/scratch/ops/YYYY-MM-DD.json`,
   displayed at the top of the **Health & Telemetry** tab with a **Refresh Brief**
   button.

## Install `manchego-ops.timer` on `spain` (daily 07:00)

```bash
sudo tee /etc/systemd/system/manchego-ops.service >/dev/null <<'EOF'
[Unit]
Description=Manchego cluster operations summary brief on spain
After=network-online.target tailscaled.service ollama.service
Wants=network-online.target

[Service]
Type=oneshot
User=agent-worker
Group=agent-worker
WorkingDirectory=/srv/harness-lab/repo
Environment=OBSERVATORY_DIR=/srv/observatory
Environment=MANCHEGO_MODEL=gemma4:e2b-lab16k
Environment=MANCHEGO_OLLAMA_HOST=http://127.0.0.1:11434
Environment=NUT_UPS=ups@100.79.55.68
ExecStart=/usr/bin/node /srv/harness-lab/repo/scripts/ops/manchego.ts --work-dir /srv/observatory
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/observatory
ProtectHome=true
PrivateTmp=true
EOF

sudo tee /etc/systemd/system/manchego-ops.timer >/dev/null <<'EOF'
[Unit]
Description=Run Manchego morning cluster ops digest daily at 07:00

[Timer]
OnCalendar=*-*-* 07:00:00
RandomizedDelaySec=2m
Persistent=true

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now manchego-ops.timer
# Smoke-test immediately:
sudo systemctl start manchego-ops.service
sudo journalctl -u manchego-ops.service -n 30 --no-pager
```

*(For the on-demand **Refresh Brief** button in `:8443`, also add `/srv/observatory` to `ReadWritePaths=` in `/etc/systemd/system/tasting-room-ctl.service` and reload systemd: `ReadWritePaths=/srv/chorizo /srv/harness-lab/repo/.git /srv/observatory`.)*
