// Read-Only Tasting Room Web UI (Step 5: spain + Caddy on portugal).
//
// Zero-dependency Node 26 read-only HTTP cockpit serving:
//   - GET /            single-page status UI (auto-refreshes every 15s)
//   - GET /api/state   live JSON snapshot of /srv/chorizo/ + origin/master:docs/queue.jsonl
//   - GET /api/changes raw markdown of origin/master:docs/changes.md
//   - GET /healthz     liveness probe for Caddy
//
// Security: rejects non-GET/HEAD with 405, reads no secrets/.env, never writes
// to disk, and reads docs via `git show origin/master:...` so no `git pull` is needed.
//
// Env:
//   TASTING_ROOM_BIND  bind address (default 127.0.0.1; set 100.110.63.21 on spain)
//   TASTING_ROOM_PORT  port (default 8787)
//   RIOJA_HOME         job store (default /srv/chorizo)
//   RIOJA_REPO         canonical git clone (default /srv/harness-lab/repo)
//   NUT_UPS            optional NUT target (e.g. ups@100.79.55.68) for live UPS card

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createCachedNutReader, type NutPowerHealth } from "./nut.ts";
import { deriveQueue, parseQueueText } from "./queue.ts";
import { attemptDir, type JobStatus, listStatuses, type LockOwner, readLock } from "./rioja/store.ts";

export type JobSummary = JobStatus & {
  isolation?: { proxy: boolean; container: string | null };
  workers?: Record<string, { wall_s?: number; spent_usd?: number | null }>;
  trace_count?: number;
};

export type TastingRoomState = {
  generated_at: string;
  lock: LockOwner | null;
  queue: {
    open_count: number;
    max_open: number;
    total: number;
    next_id: string;
    open: {
      id: string;
      claim: string;
      expect: string | null;
      falsified_if: string | null;
      spent_usd: number;
      budget_usd: number;
      age_days: number;
      expired: boolean;
      over_budget: boolean;
    }[];
    recent_closed: {
      id: string;
      status: string;
      outcome?: string;
      spent_usd: number;
      last_ts: string;
      claim: string;
      changed?: string[];
    }[];
  };
  jobs: JobSummary[];
  power?: NutPowerHealth | null;
};

export type TastingRoomDeps = {
  home: string;
  repo: string;
  now?: () => string;
  gitShow?: (relPath: string) => string | null;
  readPower?: () => Promise<NutPowerHealth>;
};

function defaultGitShow(repo: string): (relPath: string) => string | null {
  return (relPath: string) => {
    try {
      return execFileSync("git", ["-C", repo, "show", `origin/master:${relPath}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch {
      const localPath = join(repo, relPath);
      return existsSync(localPath) ? readFileSync(localPath, "utf8") : null;
    }
  };
}

function enrichJob(home: string, st: JobStatus): JobSummary {
  const runFile = join(attemptDir(home, st.job, st.attempt), "run.json");
  if (!existsSync(runFile)) return { ...st };
  try {
    const run = JSON.parse(readFileSync(runFile, "utf8")) as {
      isolation?: { proxy: boolean; container: string | null };
      workers?: Record<string, { main?: { wall_s?: number; spent_usd?: number | null } }>;
      traces?: unknown[];
    };
    const workers: Record<string, { wall_s?: number; spent_usd?: number | null }> = {};
    for (const [name, w] of Object.entries(run.workers ?? {})) {
      workers[name] = {
        ...(w.main?.wall_s !== undefined ? { wall_s: w.main.wall_s } : {}),
        ...(w.main?.spent_usd !== undefined ? { spent_usd: w.main.spent_usd } : {}),
      };
    }
    return {
      ...st,
      ...(run.isolation ? { isolation: run.isolation } : {}),
      ...(Object.keys(workers).length > 0 ? { workers } : {}),
      ...(Array.isArray(run.traces) ? { trace_count: run.traces.length } : {}),
    };
  } catch {
    return { ...st };
  }
}

/** Read live state from `/srv/chorizo/` and `origin/master:docs/queue.jsonl`. */
export function loadTastingRoomState(deps: TastingRoomDeps): TastingRoomState {
  const now = deps.now ?? (() => new Date().toISOString());
  const show = deps.gitShow ?? defaultGitShow(deps.repo);
  const queueText = show("docs/queue.jsonl") ?? "";
  const derived = deriveQueue(parseQueueText(queueText).events, now().slice(0, 10));

  const jobs = listStatuses(deps.home)
    .map((s) => enrichJob(deps.home, s))
    .sort((a, b) => (b.started_at ?? "").localeCompare(a.started_at ?? "") || b.job.localeCompare(a.job));

  const recentClosed = derived.items
    .filter((i) => i.status !== "open")
    .slice(-12)
    .reverse()
    .map((i) => ({
      id: i.id,
      status: i.status,
      ...(i.terminal && i.terminal.event === "closed" ? { outcome: i.terminal.outcome, changed: i.terminal.changed } : {}),
      spent_usd: i.spent_usd,
      last_ts: i.last_ts,
      claim: i.opened.claim,
    }));

  return {
    generated_at: now(),
    lock: readLock(deps.home),
    queue: {
      open_count: derived.open.length,
      max_open: 3,
      total: derived.items.length,
      next_id: derived.nextId,
      open: derived.open.map((i) => ({
        id: i.id,
        claim: i.opened.claim,
        expect: i.opened.expect,
        falsified_if: i.opened.falsified_if,
        spent_usd: i.spent_usd,
        budget_usd: i.opened.budget_usd,
        age_days: i.age_days,
        expired: i.expired,
        over_budget: i.over_budget,
      })),
      recent_closed: recentClosed,
    },
    jobs,
  };
}

export function renderTastingRoomHtml(opts: { mode?: "live" | "static" } = {}): string {
  const isStatic = opts.mode === "static";
  const stateUrl = isStatic ? "./state.json" : "/api/state";
  const changesUrl = isStatic ? "./changes.md" : "/api/changes";
  const subtitle = isStatic ? "(public snapshot)" : "(read-only)";
  const lockHeading = isStatic ? "Cluster Lock" : "spain Lock";
  const jobsHeading = isStatic ? "rioja Sweeps" : "rioja Sweeps (/srv/chorizo)";
  const pollLine = isStatic ? "" : "setInterval(load, 15000);";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Harness Lab · Tasting Room</title>
<style>
  :root { color-scheme: dark; --bg: #0f1117; --card: #171a23; --border: #272c3a; --text: #e6e9f2; --muted: #8b93a7; --ok: #34d399; --warn: #fbbf24; --bad: #f87171; --accent: #60a5fa; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
  header { display: flex; justify-content: space-between; align-items: center; padding: 16px 24px; border-bottom: 1px solid var(--border); background: var(--card); flex-wrap: wrap; gap: 12px; }
  header h1 { margin: 0; font-size: 1.15rem; letter-spacing: 0.02em; }
  .meta { font-size: 0.85rem; color: var(--muted); display: flex; gap: 12px; align-items: center; }
  button { background: #232838; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 5px 12px; cursor: pointer; font-size: 0.85rem; }
  button:hover { border-color: var(--accent); }
  main { max-width: 1120px; margin: 20px auto; padding: 0 20px 40px; display: grid; gap: 20px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px 18px; }
  .card h2 { margin: 0 0 12px; font-size: 0.95rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .stat { font-size: 1.5rem; font-weight: 600; }
  .sub { font-size: 0.82rem; color: var(--muted); margin-top: 4px; }
  table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 500; font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.84em; background: #10131b; padding: 2px 5px; border-radius: 4px; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; font-weight: 600; }
  .pill-done, .pill-guide-changed { background: rgba(52,211,153,0.16); color: var(--ok); }
  .pill-running, .pill-preflight, .pill-queued { background: rgba(251,191,36,0.16); color: var(--warn); }
  .pill-failed, .pill-cancelled { background: rgba(248,113,113,0.16); color: var(--bad); }
  .pill-no-change, .pill-inconclusive { background: rgba(96,165,250,0.16); color: var(--accent); }
  pre.changes { white-space: pre-wrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82rem; color: #cbd2e1; background: #10131b; padding: 14px; border-radius: 8px; max-height: 420px; overflow: auto; margin: 0; }
  .empty { color: var(--muted); font-size: 0.9rem; }
</style>
</head>
<body>
<header>
  <h1>Harness Lab · Tasting Room <span style="color:var(--muted);font-weight:400">${subtitle}</span></h1>
  <div class="meta">
    <span id="updated">loading…</span>
    <button id="refresh" type="button">Refresh</button>
  </div>
</header>
<main>
  <section class="grid">
    <div class="card"><h2>Queue Slots</h2><div class="stat" id="q-slots">—</div><div class="sub" id="q-next"></div></div>
    <div class="card"><h2>${lockHeading}</h2><div class="stat" id="lock-state">—</div><div class="sub" id="lock-sub"></div></div>
    <div class="card"><h2>rioja Jobs</h2><div class="stat" id="jobs-count">—</div><div class="sub" id="jobs-spend"></div></div>
    <div class="card" id="power-card" style="display:none"><h2>Cluster Power (UPS)</h2><div class="stat" id="power-state">—</div><div class="sub" id="power-sub"></div></div>
  </section>
  <section class="card">
    <h2>Open Hypotheses</h2>
    <div id="open-queue"></div>
  </section>
  <section class="card">
    <h2>${jobsHeading}</h2>
    <div id="jobs-table"></div>
  </section>
  <section class="card">
    <h2>Recent Closed Queue Items</h2>
    <div id="closed-queue"></div>
  </section>
  <section class="card">
    <h2>Weekly Catch-Up (docs/changes.md)</h2>
    <pre class="changes" id="changes-md">loading…</pre>
  </section>
</main>
<script>
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function fmtDuration(sec) {
  if (sec < 60) return Math.max(0, Math.round(sec)) + "s";
  const m = Math.round(sec / 60);
  return m < 60 ? m + "m" : Math.floor(m / 60) + "h " + (m % 60) + "m";
}
async function load() {
  const qs = ${JSON.stringify(isStatic)} ? "?t=" + Date.now() : "";
  const fetchOpts = ${JSON.stringify(isStatic)} ? { cache: "no-store" } : undefined;
  const [stRes, chRes] = await Promise.all([fetch("${stateUrl}" + qs, fetchOpts), fetch("${changesUrl}" + qs, fetchOpts)]);
  const st = await stRes.json();
  const ch = await chRes.text();
  const genDate = new Date(st.generated_at);
  if (${JSON.stringify(isStatic)}) {
    const ageSec = Math.max(0, (Date.now() - genDate.getTime()) / 1000);
    const cadence = st.publish_cadence_s ? " · publishes every " + fmtDuration(st.publish_cadence_s) : "";
    document.getElementById("updated").textContent = "Snapshot " + genDate.toLocaleString() + " (" + fmtDuration(ageSec) + " ago" + cadence + ")";
  } else {
    document.getElementById("updated").textContent = "Updated " + genDate.toLocaleTimeString();
  }
  document.getElementById("q-slots").textContent = st.queue.open_count + " / " + st.queue.max_open + " open";
  document.getElementById("q-next").textContent = st.queue.total + " total · next " + st.queue.next_id;
  const lockBusy = st.lock && (st.lock.busy === undefined ? true : st.lock.busy);
  document.getElementById("lock-state").textContent = lockBusy ? (st.lock.job || "busy") : "free";
  document.getElementById("lock-sub").textContent = lockBusy
    ? [st.lock.pid ? "pid " + st.lock.pid : "", st.lock.workers ? st.lock.workers.join(", ") : "", st.lock.started_at ? "since " + st.lock.started_at : ""].filter(Boolean).join(" · ")
    : "no active sweep";
  const totalSpend = st.jobs.reduce((acc, j) => acc + (j.spent_usd || 0), 0);
  document.getElementById("jobs-count").textContent = String(st.jobs.length);
  document.getElementById("jobs-spend").textContent = "cumulative job spend $" + totalSpend.toFixed(4);

  const pCard = document.getElementById("power-card");
  if (st.power) {
    pCard.style.display = "";
    if (st.power.status === "ok" || st.power.status === "online" || st.power.status === "on_battery" || st.power.status === "low_battery") {
      const p = st.power;
      const isLow = p.low_battery || p.status === "low_battery";
      const isBatt = p.on_battery || p.status === "on_battery";
      const cls = isLow ? "pill-failed" : isBatt ? "pill-running" : "pill-done";
      const badge = p.ups_status || p.status;
      const watts = p.watts != null ? " · ~" + p.watts + "W" : "";
      const load = p.load_pct != null ? p.load_pct + "% load" + watts : "";
      const batt = p.battery_charge_pct != null ? p.battery_charge_pct + "% batt" : "";
      const rt = p.battery_runtime_s != null ? Math.round(p.battery_runtime_s / 60) + "m runtime" : "";
      const volts = p.input_voltage_v != null ? p.input_voltage_v.toFixed(1) + "V" : "";
      document.getElementById("power-state").innerHTML = '<span class="pill ' + cls + '">' + esc(badge) + '</span>' + (p.watts != null ? ' <span style="font-size:1.1rem">' + p.watts + 'W</span>' : '');
      document.getElementById("power-sub").textContent = [load, batt, rt, volts].filter(Boolean).join(" · ");
    } else {
      document.getElementById("power-state").innerHTML = '<span class="pill pill-failed">' + esc(st.power.status || "unreachable") + '</span>';
      document.getElementById("power-sub").textContent = st.power.error || "power telemetry unavailable";
    }
  } else {
    pCard.style.display = "none";
  }

  document.getElementById("open-queue").innerHTML = st.queue.open.length === 0
    ? '<div class="empty">Queue is clear (0/3 open).</div>'
    : '<table><thead><tr><th>ID</th><th>Budget</th><th>Age</th><th>Claim</th></tr></thead><tbody>' +
      st.queue.open.map((q) => '<tr><td><code>' + esc(q.id) + '</code></td><td>$' + q.spent_usd.toFixed(2) + ' / $' + q.budget_usd + '</td><td>' + q.age_days + 'd</td><td>' + esc(q.claim) + '</td></tr>').join("") +
      '</tbody></table>';

  document.getElementById("jobs-table").innerHTML = st.jobs.length === 0
    ? '<div class="empty">No rioja jobs recorded yet.</div>'
    : '<table><thead><tr><th>Job</th><th>State</th><th>Attempt</th><th>Spend</th><th>Isolation</th><th>Commit / Run SHA</th></tr></thead><tbody>' +
      st.jobs.map((j) => {
        const iso = j.isolation ? (j.isolation.proxy ? "proxy" : "direct") + (j.isolation.container ? " + " + j.isolation.container : "") : "—";
        const sha = '<code>' + esc((j.sha || "").slice(0, 7)) + '</code>' + (j.run_sha256 ? ' · <code>' + esc(j.run_sha256.slice(0, 8)) + '</code>' : '');
        const err = j.error ? '<div class="sub" style="color:var(--bad)">' + esc(j.error) + '</div>' : '';
        return '<tr><td><code>' + esc(j.job) + '</code></td><td><span class="pill pill-' + esc(j.state) + '">' + esc(j.state) + '</span>' + err + '</td><td>' + j.attempt + '</td><td>$' + (j.spent_usd || 0).toFixed(4) + '</td><td>' + esc(iso) + '</td><td>' + sha + '</td></tr>';
      }).join("") +
      '</tbody></table>';

  document.getElementById("closed-queue").innerHTML = st.queue.recent_closed.length === 0
    ? '<div class="empty">No closed items yet.</div>'
    : '<table><thead><tr><th>ID</th><th>Outcome</th><th>Spend</th><th>Date</th><th>Claim</th></tr></thead><tbody>' +
      st.queue.recent_closed.map((c) => '<tr><td><code>' + esc(c.id) + '</code></td><td><span class="pill pill-' + esc(c.outcome || c.status) + '">' + esc(c.outcome || c.status) + '</span></td><td>$' + c.spent_usd.toFixed(4) + '</td><td>' + esc(c.last_ts) + '</td><td>' + esc(c.claim) + '</td></tr>').join("") +
      '</tbody></table>';

  document.getElementById("changes-md").textContent = ch.slice(0, 12000);
}
document.getElementById("refresh").addEventListener("click", () => load());
load();
${pollLine}
</script>
</body>
</html>
`;
}

const INDEX_HTML = renderTastingRoomHtml({ mode: "live" });

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

/** Create the read-only Tasting Room HTTP server (does not call `listen`). */
export function createTastingRoomServer(deps: TastingRoomDeps): Server {
  const show = deps.gitShow ?? defaultGitShow(deps.repo);
  return createServer((req, res) => {
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { ...SECURITY_HEADERS, allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed\n");
      return;
    }
    const path = (req.url ?? "/").split("?")[0]!;
    if (path === "/healthz") {
      res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
      res.end(method === "HEAD" ? "" : "ok\n");
      return;
    }
    if (path === "/api/state") {
      const state = loadTastingRoomState(deps);
      Promise.resolve(deps.readPower ? deps.readPower() : null)
        .then((power) => {
          const body = `${JSON.stringify(power ? { ...state, power } : state, null, 2)}\n`;
          res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" });
          res.end(method === "HEAD" ? "" : body);
        })
        .catch(() => {
          const body = `${JSON.stringify(state, null, 2)}\n`;
          res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" });
          res.end(method === "HEAD" ? "" : body);
        });
      return;
    }
    if (path === "/api/changes") {
      const body = show("docs/changes.md") ?? "# What changed\n\nNo entries found.\n";
      res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/markdown; charset=utf-8" });
      res.end(method === "HEAD" ? "" : body);
      return;
    }
    if (path === "/" || path === "/index.html") {
      res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" });
      res.end(method === "HEAD" ? "" : INDEX_HTML);
      return;
    }
    res.writeHead(404, { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
    res.end("Not Found\n");
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const bind = process.env.TASTING_ROOM_BIND ?? "127.0.0.1";
  const port = Number.parseInt(process.env.TASTING_ROOM_PORT ?? "8787", 10);
  const home = process.env.RIOJA_HOME ?? "/srv/chorizo";
  const repo = process.env.RIOJA_REPO ?? "/srv/harness-lab/repo";
  const nutUps = process.env.NUT_UPS?.trim();
  const server = createTastingRoomServer({
    home,
    repo,
    ...(nutUps ? { readPower: createCachedNutReader(nutUps, { ttlMs: 20_000, timeoutMs: 2_000 }) } : {}),
  });
  server.listen(port, bind, () => {
    const addr = server.address() as AddressInfo;
    console.log(
      `tasting-room listening (read-only) on http://${addr.address}:${addr.port} ` +
        `(home=${home}, repo=${repo}, nut=${nutUps || "off"})`,
    );
  });
}
