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
import { DECISION_CARDS } from "./builder/cards.ts";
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
  const explorerJson = JSON.stringify(
    DECISION_CARDS.map(({ id, category, guide, question, options }) => ({ id, category, guide, question, options })),
  ).replace(/</g, "\\u003c");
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
  .pill-confirmed, .pill-inside { background: rgba(52,211,153,0.16); color: var(--ok); }
  .pill-mechanism, .pill-screened { background: rgba(96,165,250,0.16); color: var(--accent); }
  .pill-preliminary, .pill-partial { background: rgba(251,191,36,0.16); color: var(--warn); }
  .pill-outside { background: rgba(248,113,113,0.16); color: var(--bad); }
  .tabs { display: flex; gap: 8px; padding: 12px 24px 0; max-width: 1120px; margin: 0 auto; border-bottom: 1px solid var(--border); }
  .tab { background: transparent; border: none; border-bottom: 2px solid transparent; border-radius: 0; color: var(--muted); padding: 8px 14px; font-weight: 600; font-size: 0.9rem; cursor: pointer; }
  .tab.active { color: var(--text); border-bottom-color: var(--accent); }
  .controls { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 12px; margin-bottom: 14px; }
  .controls label { display: block; font-size: 0.75rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 4px; }
  .controls select, .controls input[type="number"] { width: 100%; background: #10131b; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; font-size: 0.86rem; }
  .presets { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
  .presets button { font-size: 0.8rem; padding: 5px 10px; }
  .alt-list { margin-top: 6px; font-size: 0.8rem; color: var(--muted); }
  .alt-list details summary { cursor: pointer; color: var(--accent); }
  a.guide-link { color: var(--accent); text-decoration: none; }
  a.guide-link:hover { text-decoration: underline; }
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
<nav class="tabs" role="tablist">
  <button class="tab active" data-tab="observatory" type="button">Live Observatory</button>
  <button class="tab" data-tab="explorer" type="button">Tradeoff Explorer (${DECISION_CARDS.length} Cards)</button>
</nav>
<main id="tab-observatory">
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
<main id="tab-explorer" style="display:none">
  <section class="card">
    <h2>Interactive Tradeoff Explorer (Builder v1 Decision Cards)</h2>
    <div class="sub" style="margin-bottom:12px">Configure your harness situation to inspect the lab's evidence-backed recommendations, tradeoffs, envelope fit, and gaps across all ${DECISION_CARDS.length} guides.</div>
    <div class="presets">
      <button type="button" data-preset="customer-ops">Preset: Customer-Ops (Hybrid)</button>
      <button type="button" data-preset="chem-erp">Preset: Chem-ERP (42 Tools)</button>
      <button type="button" data-preset="spygame">Preset: Spygame (Vision)</button>
      <button type="button" data-preset="minimal">Preset: Minimal Read-Only</button>
    </div>
    <div class="controls">
      <div><label for="ex-model">Primary Model</label><select id="ex-model">
        <option value="claude-haiku-5-5">claude-haiku-5-5</option>
        <option value="claude-sonnet-5-5">claude-sonnet-5-5</option>
        <option value="claude-opus-5-5">claude-opus-5-5</option>
        <option value="claude-sonnet-5-6">claude-sonnet-5-6</option>
        <option value="claude-opus-5-6">claude-opus-5-6</option>
        <option value="gpt-5.4-mini">gpt-5.4-mini</option>
        <option value="gpt-5.4-nano">gpt-5.4-nano</option>
      </select></div>
      <div><label for="ex-worker">Local Worker</label><select id="ex-worker">
        <option value="">None (cloud-only)</option>
        <option value="gemma4:e2b-lab16k">gemma4:e2b-lab16k</option>
        <option value="qwen3:8b-lab16k">qwen3:8b-lab16k</option>
      </select></div>
      <div><label for="ex-modality">Modality</label><select id="ex-modality">
        <option value="text">text</option>
        <option value="vision">vision</option>
      </select></div>
      <div><label for="ex-tools">Tool Count</label><input id="ex-tools" type="number" min="1" max="200" value="12" /></div>
      <div><label for="ex-turns">Max Turns</label><input id="ex-turns" type="number" min="1" max="100" value="12" /></div>
      <div><label for="ex-terms">Glossary Terms</label><input id="ex-terms" type="number" min="0" max="500" value="30" /></div>
      <div><label for="ex-trust">Trust Scope</label><select id="ex-trust">
        <option value="untrusted">untrusted (external input)</option>
        <option value="trusted">trusted (internal only)</option>
      </select></div>
      <div><label for="ex-world">World Lifetime</label><select id="ex-world">
        <option value="in-memory">in-memory</option>
        <option value="external-process">external-process</option>
      </select></div>
      <div><label for="ex-effects">Side Effects</label><select id="ex-effects">
        <option value="true">yes (writes/actions)</option>
        <option value="false">no (read-only)</option>
      </select></div>
    </div>
    <div class="grid" style="margin-bottom:0">
      <div class="card" style="padding:12px"><h2>Recommended Template</h2><div class="stat" style="font-size:1.15rem" id="ex-template">—</div></div>
      <div class="card" style="padding:12px"><h2>Inside Envelope</h2><div class="stat" style="font-size:1.15rem;color:var(--ok)" id="ex-inside">—</div></div>
      <div class="card" style="padding:12px"><h2>Partial (Preliminary)</h2><div class="stat" style="font-size:1.15rem;color:var(--warn)" id="ex-partial">—</div></div>
      <div class="card" style="padding:12px"><h2>Outside Envelope</h2><div class="stat" style="font-size:1.15rem;color:var(--bad)" id="ex-outside">—</div></div>
    </div>
  </section>
  <section class="card">
    <h2>Decision Matrix &amp; Tradeoffs</h2>
    <div id="ex-matrix"></div>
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

const EXPLORER_CARDS = ${explorerJson};
const REPO_BLOB = "https://github.com/chrispiccaro18/harness-learning/blob/master/";
const EX_PRESETS = {
  "customer-ops": { model: "claude-haiku-5-5", worker_model: "gemma4:e2b-lab16k", modality: "text", tool_count: 10, max_turns: 8, glossary_terms: 346, trust_scope: "untrusted", world_lifetime: "in-memory", has_side_effects: true },
  "chem-erp": { model: "claude-haiku-5-5", worker_model: "", modality: "text", tool_count: 42, max_turns: 16, glossary_terms: 30, trust_scope: "untrusted", world_lifetime: "in-memory", has_side_effects: true },
  "spygame": { model: "claude-haiku-5-5", worker_model: "", modality: "vision", tool_count: 8, max_turns: 40, glossary_terms: 10, trust_scope: "trusted", world_lifetime: "external-process", has_side_effects: true },
  "minimal": { model: "claude-haiku-5-5", worker_model: "", modality: "text", tool_count: 6, max_turns: 10, glossary_terms: 10, trust_scope: "trusted", world_lifetime: "in-memory", has_side_effects: false },
};
function pickOptionId(cardId, s) {
  switch (cardId) {
    case "DC-01": return s.worker_model ? "orchestrator-workers" : (s.has_side_effects || s.trust_scope === "untrusted") ? "single-gated" : "tool-loop";
    case "DC-02": return !s.worker_model ? "cloud-only" : s.worker_model.startsWith("qwen3") ? "qwen3-8b-analytical" : "gemma4-prefetch-checked";
    case "DC-03": return s.glossary_terms <= 25 ? "scoped-prompt" : (s.worker_model && s.worker_model.startsWith("gemma4")) ? "fts5-prefetch-checked" : "fts5-claims";
    case "DC-04": return s.tool_count > 40 ? "code-mode-or-deferred" : "direct-tools";
    case "DC-05": return (s.has_side_effects || s.trust_scope === "untrusted") ? "paired-rule-spec-and-budget" : "read-only-unrestricted";
    case "DC-06": return (s.worker_model || s.tool_count > 20 || !s.model.startsWith("claude-")) ? "code-validated-schemas" : "strict-anthropic";
    case "DC-07": return "append-only-prefix-cache";
    case "DC-08": return (s.max_turns > 15 || s.modality === "vision") ? "staged-compaction" : "uncompacted-short";
    case "DC-09": return (s.world_lifetime === "external-process" || s.max_turns > 15) ? "append-only-session-log" : "in-memory-restart";
    case "DC-10": return s.tool_count <= 40 ? "direct-host-tools" : (s.has_side_effects || s.trust_scope === "untrusted") ? "worker-vm-callback-gate" : "worker-vm-readonly";
    case "DC-11": return (!s.has_side_effects && s.trust_scope === "trusted" && s.glossary_terms <= 25 && s.max_turns <= 15) ? "stateless-session" : "harness-memory-file";
    case "DC-12": return (s.world_lifetime === "external-process" || s.max_turns > 15 || s.has_side_effects) ? "delta-sync-tool-boundary" : "sync-request-scoped";
    case "DC-13": return "interleaved-control-sweep";
    default: return "";
  }
}
function checkFit(opt, s) {
  const env = opt.tested_envelope || {};
  const reasons = [];
  if (opt.strength !== "mechanism") {
    if (env.models && !env.models.includes(s.model)) reasons.push("model " + s.model + " not in tested envelope");
    if (s.worker_model && env.models && !env.models.includes(s.worker_model)) reasons.push("worker " + s.worker_model + " not tested");
  }
  if (env.modalities && !env.modalities.includes(s.modality)) reasons.push("modality " + s.modality + " not tested");
  if (env.max_tools != null && s.tool_count > env.max_tools) reasons.push("tool_count " + s.tool_count + " > max " + env.max_tools);
  if (env.max_turns != null && s.max_turns > env.max_turns) reasons.push("max_turns " + s.max_turns + " > max " + env.max_turns);
  if (env.max_terms != null && s.glossary_terms > env.max_terms) reasons.push("glossary_terms " + s.glossary_terms + " > max " + env.max_terms);
  if (env.trust_scopes && !env.trust_scopes.includes(s.trust_scope)) reasons.push("trust_scope " + s.trust_scope + " not tested");
  if (env.world_lifetimes && !env.world_lifetimes.includes(s.world_lifetime)) reasons.push("world_lifetime " + s.world_lifetime + " not tested");
  if (reasons.length > 0) return { fit: "outside", reason: reasons.join("; ") };
  if (opt.strength === "preliminary") return { fit: "partial", reason: "preliminary evidence (n < 5); screen/confirm before locking in" };
  return { fit: "inside", reason: "within tested envelope" };
}
function readSituation() {
  return {
    model: document.getElementById("ex-model").value,
    worker_model: document.getElementById("ex-worker").value || undefined,
    modality: document.getElementById("ex-modality").value,
    tool_count: Math.max(1, Number(document.getElementById("ex-tools").value) || 1),
    max_turns: Math.max(1, Number(document.getElementById("ex-turns").value) || 1),
    glossary_terms: Math.max(0, Number(document.getElementById("ex-terms").value) || 0),
    trust_scope: document.getElementById("ex-trust").value,
    world_lifetime: document.getElementById("ex-world").value,
    has_side_effects: document.getElementById("ex-effects").value === "true",
  };
}
function renderExplorer() {
  const s = readSituation();
  const tpl = s.worker_model ? "templates/orchestrator" : (s.has_side_effects || s.trust_scope === "untrusted") ? "templates/gated-agent" : "templates/tool-loop";
  let nInside = 0, nPartial = 0, nOutside = 0;
  const rows = EXPLORER_CARDS.map((card) => {
    const pid = pickOptionId(card.id, s);
    const opt = card.options.find((o) => o.id === pid) || card.options[0];
    const alts = card.options.filter((o) => o.id !== opt.id);
    const f = checkFit(opt, s);
    if (f.fit === "inside") nInside++; else if (f.fit === "partial") nPartial++; else nOutside++;
    const altHtml = alts.length === 0 ? "" : '<div class="alt-list"><details><summary>' + alts.length + ' alternative' + (alts.length > 1 ? 's' : '') + '</summary>' +
      alts.map((a) => '<div style="margin-top:4px"><strong>' + esc(a.label) + '</strong> <span class="pill pill-' + esc(a.strength) + '">' + esc(a.strength) + '</span> — ' + esc(a.tradeoffs) + '</div>').join("") +
      '</details></div>';
    return '<tr>' +
      '<td><code>' + esc(card.id) + '</code><div class="sub">' + esc(card.category) + '</div><div class="sub"><a class="guide-link" target="_blank" rel="noopener" href="' + REPO_BLOB + esc(card.guide) + '">' + esc(card.guide.replace("docs/guides/", "")) + '</a></div></td>' +
      '<td><strong>' + esc(opt.label) + '</strong><div class="sub">' + esc(opt.summary) + '</div>' + altHtml + '</td>' +
      '<td><span class="pill pill-' + esc(opt.strength) + '">' + esc(opt.strength) + '</span><div class="sub">' + opt.evidence.slice(0, 3).map((e) => esc(e)).join(" · ") + '</div></td>' +
      '<td><span class="pill pill-' + esc(f.fit) + '">' + esc(f.fit) + '</span><div class="sub">' + esc(f.reason) + '</div></td>' +
      '<td style="font-size:0.82rem;color:#cbd2e1">' + esc(opt.tradeoffs) + '</td>' +
      '</tr>';
  });
  document.getElementById("ex-template").textContent = tpl;
  document.getElementById("ex-inside").textContent = nInside + " / " + EXPLORER_CARDS.length;
  document.getElementById("ex-partial").textContent = String(nPartial);
  document.getElementById("ex-outside").textContent = String(nOutside);
  document.getElementById("ex-matrix").innerHTML = '<table><thead><tr><th>Card</th><th>Recommended Choice</th><th>Strength &amp; Evidence</th><th>Envelope Fit</th><th>Tradeoffs</th></tr></thead><tbody>' + rows.join("") + '</tbody></table>';
}
for (const btn of document.querySelectorAll(".tab")) {
  btn.addEventListener("click", () => {
    for (const b of document.querySelectorAll(".tab")) b.classList.remove("active");
    btn.classList.add("active");
    const target = btn.getAttribute("data-tab");
    document.getElementById("tab-observatory").style.display = target === "observatory" ? "" : "none";
    document.getElementById("tab-explorer").style.display = target === "explorer" ? "" : "none";
    if (target === "explorer") renderExplorer();
  });
}
for (const id of ["ex-model", "ex-worker", "ex-modality", "ex-tools", "ex-turns", "ex-terms", "ex-trust", "ex-world", "ex-effects"]) {
  document.getElementById(id).addEventListener("change", renderExplorer);
  document.getElementById(id).addEventListener("input", renderExplorer);
}
for (const btn of document.querySelectorAll("[data-preset]")) {
  btn.addEventListener("click", () => {
    const p = EX_PRESETS[btn.getAttribute("data-preset")];
    if (!p) return;
    document.getElementById("ex-model").value = p.model;
    document.getElementById("ex-worker").value = p.worker_model;
    document.getElementById("ex-modality").value = p.modality;
    document.getElementById("ex-tools").value = String(p.tool_count);
    document.getElementById("ex-turns").value = String(p.max_turns);
    document.getElementById("ex-terms").value = String(p.glossary_terms);
    document.getElementById("ex-trust").value = p.trust_scope;
    document.getElementById("ex-world").value = p.world_lifetime;
    document.getElementById("ex-effects").value = String(p.has_side_effects);
    renderExplorer();
  });
}
renderExplorer();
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
