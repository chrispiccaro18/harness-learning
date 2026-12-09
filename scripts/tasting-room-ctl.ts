// Private Tasting Room Control Plane (:8788, Tailscale-only).
//
// Strictly isolated from the read-only Tasting Room (:8787). Provides:
//   - GET  /                Private Control UI (launch form + retry/cancel)
//   - GET  /healthz         Liveness probe
//   - GET  /api/templates   Allowlisted sweep template metadata
//   - GET  /api/status      Current rioja lock + job statuses
//   - POST /api/launch      Validate structured params via templates.ts & open Combined Launch PR
//   - POST /api/retry       Allowlisted `rioja retry <job>` (strict job ID validation)
//   - POST /api/cancel      Allowlisted `rioja cancel <job>` (strict job ID validation)
//
// Security invariants:
// - Never runs raw shell commands or accepts arbitrary argv.
// - Enforces Sec-Fetch-Site / Origin checks, JSON Content-Type, and 32 KiB body cap on POST.
// - Never shares a process or ingress path with read-only `:8787`.
//
// Env:
//   TASTING_ROOM_CTL_BIND          bind address (default 127.0.0.1; set 100.110.63.21 on spain)
//   TASTING_ROOM_CTL_PORT          port (default 8788)
//   TASTING_ROOM_CTL_ORIGIN        optional exact allowed Origin header (e.g. https://portugal.<tailnet>.ts.net:8443)
//   TASTING_ROOM_CTL_GITHUB_TOKEN  fine-grained PAT (Contents: write, Pull requests: write) for opening launch PRs
//   RIOJA_GITHUB_REPO              owner/name (default parsed from origin remote)
//   RIOJA_HOME                     job store (default /srv/chorizo)
//   RIOJA_REPO                     canonical git clone (default /srv/harness-lab/repo)

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancel, retry } from "./rioja/core.ts";
import { loadSweepCandidates, type SweepCandidate } from "./rioja/candidates.ts";
import { repoFromRemote } from "./rioja/github.ts";
import { harnessFromPath } from "./rioja/job.ts";
import { attemptDir, type JobStatus, listStatuses, readLock, readStatus } from "./rioja/store.ts";
import {
  ALLOWED_MIXED_ARMS,
  ALLOWED_OLLAMA_MODELS,
  ALLOWED_RUN_COUNTS,
  ALLOWED_WORKERS,
  buildLaunchPlan,
  type LaunchPlan,
  loadPlanContextFromDisk,
  MAX_TEMPLATE_USD,
  MAX_TIMEOUT_MIN,
  MIN_TEMPLATE_USD,
  MIN_TIMEOUT_MIN,
  type PlanContext,
  SWEEP_TEMPLATES,
  writeLaunchPlan,
} from "./rioja/templates.ts";
import { realDeps } from "./rioja.ts";

const SAFE_JOB_ID_RE = /^q-\d{3,}(?:\.[a-z0-9-]+)?$/;
const SAFE_WORKER_RE = /^[a-z][a-z0-9-]*$/;
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_TAIL_READ_BYTES = 64 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

export type PendingLaunch = {
  queueId: string;
  claim: string;
  branch: string;
  prUrl: string;
  prNumber?: number;
  launchedAt: string;
};

export type WorkerLogInfo = {
  worker: string;
  hasMain: boolean;
  hasPreflight: boolean;
  mainBytes: number;
  preflightBytes: number;
};

export type JobLogTail = {
  job: string;
  attempt: number;
  worker: string;
  phase: "main" | "preflight";
  bytes: number;
  updatedAt: string | null;
  text: string;
};

export type TastingRoomCtlDeps = {
  home: string;
  repo: string;
  observatoryDir?: string;
  ghRepo?: string;
  allowedOrigin?: string;
  loadPlanContext: () => PlanContext;
  loadCandidates?: (excludeClaims: ReadonlySet<string>) => SweepCandidate[];
  /** Optional check for whether a repo-relative path (e.g. findings `.md`) exists on master. */
  repoFileExists?: (relPath: string) => boolean;
  openLaunchPr: (plan: LaunchPlan) => Promise<{ prUrl: string; prNumber?: number }>;
  retryJob: (job: string) => Promise<string>;
  cancelJob: (job: string) => Promise<string>;
  log?: (msg: string) => void;
};

/** Inspect worker log files present under a job's attempt directory. */
export function listJobWorkers(home: string, job: string, attempt: number): WorkerLogInfo[] {
  const dir = attemptDir(home, job, attempt);
  if (!existsSync(dir)) return [];
  const out: WorkerLogInfo[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith("worktree") || !SAFE_WORKER_RE.test(entry.name)) continue;
    const mainFile = join(dir, entry.name, "stdout.log");
    const preFile = join(dir, entry.name, "preflight", "stdout.log");
    const hasMain = existsSync(mainFile);
    const hasPreflight = existsSync(preFile);
    if (!hasMain && !hasPreflight) continue;
    out.push({
      worker: entry.name,
      hasMain,
      hasPreflight,
      mainBytes: hasMain ? statSync(mainFile).size : 0,
      preflightBytes: hasPreflight ? statSync(preFile).size : 0,
    });
  }
  return out.sort((a, b) => a.worker.localeCompare(b.worker));
}

/** Read the latest Observatory Meta Brief, Digest summary, Drift check, Field counters, and Haiku-vs-Ollama shadow comparison from `observatoryDir`. */
export function readObservatorySummary(observatoryDir: string): {
  observatoryDir: string;
  latestMeta: unknown | null;
  latestDigest: unknown | null;
  latestComparison: unknown | null;
  latestDrift: unknown | null;
  latestCounters: unknown | null;
} {
  const newestJson = (sub: string): { file: string; data: unknown } | null => {
    const dir = join(observatoryDir, "scratch", sub);
    if (!existsSync(dir)) return null;
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .reverse();
    for (const f of files) {
      try {
        return { file: f, data: JSON.parse(readFileSync(join(dir, f), "utf8")) };
      } catch {
        // skip unreadable/partial json
      }
    }
    return null;
  };

  const meta = newestJson("meta");
  const digest = newestJson("digests");
  const cmp = newestJson("comparisons");
  const drift = newestJson("drift");
  const counters = newestJson("counters");
  return {
    observatoryDir,
    latestMeta: meta ? { file: meta.file, ...(meta.data as Record<string, unknown>) } : null,
    latestDigest: digest ? { file: digest.file, ...(digest.data as Record<string, unknown>) } : null,
    latestComparison: cmp ? { file: cmp.file, ...(cmp.data as Record<string, unknown>) } : null,
    latestDrift: drift ? { file: drift.file, ...(drift.data as Record<string, unknown>) } : null,
    latestCounters: counters ? { file: counters.file, ...(counters.data as Record<string, unknown>) } : null,
  };
}

/** Read the last `maxLines` (up to 64 KiB) of a worker's stdout.log without spawning a shell. */
export function readJobLogTail(
  home: string,
  job: string,
  worker: string,
  phase: "main" | "preflight" = "main",
  maxLines = 60,
): JobLogTail | null {
  if (!SAFE_JOB_ID_RE.test(job) || !SAFE_WORKER_RE.test(worker)) return null;
  const st = readStatus(home, job);
  if (!st) return null;
  const dir = attemptDir(home, job, st.attempt);
  const file = phase === "preflight" ? join(dir, worker, "preflight", "stdout.log") : join(dir, worker, "stdout.log");
  if (!existsSync(file)) return null;
  const stat = statSync(file);
  const readBytes = Math.min(stat.size, MAX_TAIL_READ_BYTES);
  const start = Math.max(0, stat.size - readBytes);
  const buf = Buffer.alloc(readBytes);
  const fd = openSync(file, "r");
  try {
    if (readBytes > 0) readSync(fd, buf, 0, readBytes, start);
  } finally {
    closeSync(fd);
  }
  const clampedLines = Math.max(1, Math.min(200, Math.round(maxLines)));
  const cleaned = buf.toString("utf8").replace(ANSI_RE, "");
  const lines = cleaned.split(/\r?\n/);
  const tail = lines.slice(-clampedLines).join("\n");
  return {
    job,
    attempt: st.attempt,
    worker,
    phase,
    bytes: stat.size,
    updatedAt: stat.mtime.toISOString(),
    text: tail,
  };
}

function findReportPath(st: JobStatus, exists: (relPath: string) => boolean): string | null {
  const harness = harnessFromPath(st.path);
  if (!harness) return null;
  const candidates = [
    `field/${harness}/runs/${st.job}.md`,
    ...(st.job !== st.queue_id ? [`field/${harness}/runs/${st.queue_id}.md`] : []),
  ];
  return candidates.find((p) => exists(p)) ?? null;
}

/** Validate Origin and Sec-Fetch-Site headers on mutating POST requests. */
export function checkWriteRequestOrigin(req: IncomingMessage, allowedOrigin?: string): string | null {
  const sfs = req.headers["sec-fetch-site"];
  if (typeof sfs === "string" && sfs !== "same-origin" && sfs !== "none") {
    return `cross-site request blocked (Sec-Fetch-Site: ${sfs})`;
  }
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin !== "") {
    if (allowedOrigin) {
      if (origin !== allowedOrigin) return `origin "${origin}" does not match allowed origin`;
    } else {
      try {
        const parsed = new URL(origin);
        if (parsed.host !== req.headers.host) {
          return `origin host "${parsed.host}" does not match Host "${String(req.headers.host ?? "")}"`;
        }
      } catch {
        return `invalid Origin header "${origin}"`;
      }
    }
  }
  return null;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const ct = req.headers["content-type"] ?? "";
    if (!ct.toLowerCase().startsWith("application/json")) {
      reject(Object.assign(new Error("Content-Type must be application/json"), { statusCode: 415 }));
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error("request body too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(JSON.parse(text));
      } catch (err) {
        reject(Object.assign(new Error(`invalid JSON: ${(err as Error).message}`), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

const CTL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Harness Lab · Tasting Room Control (Private)</title>
<style>
  :root { color-scheme: dark; --bg: #0f1117; --card: #171a23; --border: #272c3a; --text: #e6e9f2; --muted: #8b93a7; --ok: #34d399; --warn: #fbbf24; --bad: #f87171; --accent: #60a5fa; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
  header { display: flex; justify-content: space-between; align-items: center; padding: 16px 24px; border-bottom: 1px solid var(--border); background: var(--card); }
  header h1 { margin: 0; font-size: 1.15rem; }
  main { max-width: 980px; margin: 20px auto; padding: 0 20px 40px; display: grid; gap: 20px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 18px; }
  .card h2 { margin: 0 0 12px; font-size: 0.95rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  label { display: block; font-size: 0.84rem; color: var(--muted); margin: 10px 0 4px; }
  input, select, textarea { width: 100%; background: #10131b; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; font-size: 0.9rem; }
  .row { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
  .checks { display: flex; flex-wrap: wrap; gap: 8px 14px; margin-top: 6px; }
  .checks label { display: inline-flex; align-items: center; gap: 6px; margin: 0; color: var(--text); }
  .checks input { width: auto; }
  button { background: #232838; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 8px 14px; cursor: pointer; font-size: 0.88rem; }
  button.primary { background: #1d4ed8; border-color: #2563eb; }
  button.danger { border-color: var(--bad); color: var(--bad); }
  table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
  th, td { text-align: left; padding: 8px; border-bottom: 1px solid var(--border); }
  pre { background: #10131b; padding: 12px; border-radius: 8px; overflow: auto; font-size: 0.82rem; }
</style>
</head>
<body>
<header>
  <h1>Harness Lab · Tasting Room Control <span style="color:var(--warn);font-weight:400">(private · Tailscale only)</span></h1>
</header>
<main>
  <section class="card">
    <h2>Potential q-NNN Candidates</h2>
    <div id="pending-launches" style="display:none;margin-bottom:10px"></div>
    <div id="candidates">loading…</div>
  </section>
  <section class="card">
    <h2>Launch Parameterized Sweep (Opens Combined Launch PR)</h2>
    <form id="launch-form">
      <div class="row">
        <div><label>Ollama Model</label><select id="ollama_model"></select></div>
        <div><label>Runs / Worker</label><select id="runs"><option value="5">5 (screen)</option><option value="10">10 (guide-change)</option></select></div>
        <div><label>Max USD</label><input id="max_usd" type="number" step="0.1" min="0.5" max="5" value="2" /></div>
        <div><label>Timeout (min)</label><input id="timeout_min" type="number" min="15" max="180" value="90" /></div>
        <div><label>Slug (optional)</label><input id="slug" placeholder="e.g. r2" /></div>
      </div>
      <div class="checks" style="margin-top:10px">
        <label><input type="checkbox" id="thinking" /> Enable local model thinking (<code>--thinking</code>)</label>
      </div>
      <label>Workers</label>
      <div class="checks" id="workers"></div>
      <label>Arms (pick at least 2: treatment + in-sweep control)</label>
      <div class="checks" id="arms"></div>
      <div class="row">
        <div><label>Claim (Ground Rule 8)</label><input id="claim" required /></div>
        <div><label>Control</label><input id="control" required placeholder="e.g. haiku+fts5-claims in same sweep" /></div>
      </div>
      <div class="row">
        <div><label>Expect</label><input id="expect" required /></div>
        <div><label>Falsified If</label><input id="falsified_if" required /></div>
      </div>
      <div class="row">
        <div><label>Detail</label><input id="detail" required value="Parameterized mixed-model sweep launched from Tasting Room Control." /></div>
        <div><label>Lands In (comma-separated)</label><input id="lands_in" required value="docs/guides/providers.md" /></div>
      </div>
      <div style="margin-top:14px"><button class="primary" type="submit">Validate &amp; Open Launch PR</button></div>
    </form>
    <pre id="launch-out" style="display:none;margin-top:12px"></pre>
  </section>
  <section class="card">
    <h2>Observatory (Latest Watch · Track B Picks · Shadow Ollama)</h2>
    <div id="observatory">loading…</div>
  </section>
  <section class="card">
    <h2>Active / Recent rioja Jobs (Logs · Findings · Retry / Cancel)</h2>
    <div id="jobs">loading…</div>
  </section>
  <section class="card" id="log-card" style="display:none">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px">
      <h2 style="margin:0" id="log-title">Live Log Tail</h2>
      <div style="display:flex;gap:8px;align-items:center">
        <span id="log-meta" style="font-size:0.8rem;color:var(--muted)"></span>
        <select id="log-phase" style="width:auto;padding:4px 8px;font-size:0.82rem"><option value="main">main</option><option value="preflight">preflight</option></select>
        <button type="button" onclick="refreshTail()">Refresh</button>
        <button type="button" onclick="closeTail()">Close</button>
      </div>
    </div>
    <div id="log-workers" style="display:flex;gap:8px;margin-bottom:10px"></div>
    <pre id="log-body" style="max-height:420px;white-space:pre-wrap">loading…</pre>
  </section>
</main>
<script>
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
let loadedCandidates = [];
let pendingLaunches = [];
let selectedSource = { kind: "field", ref: "customer-ops" };
let selectedData = "field/customer-ops/compare-mixed-models.ts";
let activeTail = null;
let tailTimer = null;
async function init() {
  const tpl = await fetch("/api/templates").then((r) => r.json());
  document.getElementById("ollama_model").innerHTML = tpl.models.map((m) => '<option value="' + esc(m) + '">' + esc(m) + '</option>').join("");
  document.getElementById("workers").innerHTML = tpl.workers.map((w) => '<label><input type="checkbox" name="worker" value="' + esc(w) + '" checked /> ' + esc(w) + '</label>').join("");
  document.getElementById("arms").innerHTML = tpl.arms.map((a) => '<label><input type="checkbox" name="arm" value="' + esc(a) + '" /> ' + esc(a) + '</label>').join("");
  await Promise.all([refreshCandidates(), refreshObservatory(), refreshJobs()]);
}
async function refreshObservatory() {
  const el = document.getElementById("observatory");
  const data = await fetch("/api/observatory").then((r) => r.json());
  const parts = [];
  if (data.latestMeta && data.latestMeta.synthesis) {
    const syn = data.latestMeta.synthesis;
    const picks = syn.top_track_b_candidates || [];
    parts.push('<p style="color:var(--muted);margin:0 0 8px">Latest Meta Brief: <strong>' + esc(data.latestMeta.file) + '</strong> (' + esc(data.latestMeta.generated_at || "") + ') · ' + picks.length + ' Track B pick(s) · ' + (syn.convergences || []).length + ' convergence(s)</p>');
    if (picks.length > 0) {
      parts.push('<table><thead><tr><th>Track B Pick</th><th>Target</th><th>Hypothesis</th></tr></thead><tbody>' + picks.map((p) => '<tr><td><strong>' + esc(p.title || p.slug || "") + '</strong>' + (p.repo ? '<div style="font-size:0.78rem;color:var(--muted)"><code>' + esc(p.repo) + (p.id ? " · " + esc(p.id) : "") + '</code></div>' : '') + '</td><td><code>' + esc(p.lesson_or_template || p.integration_target || "") + '</code></td><td>' + esc(p.minimal_trap_hypothesis || p.hypothesis || p.claim || p.promotion_reason || "") + '</td></tr>').join("") + '</tbody></table>');
    }
  }
  if (data.latestDigest && Array.isArray(data.latestDigest.repos)) {
    const active = data.latestDigest.repos.filter((r) => (r.escalation_tier || 0) >= 1);
    parts.push('<p style="color:var(--muted);margin:12px 0 6px">Latest Watch Digest: <strong>' + esc(data.latestDigest.file) + '</strong> (' + active.length + ' active of ' + data.latestDigest.repos.length + ' repos)</p>');
    if (active.length > 0) {
      parts.push('<table><thead><tr><th>Repo</th><th>Tier</th><th>Score</th><th>Triage</th></tr></thead><tbody>' + active.map((r) => { const score = r.total_score !== undefined ? r.total_score : (r.signals ? r.signals.total_score : ""); return '<tr><td><code>' + esc(r.repo || (r.signals && r.signals.repo) || "") + '</code></td><td>T' + esc(r.escalation_tier) + '</td><td>' + esc(typeof score === "number" ? score.toFixed(1) : score) + '</td><td>' + esc(r.triage ? r.triage.items.length + " items" : (r.triage_skipped_reason || "—")) + '</td></tr>'; }).join("") + '</tbody></table>');
    }
  }
  if (data.latestComparison && Array.isArray(data.latestComparison.comparisons) && data.latestComparison.comparisons.length > 0) {
    parts.push('<p style="color:var(--muted);margin:12px 0 6px">Haiku vs. Local Ollama Shadow Triage (' + esc(data.latestComparison.file) + ')</p>');
    parts.push('<table><thead><tr><th>Repo</th><th>Shadow Model</th><th>Overlap</th><th>Haiku-only</th><th>Ollama-only</th><th>Wall (H / O)</th></tr></thead><tbody>' + data.latestComparison.comparisons.map((c) => '<tr><td><code>' + esc(c.repo) + '</code></td><td><code>' + esc(c.shadow_model) + '</code></td><td>' + esc((c.overlap || []).length) + '</td><td>' + esc((c.primary_only || []).length) + '</td><td>' + esc((c.shadow_only || []).length) + '</td><td>' + esc(c.primary_wall_s) + 's / ' + esc(c.shadow_wall_s) + 's' + (c.shadow_error ? ' <span style="color:var(--bad)" title="' + esc(c.shadow_error) + '">ERR</span>' : '') + '</td></tr>').join("") + '</tbody></table>');
  }
  if (data.latestDrift) {
    const d = data.latestDrift;
    const alerts = Array.isArray(d.alerts) ? d.alerts : [];
    const warns = alerts.filter((a) => a.severity === "warn");
    const revCount = Array.isArray(d.revisit_triggers) ? d.revisit_triggers.length : 0;
    const gapCount = Array.isArray(d.decision_gaps) ? d.decision_gaps.length : 0;
    parts.push('<p style="color:var(--muted);margin:12px 0 6px">Drift &amp; Revisit Checks (' + esc(d.file) + '): SDK <code>' + esc(d.sdk_version) + '</code> · Model <code>' + esc(d.default_model) + '</code> · ' + revCount + ' open <em>revisit when</em> · ' + gapCount + ' decision gap(s) · <strong style="color:' + (warns.length > 0 ? 'var(--warn)' : 'var(--ok)') + '">' + warns.length + ' warning(s)</strong></p>');
    if (alerts.length > 0) {
      parts.push('<ul style="margin:4px 0 0;padding-left:18px;font-size:0.84rem">' + alerts.slice(0, 8).map((a) => '<li><strong style="color:' + (a.severity === "warn" ? 'var(--warn)' : 'var(--muted)') + '">[' + esc(a.severity) + ']</strong> ' + esc(a.message) + '</li>').join("") + '</ul>');
    }
  }
  if (data.latestCounters && data.latestCounters.totals) {
    const fc = data.latestCounters;
    const t = fc.totals;
    const models = Object.entries(fc.by_model || {});
    parts.push('<p style="color:var(--muted);margin:12px 0 6px">Field Trace Counters (' + esc(fc.file) + ' · ' + (fc.jobs_scanned || []).length + ' recent sweep(s)): <strong>' + esc(t.turns) + '</strong> turns · <strong>' + esc(t.cache_hit_pct) + '%</strong> cache hit · <strong>' + esc(t.tool_errors) + '</strong> tool errs · <strong>$' + esc(Number(t.est_cost_usd || 0).toFixed(4)) + '</strong> est API · <strong>' + (fc.unqueued_field_claims || []).length + '</strong> unqueued claim(s)</p>');
    if (models.length > 0) {
      parts.push('<table><thead><tr><th>Model</th><th>Turns</th><th>Cache Hit</th><th>Tool Calls / Errs</th><th>Mean Turn</th><th>Est API</th></tr></thead><tbody>' + models.map(([m, b]) => '<tr><td><code>' + esc(m) + '</code></td><td>' + esc(b.turns) + '</td><td>' + esc(b.cache_hit_pct) + '%</td><td>' + esc(b.tool_calls) + ' / ' + esc(b.tool_errors) + '</td><td>' + esc(b.mean_ms) + 'ms</td><td>$' + esc(Number(b.est_cost_usd || 0).toFixed(4)) + '</td></tr>').join("") + '</tbody></table>');
    }
  }
  el.innerHTML = parts.length > 0 ? parts.join("") : '<p style="color:var(--muted);margin:0">No Observatory runs yet. Enable <code>observatory-watch.timer</code> on <code>spain</code> (see <code>docs/observatory.md</code>).</p>';
}
async function refreshCandidates() {
  const data = await fetch("/api/candidates").then((r) => r.json());
  loadedCandidates = data.candidates || [];
  pendingLaunches = data.pendingLaunches || [];
  renderCandidates();
}
function renderCandidates() {
  const pendEl = document.getElementById("pending-launches");
  if (pendingLaunches.length) {
    pendEl.style.display = "";
    pendEl.innerHTML = pendingLaunches.map((p) =>
      '<div style="padding:8px 10px;background:#10131b;border:1px solid var(--border);border-radius:6px;margin-bottom:6px;font-size:0.84rem">' +
      '<span style="color:var(--warn)">Pending Launch PR</span> <code>' + esc(p.queueId) + '</code> — ' +
      '<a href="' + esc(p.prUrl) + '" target="_blank" rel="noreferrer" style="color:var(--accent)">' + esc(p.prUrl) + '</a></div>'
    ).join("");
  } else {
    pendEl.style.display = "none";
  }
  const el = document.getElementById("candidates");
  if (!loadedCandidates.length) { el.textContent = "No unqueued candidates found."; return; }
  el.innerHTML = '<table><thead><tr><th>Origin</th><th>Candidate</th><th>Action</th></tr></thead><tbody>' +
    loadedCandidates.map((c, idx) => '<tr><td><code>' + esc(c.origin) + '</code>' + (c.ready ? ' <span style="color:var(--ok);font-size:0.78rem">ready</span>' : '') + '</td>' +
      '<td><strong>' + esc(c.title) + '</strong><div style="color:var(--muted);font-size:0.82rem">' + esc(c.summary) + '</div></td>' +
      '<td><button type="button" onclick="loadCandidate(' + idx + ')">Load into form</button></td></tr>').join("") +
    '</tbody></table>';
}
window.loadCandidate = (idx) => {
  const c = loadedCandidates[idx];
  if (!c || !c.prefill) return;
  const p = c.prefill;
  if (p.ollama_model) document.getElementById("ollama_model").value = p.ollama_model;
  if (p.runs) document.getElementById("runs").value = String(p.runs);
  if (p.max_usd != null) document.getElementById("max_usd").value = String(p.max_usd);
  if (p.timeout_min != null) document.getElementById("timeout_min").value = String(p.timeout_min);
  document.getElementById("slug").value = p.slug || "";
  document.getElementById("thinking").checked = Boolean(p.thinking);
  if (Array.isArray(p.workers)) {
    for (const cb of document.querySelectorAll('input[name="worker"]')) cb.checked = p.workers.includes(cb.value);
  }
  if (Array.isArray(p.arms)) {
    for (const cb of document.querySelectorAll('input[name="arm"]')) cb.checked = p.arms.includes(cb.value);
  }
  if (p.claim != null) document.getElementById("claim").value = p.claim;
  if (p.control != null) document.getElementById("control").value = p.control;
  if (p.expect != null) document.getElementById("expect").value = p.expect;
  if (p.falsified_if != null) document.getElementById("falsified_if").value = p.falsified_if;
  if (p.detail != null) document.getElementById("detail").value = p.detail;
  if (Array.isArray(p.lands_in)) document.getElementById("lands_in").value = p.lands_in.join(", ");
  selectedSource = p.source || { kind: "field", ref: "customer-ops" };
  selectedData = p.data || "field/customer-ops/compare-mixed-models.ts";
  document.getElementById("launch-form").scrollIntoView({ behavior: "smooth" });
};
async function refreshJobs() {
  const st = await (await fetch("/api/status")).json();
  const el = document.getElementById("jobs");
  if (!st.jobs.length) { el.textContent = "No jobs in store."; return; }
  el.innerHTML = '<table><thead><tr><th>Job</th><th>State</th><th>Spend</th><th>Workers / Findings</th><th>Actions</th></tr></thead><tbody>' +
    st.jobs.map((j) => {
      const workers = (j.workers || []).map((w) => w.worker);
      const tailBtn = workers.length
        ? '<button type="button" onclick="openTail(\\'' + esc(j.job) + '\\', ' + esc(JSON.stringify(workers)) + ', \\'' + esc(j.state) + '\\')">Tail logs</button> '
        : '';
      const reportLink = j.reportUrl
        ? '<a href="' + esc(j.reportUrl) + '" target="_blank" rel="noreferrer" style="color:var(--accent);text-decoration:none;font-weight:500">Findings →</a>'
        : (j.commitUrl ? '<a href="' + esc(j.commitUrl) + '" target="_blank" rel="noreferrer" style="color:var(--muted);font-size:0.8rem">commit ' + esc((j.sha || "").slice(0, 7)) + '</a>' : '—');
      const wList = workers.length ? '<div style="color:var(--muted);font-size:0.78rem">' + esc(workers.join(", ")) + '</div>' : '';
      return '<tr><td><code>' + esc(j.job) + '</code><div style="color:var(--muted);font-size:0.78rem">attempt ' + j.attempt + '</div></td>' +
        '<td>' + esc(j.state) + (j.error ? '<div style="color:var(--bad);font-size:0.78rem">' + esc(j.error) + '</div>' : '') + '</td>' +
        '<td>$' + (j.spent_usd || 0).toFixed(4) + '</td>' +
        '<td>' + reportLink + wList + '</td>' +
        '<td>' + tailBtn +
        (j.state === "failed" || j.state === "cancelled" ? '<button type="button" onclick="act(\\'retry\\',\\'' + esc(j.job) + '\\')">Retry</button> ' : '') +
        (j.state === "queued" || j.state === "preflight" || j.state === "running" ? '<button type="button" class="danger" onclick="act(\\'cancel\\',\\'' + esc(j.job) + '\\')">Cancel</button>' : '') +
        '</td></tr>';
    }).join("") + '</tbody></table>';
}
window.openTail = (job, workers, state) => {
  activeTail = { job, workers, worker: workers[0], state };
  document.getElementById("log-card").style.display = "";
  document.getElementById("log-title").textContent = "Log Tail · " + job;
  document.getElementById("log-workers").innerHTML = workers.map((w) =>
    '<button type="button" data-worker="' + esc(w) + '" onclick="selectWorker(\\'' + esc(w) + '\\')">' + esc(w) + '</button>'
  ).join("");
  document.getElementById("log-phase").onchange = () => refreshTail();
  if (tailTimer) clearInterval(tailTimer);
  refreshTail();
  if (state === "running" || state === "preflight") {
    tailTimer = setInterval(() => { refreshTail(); refreshJobs(); }, 5000);
  }
  document.getElementById("log-card").scrollIntoView({ behavior: "smooth" });
};
window.selectWorker = (w) => {
  if (!activeTail) return;
  activeTail.worker = w;
  refreshTail();
};
window.refreshTail = async () => {
  if (!activeTail) return;
  const phase = document.getElementById("log-phase").value;
  for (const btn of document.querySelectorAll("#log-workers button")) {
    btn.className = btn.getAttribute("data-worker") === activeTail.worker ? "primary" : "";
  }
  const url = "/api/logs?job=" + encodeURIComponent(activeTail.job) + "&worker=" + encodeURIComponent(activeTail.worker) + "&phase=" + encodeURIComponent(phase) + "&lines=80";
  const res = await fetch(url);
  const data = await res.json();
  if (!res.ok) {
    document.getElementById("log-meta").textContent = "";
    document.getElementById("log-body").textContent = data.error || "no log file yet";
    return;
  }
  document.getElementById("log-meta").textContent = activeTail.worker + " (" + phase + ") · " + data.bytes + " bytes · " + (data.updatedAt ? new Date(data.updatedAt).toLocaleTimeString() : "");
  const body = document.getElementById("log-body");
  body.textContent = data.text || "(empty log)";
  body.scrollTop = body.scrollHeight;
};
window.closeTail = () => {
  if (tailTimer) { clearInterval(tailTimer); tailTimer = null; }
  activeTail = null;
  document.getElementById("log-card").style.display = "none";
};
window.act = async (kind, job) => {
  const res = await fetch("/api/" + kind, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ job }) });
  const data = await res.json();
  alert(data.ok ? data.message : "Error: " + (data.error || JSON.stringify(data)));
  await refreshJobs();
};
document.getElementById("launch-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const workers = [...document.querySelectorAll('input[name="worker"]:checked')].map((i) => i.value);
  const arms = [...document.querySelectorAll('input[name="arm"]:checked')].map((i) => i.value);
  const slug = document.getElementById("slug").value.trim();
  const payload = {
    template: "mixed-model-sweep",
    ollama_model: document.getElementById("ollama_model").value,
    runs: Number(document.getElementById("runs").value),
    thinking: document.getElementById("thinking").checked,
    max_usd: Number(document.getElementById("max_usd").value),
    timeout_min: Number(document.getElementById("timeout_min").value),
    workers,
    arms,
    ...(slug ? { slug } : {}),
    source: selectedSource,
    claim: document.getElementById("claim").value.trim(),
    control: document.getElementById("control").value.trim(),
    expect: document.getElementById("expect").value.trim(),
    falsified_if: document.getElementById("falsified_if").value.trim(),
    detail: document.getElementById("detail").value.trim(),
    data: selectedData,
    lands_in: document.getElementById("lands_in").value.split(",").map((s) => s.trim()).filter(Boolean),
  };
  const out = document.getElementById("launch-out");
  out.style.display = "";
  out.textContent = "Submitting…";
  const res = await fetch("/api/launch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  const data = await res.json();
  out.textContent = JSON.stringify(data, null, 2);
  if (res.ok) await refreshCandidates();
});
init();
</script>
</body>
</html>
`;

/** Create the private Tasting Room Control HTTP server (does not call `listen`). */
export function createTastingRoomCtlServer(deps: TastingRoomCtlDeps): Server {
  const pendingLaunches = new Map<string, PendingLaunch>();
  const repoFileExists = deps.repoFileExists ?? ((relPath: string) => existsSync(join(deps.repo, relPath)));
  const sendJson = (res: import("node:http").ServerResponse, code: number, data: unknown) => {
    res.writeHead(code, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" });
    res.end(`${JSON.stringify(data)}\n`);
  };

  return createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");
    const url = parsedUrl.pathname;

    if (method === "GET" && url === "/healthz") {
      sendJson(res, 200, { ok: true, service: "tasting-room-ctl" });
      return;
    }
    if (method === "GET" && url === "/") {
      res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" });
      res.end(CTL_HTML);
      return;
    }
    if (method === "GET" && url === "/api/templates") {
      sendJson(res, 200, {
        templates: SWEEP_TEMPLATES,
        models: ALLOWED_OLLAMA_MODELS,
        arms: ALLOWED_MIXED_ARMS,
        workers: ALLOWED_WORKERS,
        runs: ALLOWED_RUN_COUNTS,
        limits: {
          min_usd: MIN_TEMPLATE_USD,
          max_usd: MAX_TEMPLATE_USD,
          min_timeout_min: MIN_TIMEOUT_MIN,
          max_timeout_min: MAX_TIMEOUT_MIN,
        },
      });
      return;
    }
    if (method === "GET" && url === "/api/candidates") {
      const ctx = deps.loadPlanContext();
      const queuedClaims = new Set(ctx.derived.items.map((i) => i.opened.claim.trim()));
      for (const claim of [...pendingLaunches.keys()]) {
        if (queuedClaims.has(claim)) pendingLaunches.delete(claim);
      }
      const excludeClaims = new Set(pendingLaunches.keys());
      const candidates = deps.loadCandidates
        ? deps.loadCandidates(excludeClaims)
        : loadSweepCandidates(deps.repo, { excludeClaims });
      sendJson(res, 200, { candidates, pendingLaunches: [...pendingLaunches.values()] });
      return;
    }
    if (method === "GET" && url === "/api/observatory") {
      const obsDir = deps.observatoryDir ?? deps.repo;
      sendJson(res, 200, readObservatorySummary(obsDir));
      return;
    }
    if (method === "GET" && url === "/api/status") {
      const jobs = listStatuses(deps.home)
        .sort((a, b) => (b.started_at ?? "").localeCompare(a.started_at ?? "") || b.job.localeCompare(a.job))
        .map((j) => {
          const reportPath = findReportPath(j, repoFileExists);
          return {
            ...j,
            workers: listJobWorkers(deps.home, j.job, j.attempt),
            ...(reportPath ? { reportPath } : {}),
            ...(reportPath && deps.ghRepo ? { reportUrl: `https://github.com/${deps.ghRepo}/blob/master/${reportPath}` } : {}),
            ...(deps.ghRepo && j.sha ? { commitUrl: `https://github.com/${deps.ghRepo}/commit/${j.sha}` } : {}),
          };
        });
      sendJson(res, 200, { lock: readLock(deps.home), jobs });
      return;
    }
    if (method === "GET" && url === "/api/logs") {
      const job = parsedUrl.searchParams.get("job") ?? "";
      const worker = parsedUrl.searchParams.get("worker") ?? "";
      const phase = parsedUrl.searchParams.get("phase") === "preflight" ? "preflight" : "main";
      const lines = Number.parseInt(parsedUrl.searchParams.get("lines") ?? "60", 10);
      if (!SAFE_JOB_ID_RE.test(job) || !SAFE_WORKER_RE.test(worker)) {
        sendJson(res, 400, { ok: false, error: "invalid job or worker parameter" });
        return;
      }
      const tail = readJobLogTail(deps.home, job, worker, phase, Number.isFinite(lines) ? lines : 60);
      if (!tail) {
        sendJson(res, 404, { ok: false, error: `no ${phase} log found for ${job}/${worker}` });
        return;
      }
      sendJson(res, 200, tail);
      return;
    }

    if (method === "POST" && (url === "/api/launch" || url === "/api/retry" || url === "/api/cancel")) {
      const originErr = checkWriteRequestOrigin(req, deps.allowedOrigin);
      if (originErr) {
        sendJson(res, 403, { ok: false, error: originErr });
        return;
      }
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const code = (err as { statusCode?: number }).statusCode ?? 400;
        sendJson(res, code, { ok: false, error: (err as Error).message });
        return;
      }

      if (url === "/api/launch") {
        const { plan, problems } = buildLaunchPlan(body, deps.loadPlanContext());
        if (!plan) {
          sendJson(res, 400, { ok: false, problems });
          return;
        }
        const claimKey = plan.openedEvent.claim.trim();
        const dup = pendingLaunches.get(claimKey);
        if (dup) {
          sendJson(res, 409, {
            ok: false,
            error: `Launch PR already open for this candidate (${dup.queueId}: ${dup.prUrl})`,
          });
          return;
        }
        try {
          const pr = await deps.openLaunchPr(plan);
          pendingLaunches.set(claimKey, {
            queueId: plan.queueId,
            claim: claimKey,
            branch: plan.branch,
            prUrl: pr.prUrl,
            ...(pr.prNumber !== undefined ? { prNumber: pr.prNumber } : {}),
            launchedAt: new Date().toISOString(),
          });
          deps.log?.(`launched ${plan.queueId} -> ${pr.prUrl}`);
          sendJson(res, 201, {
            ok: true,
            queueId: plan.queueId,
            jobPath: plan.jobPath,
            branch: plan.branch,
            prUrl: pr.prUrl,
            ...(pr.prNumber !== undefined ? { prNumber: pr.prNumber } : {}),
          });
        } catch (err) {
          sendJson(res, 502, { ok: false, error: (err as Error).message });
        }
        return;
      }

      const job = (body as { job?: unknown })?.job;
      if (typeof job !== "string" || !SAFE_JOB_ID_RE.test(job)) {
        sendJson(res, 400, { ok: false, error: `invalid job id "${String(job)}"` });
        return;
      }
      try {
        const message = url === "/api/retry" ? await deps.retryJob(job) : await deps.cancelJob(job);
        deps.log?.(`${url} ${job}: ${message}`);
        sendJson(res, 200, { ok: true, message });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return;
    }

    sendJson(res, method === "GET" || method === "POST" ? 404 : 405, { ok: false, error: "not found" });
  });
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

/** Real Git-backed Combined Launch PR opener using a temporary worktree + GitHub REST API. */
async function openGitBackedLaunchPr(repo: string, token: string, ghRepo: string, plan: LaunchPlan): Promise<{ prUrl: string; prNumber: number }> {
  git(repo, ["fetch", "--quiet", "origin", "master"]);
  const wt = mkdtempSync(join(tmpdir(), `tasting-ctl-${plan.queueId}-`));
  try {
    git(repo, ["worktree", "add", "-B", plan.branch, wt, "origin/master"]);
    writeLaunchPlan(wt, plan);
    git(wt, ["add", "docs/queue.jsonl", plan.jobPath]);
    git(wt, ["-c", "user.name=tasting-room-ctl", "-c", "user.email=tasting-room-ctl@users.noreply.github.com", "commit", "-m", plan.prTitle]);
    const pushUrl = `https://x-access-token:${token}@github.com/${ghRepo}.git`;
    git(wt, ["push", pushUrl, `HEAD:refs/heads/${plan.branch}`]);

    const res = await fetch(`https://api.github.com/repos/${ghRepo}/pulls`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "harness-lab-tasting-room-ctl",
      },
      body: JSON.stringify({
        title: plan.prTitle,
        head: plan.branch,
        base: "master",
        body: plan.prBody,
      }),
    });
    if (!res.ok) {
      throw new Error(`GitHub PR create failed (HTTP ${res.status}): ${await res.text()}`);
    }
    const pr = (await res.json()) as { html_url: string; number: number };
    return { prUrl: pr.html_url, prNumber: pr.number };
  } finally {
    try {
      if (existsSync(wt)) git(repo, ["worktree", "remove", "--force", wt]);
      git(repo, ["worktree", "prune"]);
    } catch {}
    rmSync(wt, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const bind = process.env.TASTING_ROOM_CTL_BIND ?? "127.0.0.1";
  const port = Number.parseInt(process.env.TASTING_ROOM_CTL_PORT ?? "8788", 10);
  const home = process.env.RIOJA_HOME ?? "/srv/chorizo";
  const repo = process.env.RIOJA_REPO ?? "/srv/harness-lab/repo";
  const observatoryDir = process.env.OBSERVATORY_DIR?.trim() || "/srv/observatory";
  const allowedOrigin = process.env.TASTING_ROOM_CTL_ORIGIN?.trim() || undefined;
  const token = process.env.TASTING_ROOM_CTL_GITHUB_TOKEN?.trim() || undefined;
  const ghRepo = process.env.RIOJA_GITHUB_REPO ?? repoFromRemote(git(repo, ["remote", "get-url", "origin"])) ?? undefined;
  const riojaDeps = realDeps();
  const log = (msg: string) => console.log(`${new Date().toISOString()} tasting-room-ctl: ${msg}`);

  const repoFileExists = (relPath: string): boolean => {
    try {
      execFileSync("git", ["-C", repo, "cat-file", "-e", `origin/master:${relPath}`], { stdio: "ignore" });
      return true;
    } catch {
      return existsSync(join(repo, relPath));
    }
  };

  const server = createTastingRoomCtlServer({
    home,
    repo,
    observatoryDir,
    ...(ghRepo ? { ghRepo } : {}),
    ...(allowedOrigin ? { allowedOrigin } : {}),
    loadPlanContext: () => loadPlanContextFromDisk(repo),
    loadCandidates: (excludeClaims) => loadSweepCandidates(repo, { excludeClaims }),
    repoFileExists,
    openLaunchPr: async (plan) => {
      if (!token || !ghRepo) {
        throw new Error("TASTING_ROOM_CTL_GITHUB_TOKEN and RIOJA_GITHUB_REPO are required to open Launch PRs");
      }
      return openGitBackedLaunchPr(repo, token, ghRepo, plan);
    },
    retryJob: (job) => retry(riojaDeps, job),
    cancelJob: (job) => cancel(riojaDeps, job),
    log,
  });

  server.listen(port, bind, () => {
    const addr = server.address() as AddressInfo;
    console.log(`tasting-room-ctl listening on http://${addr.address}:${addr.port} (home=${home}, repo=${repo}, gh=${token ? "on" : "off"})`);
  });
}
