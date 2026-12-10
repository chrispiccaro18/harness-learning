# Cluster-Wide Log Rotation & Archival (`spain` RAID-1)

Prevents disk fill across `spain`, `france`, `italy`, and `portugal` (especially
`portugal`'s 29 GB SD card) while preserving historical logs and cheese-agent
traces on `spain`'s 3.6 TB RAID-1 (`/srv/archive`, `md0`).

`spain` already runs `spain-archive-backup.timer` (03:15 daily) to mirror its
own `/srv/traces/`, `/srv/chorizo/`, `/srv/agents/`, and repo state into
`/srv/archive/backups/`. This runbook adds:

1. Bounded `systemd-journald` retention on all four hosts.
2. `logrotate` policies for cheese-agent traces (`france`, `italy`) and Caddy
   logs (`portugal`).
3. A nightly pull-based archival timer (`cluster-log-archive.timer`, 03:30
   daily) on `spain` using [scripts/ops/cluster-log-archive.sh](../scripts/ops/cluster-log-archive.sh).

## 1. Bound `systemd-journald` on all four hosts

On **`spain`, `france`, and `italy`** (`200M` cap, `30day` retention):

```bash
sudo mkdir -p /etc/systemd/journald.conf.d
sudo tee /etc/systemd/journald.conf.d/10-cluster-limits.conf >/dev/null <<'EOF'
[Journal]
SystemMaxUse=200M
RuntimeMaxUse=50M
MaxRetentionSec=30day
Compress=yes
EOF
sudo systemctl restart systemd-journald
journalctl --disk-usage
```

On **`portugal`** (29 GB SD card — tighter `100M` cap, `14day` retention):

```bash
sudo mkdir -p /etc/systemd/journald.conf.d
sudo tee /etc/systemd/journald.conf.d/10-cluster-limits.conf >/dev/null <<'EOF'
[Journal]
SystemMaxUse=100M
RuntimeMaxUse=32M
MaxRetentionSec=14day
Compress=yes
EOF
sudo systemctl restart systemd-journald
journalctl --disk-usage
```

## 2. Configure `logrotate` for agent traces and Caddy

On **`france` and `italy`** (rotates `/srv/traces/*.jsonl` — `comte.jsonl`,
`roquefort.jsonl`, `parmigiano.jsonl`, `gorgonzola.jsonl`,
`harness-canary.jsonl`):

```bash
sudo tee /etc/logrotate.d/harness-agent-traces >/dev/null <<'EOF'
/srv/traces/*.jsonl {
    weekly
    maxsize 10M
    rotate 8
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
    su agent-worker agent-worker
}
EOF
sudo logrotate -d /etc/logrotate.d/harness-agent-traces
```

On **`portugal`** (rotates `/var/log/caddy/*.log` if file logging is enabled):

```bash
sudo tee /etc/logrotate.d/caddy-tasting-room >/dev/null <<'EOF'
/var/log/caddy/*.log {
    daily
    maxsize 20M
    rotate 14
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
    su caddy caddy
}
EOF
sudo logrotate -d /etc/logrotate.d/caddy-tasting-room
```

## 3. Install nightly pull-based archival on `spain`

Prerequisites:
- `agent-worker`'s key (`/srv/chorizo/.ssh/id_ed25519`) is already authorized on
  `france` and `italy` for `.sweep.lock`. Add its public key to `portugal`'s
  `~/.ssh/authorized_keys` (and add `portugal` to `/srv/chorizo/.ssh/known_hosts`)
  so `spain` can pull `portugal`'s journals and Caddy logs too.
- Ensure `chris` is in the `systemd-journal` group on `france`, `italy`, and
  `portugal` (and `agent-worker` is in `systemd-journal` on `spain`) so
  `journalctl` can read system logs without `sudo`.

Install the script and systemd units on **`spain`**:

```bash
sudo install -o root -g root -m 0755 \
  /srv/harness-lab/repo/scripts/ops/cluster-log-archive.sh \
  /usr/local/sbin/cluster-log-archive.sh

sudo tee /etc/systemd/system/cluster-log-archive.service >/dev/null <<'EOF'
[Unit]
Description=Pull cluster logs and worker traces onto /srv/archive RAID-1
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=oneshot
User=agent-worker
Group=agent-worker
ExecStart=/usr/local/sbin/cluster-log-archive.sh
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/archive
ProtectHome=true
PrivateTmp=true
EOF

sudo tee /etc/systemd/system/cluster-log-archive.timer >/dev/null <<'EOF'
[Unit]
Description=Nightly cluster log & trace archival to /srv/archive RAID-1

[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=5m
Persistent=true

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now cluster-log-archive.timer
sudo systemctl start cluster-log-archive.service
journalctl -u cluster-log-archive.service -n 30 --no-pager
```

Archived layout on `spain`'s RAID-1:

```
/srv/archive/
├── backups/                  # spain-archive-backup.timer (03:15 daily)
│   ├── .last-success         # ISO-8601 UTC stamp checked by manchego (>36h -> amber)
│   ├── agents/
│   ├── chorizo/              # excludes .ssh/id_* and .env
│   ├── observatory/          # watch, drift, counters, manchego briefs & baseline
│   ├── repo-state/
│   └── traces/
└── hosts/                    # cluster-log-archive.timer (03:30 daily)
    ├── spain/journal/YYYY-MM-DD.log.gz      (90-day retention)
    ├── france/{traces/,journal/}
    ├── italy/{traces/,journal/}
    └── portugal/{caddy/,journal/}
```

## 4. `spain` operational state backup (`spain-archive-backup.timer`)

[scripts/ops/spain-state-backup.sh](../scripts/ops/spain-state-backup.sh) is the
version-controlled backup script for `spain-archive-backup.timer`. It verifies
`/srv/archive` is mounted (`mountpoint -q`) before syncing `/srv/chorizo`,
`/srv/observatory`, `/srv/traces`, `/srv/agents`, and `/srv/harness-lab/repo/state`
(excluding `.ssh/id_*`, `*.pem`, `*.key`, and `.env` files), and writes
`/srv/archive/backups/.last-success` for `manchego`'s freshness check.

Install / update on **`spain`**:

```bash
sudo install -o root -g root -m 0755 \
  /srv/harness-lab/repo/scripts/ops/spain-state-backup.sh \
  /usr/local/sbin/spain-state-backup.sh

sudo tee /etc/systemd/system/spain-archive-backup.service >/dev/null <<'EOF'
[Unit]
Description=Mirror spain operational state onto /srv/archive RAID-1
After=local-fs.target

[Service]
Type=oneshot
User=agent-worker
Group=agent-worker
ExecStart=/usr/local/sbin/spain-state-backup.sh
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/archive
ProtectHome=true
PrivateTmp=true
EOF

sudo tee /etc/systemd/system/spain-archive-backup.timer >/dev/null <<'EOF'
[Unit]
Description=Daily spain operational state backup to /srv/archive RAID-1

[Timer]
OnCalendar=*-*-* 03:15:00
RandomizedDelaySec=5m
Persistent=true

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now spain-archive-backup.timer
sudo systemctl start spain-archive-backup.service
cat /srv/archive/backups/.last-success
```
