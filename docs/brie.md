# `brie`: Fresh-Context Skeptical Receipt & Guide Auditor (`spain` → `france` `qwen3:14b-lab16k`)

`brie` (`scripts/ops/brie.ts`) applies Harness Lab's disprove-framed reviewer
pattern (`sc-017`/`sc-019`) to your own closed `q-NNN` sweep receipts:

1. **Deterministic collector & hard checks:** reads recent closed `q-NNN` items
   from `origin/master:docs/queue.jsonl` and their report excerpts, checking for
   underpowered guide changes (`n < 10`), banned certainty wording (`"refuted"`,
   `"proved"`, `"settled"`, `"strictly better"`), missing Ground Rule 8
   `expect`/`falsified_if`, and over-budget spend.
2. **Disprove-framed audit on `france`'s 12 GB GPU (`qwen3:14b-lab16k`):**
   runs inside `runWithCheeseYield()` checking `/srv/chorizo/lock/owner.json`
   for `france` + `portugal` NUT UPS before every Ollama call (`$0` API cost).
   Falls back deterministically if `france` is busy or offline.
3. **Private Tasting Room (`:8443`):** writes
   `/srv/observatory/scratch/brie/YYYY-MM-DD.json`, displayed in the
   **Observatory** tab with verdict filter pills (`All | flag | caveat | clean`)
   and a **Refresh Audit** button.

## Install `brie-audit.timer` on `spain` (daily 04:45)

```bash
sudo tee /etc/systemd/system/brie-audit.service >/dev/null <<'EOF'
[Unit]
Description=Brie skeptical receipt & guide auditor on spain using france GPU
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
Environment=BRIE_MODEL=qwen3:14b-lab16k
Environment=BRIE_OLLAMA_HOST=http://100.64.92.4:11434
Environment=NUT_UPS=ups@100.79.55.68
ExecStart=/usr/bin/node /srv/harness-lab/repo/scripts/ops/brie.ts --work-dir /srv/observatory --max-items 8
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/observatory
ProtectHome=true
PrivateTmp=true
EOF

sudo tee /etc/systemd/system/brie-audit.timer >/dev/null <<'EOF'
[Unit]
Description=Run Brie skeptical receipt & guide auditor daily at 04:45

[Timer]
OnCalendar=*-*-* 04:45:00
RandomizedDelaySec=5m
Persistent=true

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now brie-audit.timer
# Smoke-test immediately:
sudo systemctl start brie-audit.service
sudo journalctl -u brie-audit.service -n 30 --no-pager
```

*(See [docs/cheeses.md](cheeses.md) for the shared cluster cheese guardrails.)*
