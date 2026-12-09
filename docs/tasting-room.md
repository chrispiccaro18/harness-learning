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

GitHub Pages uses **one** publishing source at a time — pick either Option A
(repo-only via GitHub Actions) or Option B (live `spain` timer pushing a
single-commit `gh-pages` branch):

### Option A — Automatic via GitHub Actions (repo-only, zero secrets on `spain`)

Publishes queue state + sanitized `docs/changes.md` automatically on every push
to `master` (no live `rioja` job list or UPS telemetry):

1. In GitHub, open **Settings → Pages → Build and deployment → Source** and
   select **GitHub Actions**.
2. `.github/workflows/pages.yml` runs on pushes to `master` touching
   `docs/queue.jsonl`, `docs/changes.md`, or the Tasting Room scripts (or
   manually via **Actions → Tasting Room Public Snapshot → Run workflow**).

### Option B — Live `spain` timer push to `gh-pages` (includes live jobs + UPS)

Publishes queue state, sanitized `docs/changes.md`, live `/srv/chorizo/` job
summaries, and coarse UPS health (`online`/`load_pct`/`battery_charge_pct`/`watts`)
every 5 minutes using a single-commit orphan `gh-pages` branch (zero git history
bloat, zero GitHub Actions minutes, zero inbound ports into your home network):

1. **Generate a dedicated Deploy Key on `spain`** (as `agent-worker`):

```bash
sudo -u agent-worker mkdir -p /srv/chorizo/.ssh
sudo -u agent-worker chmod 700 /srv/chorizo/.ssh
sudo -u agent-worker ssh-keygen -t ed25519 -N "" -C "tasting-room-pages@spain" -f /srv/chorizo/.ssh/gh_pages_ed25519
sudo -u agent-worker bash -c 'ssh-keyscan -t ed25519 github.com >> /srv/chorizo/.ssh/known_hosts'
sudo cat /srv/chorizo/.ssh/gh_pages_ed25519.pub
```

2. **Add the Deploy Key in GitHub:**
   Open **Settings → Deploy keys → Add deploy key**, paste the `.pub` key, title
   it `spain tasting-room gh-pages`, and check **Allow write access**.

3. **Install the publish script on `spain`** (`/usr/local/bin/tasting-room-publish.sh`):

```bash
sudo tee /usr/local/bin/tasting-room-publish.sh >/dev/null <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

OUT="$(mktemp -d /tmp/tasting-room-pages.XXXXXX)"
trap 'rm -rf "$OUT"' EXIT

/usr/bin/node /srv/harness-lab/repo/scripts/tasting-room-export.ts \
  --out "$OUT" \
  --home /srv/chorizo \
  --repo /srv/harness-lab/repo \
  --nut ups@100.79.55.68 \
  --cadence-sec 300

git -C "$OUT" init -q -b gh-pages
git -C "$OUT" config user.name "tasting-room-bot"
git -C "$OUT" config user.email "tasting-room-bot@users.noreply.github.com"
git -C "$OUT" add -A
git -C "$OUT" commit -q -m "snapshot $(date -u +%Y-%m-%dT%H:%M:%SZ)"

GIT_SSH_COMMAND="ssh -i /srv/chorizo/.ssh/gh_pages_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=/srv/chorizo/.ssh/known_hosts" \
  git -C "$OUT" push -q --force git@github.com:chrispiccaro18/harness-learning.git gh-pages:gh-pages
EOF
sudo chmod 0755 /usr/local/bin/tasting-room-publish.sh
```

4. **Test one manual run on `spain`:**

```bash
sudo -u agent-worker /usr/local/bin/tasting-room-publish.sh
```

5. **Enable GitHub Pages from `gh-pages`:**
   In GitHub, open **Settings → Pages → Build and deployment → Source**, select
   **Deploy from a branch**, pick **`gh-pages`** and **`/ (root)`**, and click
   **Save**. (If you use Option B, disable `.github/workflows/pages.yml` in the
   Actions tab or leave Pages Source on `gh-pages` so `master` pushes don't
   overwrite live `spain` telemetry.)

6. **Install the `systemd` oneshot service + 5-minute timer on `spain`:**

```bash
sudo tee /etc/systemd/system/tasting-room-publish.service >/dev/null <<'EOF'
[Unit]
Description=Publish sanitized Harness Lab Tasting Room snapshot to gh-pages
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=oneshot
User=agent-worker
Group=agent-worker
ExecStart=/usr/local/bin/tasting-room-publish.sh
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
EOF

sudo tee /etc/systemd/system/tasting-room-publish.timer >/dev/null <<'EOF'
[Unit]
Description=Run Tasting Room public snapshot publisher every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
RandomizedDelaySec=15s
Persistent=true

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now tasting-room-publish.timer
systemctl list-timers tasting-room-publish.timer
```

## 5. Private Control Plane (`tasting-room-ctl.service`, `:8788`, Tailscale-only)

To kick off parameterized `q-NNN` sweeps or trigger `retry`/`cancel` from a
browser without weakening the read-only `:8787` cockpit, run
`scripts/tasting-room-ctl.ts` as a **separate** Tailscale-only service on
`100.110.63.21:8788`:

- **Git-backed launch path:** `POST /api/launch` validates structured parameters
  through `scripts/rioja/templates.ts` (strict allowlists for models, arms,
  workers, budget, and Ground Rule 8), creates a branch off `origin/master`,
  and opens a Combined Launch PR — keeping `rioja` on `spain` as the single
  execution path.
- **CSRF & origin hardening:** All `POST` routes enforce `Sec-Fetch-Site`,
  `Origin`, `application/json` `Content-Type`, and a 32 KiB body cap.
- **Dedicated secret scope:** Store `TASTING_ROOM_CTL_GITHUB_TOKEN` (fine-grained
  PAT for this repo only: **Contents: Read and write**, **Pull requests: Read
  and write**) in `/etc/rioja/tasting-room-ctl.env` (`0640 root:agent-worker`),
  never in `tasting-room.service`. See the [90-day token rotation table](rioja.md#fine-grained-pat-rotation-inventory-spain)
  for expiry dates and restart commands.
- **Potential `q-NNN` candidates (`GET /api/candidates`):** The control UI loads
  curated ready-to-launch presets from `docs/sweep-candidates.json` plus live
  unlinked field claims, `PLAN.md` open items, and unqueued watch picks from the
  repo, with a one-click **Load into form** button.

Expose `:8788` on a separate Caddy port/vhost on `portugal` (for example
`portugal.<tailnet>.ts.net:8443` with `TASTING_ROOM_CTL_ORIGIN=https://portugal.<tailnet>.ts.net:8443`)
so `:443` stays strictly `GET`/`HEAD` read-only.
