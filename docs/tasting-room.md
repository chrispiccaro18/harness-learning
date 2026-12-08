# Tasting Room: Read-Only Lab Cockpit (`spain` + `portugal`)

`scripts/tasting-room.ts` is a zero-dependency, strictly read-only Node 26 HTTP
cockpit that displays live `rioja` sweep status (`/srv/chorizo/`), the lab queue
(`origin/master:docs/queue.jsonl`), and the weekly catch-up log
(`origin/master:docs/changes.md`).

- **Zero secrets:** runs without `/etc/rioja/rioja.env` or `/srv/chorizo/job.env`.
- **No `git pull` required:** reads `docs/queue.jsonl` and `docs/changes.md` via
  `git show origin/master:<path>`, staying fresh with `rioja`'s 5-minute fetch.
- **Strictly read-only:** rejects non-`GET`/`HEAD` requests with `405` both in
  Node and in Caddy on `portugal`.

## 1. Local preview (daily driver)

```bash
RIOJA_HOME=./traces/raw/rioja RIOJA_REPO=. node scripts/tasting-room.ts
# open http://127.0.0.1:8787
```

## 2. `spain` setup (`tasting-room.service`)

After pulling `/srv/harness-lab/repo` on `spain`, install
`/etc/systemd/system/tasting-room.service`:

```ini
[Unit]
Description=Harness Lab Tasting Room (read-only status UI)
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
User=agent-worker
Group=agent-worker
WorkingDirectory=/srv/harness-lab/repo
Environment=TASTING_ROOM_BIND=100.110.63.21
Environment=TASTING_ROOM_PORT=8787
Environment=RIOJA_HOME=/srv/chorizo
Environment=RIOJA_REPO=/srv/harness-lab/repo
# Optional: poll NUT upsd on portugal over Tailscale (20s cache, hidden if unset)
Environment=NUT_UPS=ups@100.79.55.68
ExecStart=/usr/bin/node /srv/harness-lab/repo/scripts/tasting-room.ts
Restart=on-failure
RestartSec=10
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

Enable and verify:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now tasting-room.service
curl -s http://100.110.63.21:8787/healthz
```

Allow TCP `8787` on `tailscale0` on `spain` (`sudo ufw allow in on tailscale0 to any port 8787 proto tcp`).

## 3. `portugal` setup (Raspberry Pi + Caddy HTTPS over Tailscale)

On `portugal` (with Tailscale MagicDNS + HTTPS Certificates enabled):

```bash
sudo tailscale set --operator=caddy
```

Add to `/etc/caddy/Caddyfile` (replace `<tailnet>` with your tailnet domain from
`tailscale status --json | grep -i dnsname`):

```caddyfile
portugal.<tailnet>.ts.net {
    @nonread not method GET HEAD
    respond @nonread 405

    header {
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "no-referrer"
    }

    reverse_proxy http://100.110.63.21:8787 {
        health_uri /healthz
        health_interval 30s
    }
}
```

Reload Caddy and open `https://portugal.<tailnet>.ts.net`:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

## 4. Public Read-Only Snapshot (GitHub Pages, zero inbound ports)

Never expose `portugal` or `spain` directly to the public internet. Instead,
publish a one-way sanitized static bundle (`index.html`, `state.json`,
`changes.md`, `.nojekyll`) using `scripts/tasting-room-export.ts`, which strips
Tailscale/LAN IPs, `*.ts.net` hostnames, local `/srv/`/`/etc/` paths, PIDs, raw
error stacks, and internal UPS fields (publishing only aggregate run metrics,
queue status, sanitized changelog, and coarse power health).

- **Option A — Automatic via GitHub Actions (zero secrets on `spain`):**
  `.github/workflows/pages.yml` builds and deploys the public snapshot on every
  push to `master` that touches `docs/queue.jsonl`, `docs/changes.md`, or the
  Tasting Room scripts. Enable **Settings → Pages → Source: GitHub Actions** in
  GitHub.
- **Option B — Live `spain` job + UPS telemetry push (optional):**
  Run `node scripts/tasting-room-export.ts --out /tmp/tasting-room-site --home /srv/chorizo --repo /srv/harness-lab/repo --nut ups@100.79.55.68`
  from a lightweight `systemd` timer on `spain` and push the output directory to
  a `gh-pages` branch using a dedicated deploy key. Zero inbound ports open into
  your home network, and `portugal.<tailnet>.ts.net` stays 100% private.
