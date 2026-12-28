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
import { buildRecommendations, draftQueueEnvelopeForGap } from "./builder/builder.ts";
import { DECISION_CARDS, type HarnessSituation } from "./builder/cards.ts";
import { checkHarnessUpgrade, type UpgradeReport } from "./builder/upgrade.ts";
import { runBrie } from "./ops/brie.ts";
import { loadBurrataMatrix, runBurrata } from "./ops/burrata.ts";
import { runCabrales } from "./ops/cabrales.ts";
import { runManchego } from "./ops/manchego.ts";
import { runParmigiano } from "./ops/parmigiano.ts";
import { deriveQueue } from "./queue.ts";
import { gitAuthEnv, redactSecrets } from "./rioja.ts";
import { cancel, retry } from "./rioja/core.ts";
import { loadSweepCandidates, type SweepCandidate } from "./rioja/candidates.ts";
import { repoFromRemote } from "./rioja/github.ts";
import { jobOutputDirFromPath } from "./rioja/job.ts";
import { attemptDir, type JobStatus, listStatuses, readLock, readStatus } from "./rioja/store.ts";
import { CANARY_SUITE } from "./observatory/canaries.ts";
import {
  ALLOWED_CLOUD_MODELS,
  ALLOWED_MIXED_ARMS,
  ALLOWED_OLLAMA_MODELS,
  ALLOWED_RUN_COUNTS,
  ALLOWED_WORKERS,
  buildLaunchPlan,
  CLOUD_SWEEP_SCRIPTS,
  type LaunchPlan,
  loadPlanContextFromRef,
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
const SAFE_CANDIDATE_ID_RE = /^[a-z0-9:._-]{1,160}$/i;
const SAFE_CLAIM_ID_RE = /^sc-\d{3,}$/;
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

export type SweepRequestInput = {
  candidateId: string;
  claimId?: string;
  title: string;
  claim: string;
  detail?: string;
  notes?: string;
};

export type RequestedSweep = {
  candidateId: string;
  claimId?: string;
  title: string;
  issueUrl: string;
  issueNumber?: number;
  requestedAt: string;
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
  openBatchLaunchPr?: (plans: LaunchPlan[]) => Promise<{ prUrl: string; prNumber?: number }>;
  openSweepRequestIssue?: (req: SweepRequestInput) => Promise<{ issueUrl: string; issueNumber?: number; existing?: boolean }>;
  refreshOpsBrief?: () => Promise<unknown>;
  refreshCabralesBrief?: (windowDays?: number) => Promise<unknown>;
  refreshParmigianoAudit?: () => Promise<unknown>;
  refreshBrieAudit?: () => Promise<unknown>;
  triggerBurrataRun?: () => Promise<unknown>;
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
  latestOpsBrief: unknown | null;
  latestCabralesBrief: unknown | null;
  latestParmigianoAudit: unknown | null;
  latestBrieAudit: unknown | null;
  latestBurrataMatrix: unknown | null;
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
  const ops = newestJson("ops");
  const cabrales = newestJson("cabrales");
  const parmigiano = newestJson("parmigiano");
  const brie = newestJson("brie");
  const burrataMatrix = loadBurrataMatrix(observatoryDir);
  return {
    observatoryDir,
    latestMeta: meta ? { file: meta.file, ...(meta.data as Record<string, unknown>) } : null,
    latestDigest: digest ? { file: digest.file, ...(digest.data as Record<string, unknown>) } : null,
    latestComparison: cmp ? { file: cmp.file, ...(cmp.data as Record<string, unknown>) } : null,
    latestDrift: drift ? { file: drift.file, ...(drift.data as Record<string, unknown>) } : null,
    latestCounters: counters ? { file: counters.file, ...(counters.data as Record<string, unknown>) } : null,
    latestOpsBrief: ops ? { file: ops.file, ...(ops.data as Record<string, unknown>) } : null,
    latestCabralesBrief: cabrales ? { file: cabrales.file, ...(cabrales.data as Record<string, unknown>) } : null,
    latestParmigianoAudit: parmigiano ? { file: parmigiano.file, ...(parmigiano.data as Record<string, unknown>) } : null,
    latestBrieAudit: brie ? { file: brie.file, ...(brie.data as Record<string, unknown>) } : null,
    latestBurrataMatrix: burrataMatrix,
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
  const dir = jobOutputDirFromPath(st.path);
  if (!dir) return null;
  const candidates = [
    `${dir}/${st.job}.md`,
    ...(st.job !== st.queue_id ? [`${dir}/${st.queue_id}.md`] : []),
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
  :root { color-scheme: dark; --bg: #0c0e14; --card: #151924; --surface: #10131c; --border: #252b3b; --text: #e8ebf5; --muted: #8b94aa; --ok: #34d399; --warn: #fbbf24; --bad: #f87171; --accent: #60a5fa; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
  .topbar { position: sticky; top: 0; z-index: 20; background: rgba(21,25,36,0.96); backdrop-filter: blur(8px); border-bottom: 1px solid var(--border); }
  header { max-width: 1040px; margin: 0 auto; display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; padding: 12px 16px 8px; }
  header h1 { margin: 0; font-size: 1.05rem; letter-spacing: -0.01em; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .header-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .pill { display: inline-flex; align-items: center; gap: 5px; font-size: 0.76rem; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border); background: var(--surface); color: var(--muted); white-space: nowrap; }
  .pill.ok { border-color: rgba(52,211,153,0.4); color: var(--ok); }
  .pill.warn { border-color: rgba(251,191,36,0.45); color: var(--warn); }
  .pill.bad { border-color: rgba(248,113,113,0.45); color: var(--bad); }
  .tabs { max-width: 1040px; margin: 0 auto; display: flex; gap: 4px; padding: 0 12px; overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: none; }
  .tabs::-webkit-scrollbar { display: none; }
  .tab-btn { background: transparent; border: none; border-bottom: 2px solid transparent; border-radius: 0; color: var(--muted); padding: 10px 14px; font-size: 0.88rem; font-weight: 500; white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; min-height: 40px; }
  .tab-btn:hover { color: var(--text); }
  .tab-btn.active { color: var(--text); border-bottom-color: var(--accent); }
  .badge { font-size: 0.72rem; padding: 1px 6px; border-radius: 999px; background: #22283a; color: var(--muted); }
  .tab-btn.active .badge { background: rgba(96,165,250,0.2); color: var(--accent); }
  main { max-width: 1040px; margin: 16px auto; padding: 0 16px 48px; }
  .tab-panel { display: none; gap: 16px; }
  .tab-panel.active { display: grid; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
  .card h2 { margin: 0 0 12px; font-size: 0.88rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 10px; }
  .kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; }
  .kpi-label { font-size: 0.74rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi-val { font-size: 1.05rem; font-weight: 600; margin-top: 2px; }
  label { display: block; font-size: 0.84rem; color: var(--muted); margin: 10px 0 4px; }
  input, select, textarea { width: 100%; background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; font-size: 0.9rem; min-height: 38px; }
  .row { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
  .checks { display: flex; flex-wrap: wrap; gap: 8px 14px; margin-top: 6px; }
  .checks label { display: inline-flex; align-items: center; gap: 6px; margin: 0; color: var(--text); }
  .checks input { width: auto; min-height: auto; }
  button { background: #232838; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 7px 13px; cursor: pointer; font-size: 0.86rem; min-height: 36px; }
  button.primary { background: #1d4ed8; border-color: #2563eb; }
  button.danger { border-color: var(--bad); color: var(--bad); }
  button.sm { padding: 4px 10px; font-size: 0.8rem; min-height: 30px; }
  details.card > summary { list-style: none; cursor: pointer; display: flex; justify-content: space-between; align-items: center; font-size: 0.88rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 600; }
  details.card > summary::-webkit-details-marker { display: none; }
  details.card[open] > summary { margin-bottom: 12px; }
  .table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
  table { width: 100%; border-collapse: collapse; font-size: 0.85rem; min-width: 480px; }
  th, td { text-align: left; padding: 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 500; font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; }
  pre { background: var(--surface); padding: 12px; border-radius: 8px; overflow: auto; font-size: 0.8rem; border: 1px solid var(--border); }
  code { font-size: 0.84em; }
  .brief-md { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px 16px; margin: 10px 0 12px; font-size: 0.88rem; line-height: 1.55; }
  .brief-md ul { margin: 0; padding-left: 18px; }
  .brief-md li { margin-bottom: 6px; }
  .brief-md li:last-child { margin-bottom: 0; }
  .brief-md code { background: rgba(148,163,184,0.14); padding: 1px 5px; border-radius: 4px; color: #93c5fd; }
  .seg-group { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; background: var(--surface); }
  .seg-btn { border: none; border-radius: 0; background: transparent; color: var(--muted); padding: 4px 9px; font-size: 0.78rem; min-height: 28px; cursor: pointer; }
  .seg-btn:hover { color: var(--text); }
  .seg-btn.active { background: rgba(96,165,250,0.2); color: var(--accent); font-weight: 600; }
  .eyes-list { display: grid; gap: 6px; margin: 10px 0 12px; }
  .eyes-row { display: flex; align-items: flex-start; gap: 10px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 8px 11px; font-size: 0.84rem; }
  .eyes-row.reviewed { opacity: 0.52; text-decoration: line-through; }
  .eyes-row input[type="checkbox"] { width: auto; min-height: auto; margin-top: 3px; cursor: pointer; }
  .eyes-links { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 4px; }
  .eyes-links a, .eyes-links button { font-size: 0.75rem; padding: 2px 7px; min-height: 22px; border-radius: 4px; border: 1px solid var(--border); background: #1e2330; color: var(--accent); text-decoration: none; }
  .eyes-links a:hover, .eyes-links button:hover { border-color: var(--accent); }
  @media (max-width: 640px) {
    header { padding: 10px 12px 6px; }
    main { padding: 0 10px 40px; }
    .card { padding: 13px; }
    .tab-btn { padding: 9px 10px; font-size: 0.84rem; }
  }
</style>
</head>
<body>
<div class="topbar">
  <header>
    <h1>Harness Lab · Tasting Room <span class="pill warn">private</span></h1>
    <div class="header-right">
      <span id="lock-pill" class="pill">lock: …</span>
      <button type="button" class="sm" onclick="refreshAll()">Refresh</button>
    </div>
  </header>
  <nav class="tabs" role="tablist">
    <button type="button" class="tab-btn active" data-tab="launch" onclick="switchTab('launch')">Launch <span class="badge" id="badge-launch">0</span></button>
    <button type="button" class="tab-btn" data-tab="jobs" onclick="switchTab('jobs')">Jobs &amp; Logs <span class="badge" id="badge-jobs">0</span></button>
    <button type="button" class="tab-btn" data-tab="observatory" onclick="switchTab('observatory')">Observatory <span class="badge" id="badge-observatory">0</span></button>
    <button type="button" class="tab-btn" data-tab="health" onclick="switchTab('health')">Health &amp; Telemetry <span class="badge" id="badge-health">0</span></button>
    <button type="button" class="tab-btn" data-tab="studio" onclick="switchTab('studio')">Harness Studio <span class="badge" id="badge-studio">0</span></button>
  </nav>
</div>
<main>
  <!-- TAB 1: LAUNCH -->
  <div class="tab-panel active" id="panel-launch">
    <section class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">
        <h2 style="margin:0">Potential q-NNN Candidates</h2>
        <button type="button" id="batch-launch-btn" class="primary sm" style="display:none" onclick="batchLaunchSelected()">Batch Launch Selected (0)</button>
      </div>
      <div id="pending-launches" style="display:none;margin-bottom:10px"></div>
      <pre id="batch-out" style="display:none;margin-bottom:10px"></pre>
      <div id="candidates-controls" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
        <input id="cand-search" type="search" placeholder="Search id, claim, source, lesson…" oninput="onCandFilterChange()" style="flex:1 1 220px;min-width:160px;padding:6px 10px;min-height:34px" />
        <select id="cand-origin" onchange="onCandFilterChange()" style="width:auto;padding:6px 8px;min-height:34px;font-size:0.84rem"><option value="">All origins</option></select>
        <select id="cand-status" onchange="onCandFilterChange()" style="width:auto;padding:6px 8px;min-height:34px;font-size:0.84rem">
          <option value="">All statuses</option>
          <option value="ready">Ready</option>
          <option value="needs-script">Needs script</option>
          <option value="requested">Requested</option>
        </select>
        <select id="cand-sort" onchange="onCandFilterChange()" style="width:auto;padding:6px 8px;min-height:34px;font-size:0.84rem">
          <option value="default">Default (ready first, newest)</option>
          <option value="claim-desc">Claim ID ↓ (newest)</option>
          <option value="claim-asc">Claim ID ↑ (oldest)</option>
        </select>
        <select id="cand-page-size" onchange="onCandFilterChange()" style="width:auto;padding:6px 8px;min-height:34px;font-size:0.84rem">
          <option value="15" selected>15 / page</option>
          <option value="25">25 / page</option>
          <option value="50">50 / page</option>
          <option value="0">All</option>
        </select>
      </div>
      <div class="table-wrap" id="candidates">loading…</div>
      <div id="candidates-pager" style="display:none;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px;font-size:0.84rem;color:var(--muted)"></div>
    </section>
    <details class="card" id="custom-launch-details">
      <summary>Custom Parameterized Sweep (Opens Combined Launch PR) <span style="font-size:0.78rem;text-transform:none;letter-spacing:0">click to expand</span></summary>
      <form id="launch-form">
        <div id="unscripted-warn" style="display:none;margin-bottom:12px;padding:10px 12px;border:1px solid var(--warn);border-radius:8px;background:rgba(245,158,11,0.08);font-size:0.84rem;color:var(--warn)"></div>
        <div class="row">
          <div><label>Template</label><select id="template" onchange="toggleTemplateFields()"><option value="mixed-model-sweep">mixed-model-sweep (GPU workers)</option><option value="cloud-sweep">cloud-sweep (Anthropic/OpenAI on spain)</option><option value="canary-sweep">canary-sweep (model-drift canaries on spain)</option></select></div>
          <div class="gpu-only"><label>Ollama Model</label><select id="ollama_model"></select></div>
          <div class="cloud-only" style="display:none"><label>Cloud Script</label><select id="cloud_script" onchange="applyCloudScriptDefaults(true)"></select></div>
          <div class="cloud-only" style="display:none"><label>Cloud Workers</label><div class="checks" id="cloud_workers"><label><input type="checkbox" name="cloud_worker" value="spain" checked /> spain</label><label><input type="checkbox" name="cloud_worker" value="france" /> france</label><label><input type="checkbox" name="cloud_worker" value="italy" /> italy</label></div></div>
          <div class="canary-only" style="display:none"><label>Candidate Model</label><select id="candidate_model"></select></div>
          <div class="canary-only" style="display:none"><label>Control Model</label><select id="control_model"></select></div>
          <div><label>Runs / Worker</label><select id="runs"><option value="5">5 (screen)</option><option value="10">10 (guide-change)</option></select></div>
          <div><label>Max USD</label><input id="max_usd" type="number" step="0.1" min="0.5" max="${MAX_TEMPLATE_USD}" value="2" /></div>
          <div><label>Timeout (min)</label><input id="timeout_min" type="number" min="15" max="180" value="90" /></div>
          <div><label>Slug (optional)</label><input id="slug" placeholder="e.g. r2" /></div>
        </div>
        <div class="gpu-only">
          <div class="checks" style="margin-top:10px">
            <label><input type="checkbox" id="thinking" /> Enable local model thinking (<code>--thinking</code>)</label>
          </div>
          <label>Workers</label>
          <div class="checks" id="workers"></div>
          <label>Arms (pick at least 2: treatment + in-sweep control)</label>
          <div class="checks" id="arms"></div>
        </div>
        <div class="canary-only" style="display:none">
          <label>Canaries (leave all checked for full 4-canary suite)</label>
          <div class="checks" id="canaries"></div>
        </div>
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
        <div style="margin-top:14px;display:flex;gap:10px;flex-wrap:wrap;align-items:center">
          <button class="primary" type="submit">Validate &amp; Open Launch PR</button>
          <button type="button" class="sm" id="stage-batch-btn" onclick="addFormToBatch()">+ Add to Batch (0/3)</button>
        </div>
      </form>
      <div id="staged-batch-box" style="display:none;margin-top:14px;padding:12px;border:1px solid var(--border);border-radius:8px;background:var(--bg)">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          <strong id="staged-batch-title">Staged Batch (0/3)</strong>
          <div style="display:flex;gap:8px">
            <button type="button" class="primary sm" id="launch-staged-btn" onclick="launchStagedBatch()">Open Batch Launch PR</button>
            <button type="button" class="sm" onclick="clearStagedBatch()">Clear</button>
          </div>
        </div>
        <div id="staged-batch-list" style="display:flex;flex-direction:column;gap:6px;font-size:0.84rem"></div>
      </div>
      <pre id="launch-out" style="display:none;margin-top:12px"></pre>
    </details>
  </div>

  <!-- TAB 2: JOBS & LOGS -->
  <div class="tab-panel" id="panel-jobs">
    <section class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">
        <h2 style="margin:0">Active &amp; Recent rioja Jobs</h2>
        <div style="display:flex;gap:8px;align-items:center">
          <label for="jobs-sort" style="margin:0;font-size:0.78rem;color:var(--muted)">Sort</label>
          <select id="jobs-sort" onchange="renderJobs()" style="width:auto;padding:4px 8px;font-size:0.82rem;min-height:30px">
            <option value="qnnn" selected>q-NNN (newest)</option>
            <option value="recent">Recent activity (timestamp)</option>
          </select>
        </div>
      </div>
      <div class="table-wrap" id="jobs">loading…</div>
    </section>
    <section class="card" id="log-card" style="display:none">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">
        <h2 style="margin:0" id="log-title">Live Log Tail</h2>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span id="log-meta" style="font-size:0.8rem;color:var(--muted)"></span>
          <select id="log-phase" style="width:auto;padding:4px 8px;font-size:0.82rem;min-height:30px"><option value="main">main</option><option value="preflight">preflight</option></select>
          <button type="button" class="sm" onclick="refreshTail()">Refresh</button>
          <button type="button" class="sm" onclick="closeTail()">Close</button>
        </div>
      </div>
      <div id="log-workers" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px"></div>
      <pre id="log-body" style="max-height:420px;white-space:pre-wrap">loading…</pre>
    </section>
  </div>

  <!-- TAB 3: OBSERVATORY -->
  <div class="tab-panel" id="panel-observatory">
    <section class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">
        <h2 style="margin:0">Cabrales · Weekly Lab Catch-Up</h2>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <div class="seg-group" id="cabrales-days-group" role="group" aria-label="Catch-up window">
            <button type="button" class="seg-btn active" data-days="7" onclick="setCabralesDays(7)">7d</button>
            <button type="button" class="seg-btn" data-days="14" onclick="setCabralesDays(14)">14d</button>
            <button type="button" class="seg-btn" data-days="30" onclick="setCabralesDays(30)">30d</button>
          </div>
          <button type="button" class="primary sm" id="cabrales-refresh-btn" onclick="refreshCabralesBrief()">Refresh Catch-Up</button>
        </div>
      </div>
      <div id="obs-cabrales">loading…</div>
    </section>
    <section class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">
        <h2 style="margin:0">Brie · Skeptical Receipt Audit (france GPU)</h2>
        <button type="button" class="primary sm" id="brie-refresh-btn" onclick="refreshBrieAudit()">Refresh Audit</button>
      </div>
      <div id="obs-brie">loading…</div>
    </section>
    <section class="card">
      <h2>Meta Brief · Track B Picks</h2>
      <div id="obs-meta">loading…</div>
    </section>
    <section class="card">
      <h2>Watch Digest · Active Repos</h2>
      <div id="obs-digest">loading…</div>
    </section>
    <section class="card">
      <h2>Haiku vs. Local Ollama Shadow Triage</h2>
      <div id="obs-shadow">loading…</div>
    </section>
  </div>

  <!-- TAB 4: HEALTH & TELEMETRY -->
  <div class="tab-panel" id="panel-health">
    <div class="kpis" id="health-kpis"></div>
    <section class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">
        <h2 style="margin:0">Manchego · Cluster Ops Brief</h2>
        <button type="button" class="primary sm" id="ops-refresh-btn" onclick="refreshOpsBrief()">Refresh Brief</button>
      </div>
      <div id="health-ops">loading…</div>
    </section>
    <section class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">
        <h2 style="margin:0">Parmigiano · Failed-Trace Audit (italy GPU)</h2>
        <button type="button" class="primary sm" id="parmigiano-refresh-btn" onclick="refreshParmigianoAudit()">Refresh Audit</button>
      </div>
      <div id="health-parmigiano">loading…</div>
    </section>
    <section class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">
        <h2 style="margin:0">Burrata · Local-Model Portability Matrix (italy + france)</h2>
        <button type="button" class="primary sm" id="burrata-run-btn" onclick="triggerBurrataRun()">Run Next Sweep</button>
      </div>
      <div id="health-burrata">loading…</div>
    </section>
    <section class="card">
      <h2>Drift &amp; Revisit Checks</h2>
      <div id="health-drift">loading…</div>
    </section>
    <section class="card">
      <h2>Field Trace Counters (Privacy-Safe Summary)</h2>
      <div id="health-counters">loading…</div>
    </section>
  </div>

  <!-- TAB 5: HARNESS STUDIO -->
  <div class="tab-panel" id="panel-studio">
    <section class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">
        <h2 style="margin:0">Field Harness Fleet · Lockfile Drift, Dead Rules &amp; Versions</h2>
        <button type="button" class="ghost sm" onclick="refreshStudio()">Refresh Fleet</button>
      </div>
      <div id="studio-fleet">loading…</div>
    </section>
    <section class="card">
      <h2>Builder Situation Evaluator &amp; Gap → Launch</h2>
      <div class="sub" style="margin-bottom:10px">Runs deterministic <code>builder.ts</code> evaluation across all Decision Cards and turns any <code>outside</code>/<code>partial</code> gap directly into a Launch form draft.</div>
      <div class="row" style="margin-bottom:10px">
        <label>Primary Model<select id="st-model">
          <option value="claude-haiku-5-5">claude-haiku-5-5</option>
          <option value="claude-sonnet-5-5">claude-sonnet-5-5</option>
          <option value="claude-opus-5-5">claude-opus-5-5</option>
          <option value="claude-sonnet-5-6">claude-sonnet-5-6</option>
          <option value="claude-opus-5-6">claude-opus-5-6</option>
          <option value="gpt-5.4-mini">gpt-5.4-mini</option>
          <option value="gpt-5.4-nano">gpt-5.4-nano</option>
        </select></label>
        <label>Local Worker<select id="st-worker">
          <option value="">None (cloud-only)</option>
          <option value="gemma4:e2b-lab16k">gemma4:e2b-lab16k</option>
          <option value="gemma4:e4b-lab16k">gemma4:e4b-lab16k</option>
          <option value="qwen3:8b-lab16k">qwen3:8b-lab16k</option>
          <option value="qwen3:14b-lab16k">qwen3:14b-lab16k</option>
        </select></label>
        <label>Modality<select id="st-modality"><option value="text">text</option><option value="vision">vision</option></select></label>
        <label>Tool Count<input id="st-tools" type="number" min="1" max="200" value="12" /></label>
        <label>Max Turns<input id="st-turns" type="number" min="1" max="100" value="12" /></label>
        <label>Glossary Terms<input id="st-terms" type="number" min="0" max="500" value="30" /></label>
        <label>Trust<select id="st-trust"><option value="untrusted">untrusted</option><option value="trusted">trusted</option></select></label>
        <label>World<select id="st-world"><option value="in-memory">in-memory</option><option value="external-process">external-process</option></select></label>
        <label>Side Effects<select id="st-effects"><option value="true">yes</option><option value="false">no</option></select></label>
      </div>
      <button type="button" class="primary sm" onclick="evaluateStudioSituation()">Evaluate Situation</button>
      <div id="studio-eval" style="margin-top:12px"></div>
    </section>
  </div>
</main>
<script>
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const VALID_TABS = ["launch", "jobs", "observatory", "health", "studio"];
let loadedCandidates = [];
let candPage = 1;
const selectedCandidateIds = new Set();
let pendingLaunches = [];
let requestedSweeps = {};
let stagedBatch = [];
let loadedCloudScripts = {};
let selectedSource = { kind: "field", ref: "customer-ops" };
let selectedData = "field/customer-ops/compare-mixed-models.ts";
let activeTail = null;
let tailTimer = null;

window.switchTab = (name) => {
  if (!VALID_TABS.includes(name)) name = "launch";
  for (const t of VALID_TABS) {
    document.getElementById("panel-" + t).classList.toggle("active", t === name);
    const btn = document.querySelector('.tab-btn[data-tab="' + t + '"]');
    if (btn) btn.classList.toggle("active", t === name);
  }
  if (location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
};

window.refreshAll = async () => {
  await Promise.all([refreshTemplates(), refreshCandidates(), refreshObservatory(), refreshJobs(), refreshStudio()]);
};

let lastStudioDrafts = {};
window.refreshStudio = async () => {
  const el = document.getElementById("studio-fleet");
  try {
    const data = await (await fetch("/api/studio")).json();
    const list = data.harnesses || [];
    const drifted = list.filter((h) => h.upgrade && h.upgrade.status !== "up-to-date").length;
    const badge = document.getElementById("badge-studio");
    if (badge) badge.textContent = String(drifted || list.length);
    if (list.length === 0) {
      el.innerHTML = '<div class="muted">No field harnesses found under <code>field/</code>.</div>';
      return;
    }
    el.innerHTML = list.map((h) => {
      const up = h.upgrade;
      const st = up ? up.status : "no-lockfile";
      const cls = st === "up-to-date" ? "ok" : st === "no-lockfile" ? "warn" : "warn";
      const kitD = up ? up.kit_drift.length : 0;
      const decD = up ? up.decision_drift.length : 0;
      const deadR = up ? up.ablation.dead_rules.length : 0;
      const eps = up ? up.ablation.total_episodes : 0;
      const vers = (h.recent_versions || []).map((v) =>
        '<li><code>' + esc(v.id) + '</code> (' + esc(v.origin) + ', ' + esc(v.ts) + '): ' + esc(v.summary) + '</li>'
      ).join("");
      return '<div class="cand-card" style="margin-bottom:10px">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
        '<strong>field/' + esc(h.name) + '</strong>' +
        '<span class="pill ' + cls + '">' + esc(st) + '</span></div>' +
        '<div class="muted" style="margin-top:4px">' +
        (up ? 'template: <code>' + esc(up.template) + '</code> @ <code>' + esc(up.locked_commit) + '</code> · kit drift: <strong>' + kitD + '</strong> · card drift: <strong>' + decD + '</strong> · episodes: <strong>' + eps + '</strong> · dead rules: <strong>' + deadR + '</strong>' : 'Missing harness.lock.json') +
        '</div>' +
        (vers ? '<ul style="margin:6px 0 0 18px;font-size:0.82rem">' + vers + '</ul>' : '') +
        '</div>';
    }).join("");
  } catch (err) {
    el.innerHTML = '<div class="muted">Failed to load studio fleet: ' + esc(err.message || err) + '</div>';
  }
};

window.evaluateStudioSituation = async () => {
  const out = document.getElementById("studio-eval");
  out.innerHTML = '<div class="muted">Evaluating…</div>';
  const payload = {
    model: document.getElementById("st-model").value,
    worker_model: document.getElementById("st-worker").value || undefined,
    modality: document.getElementById("st-modality").value,
    tool_count: Math.max(1, Number(document.getElementById("st-tools").value) || 1),
    max_turns: Math.max(1, Number(document.getElementById("st-turns").value) || 1),
    glossary_terms: Math.max(0, Number(document.getElementById("st-terms").value) || 0),
    trust_scope: document.getElementById("st-trust").value,
    world_lifetime: document.getElementById("st-world").value,
    has_side_effects: document.getElementById("st-effects").value === "true",
  };
  const res = await fetch("/api/studio/evaluate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    out.innerHTML = '<div class="muted">Error: ' + esc(data.error || res.status) + '</div>';
    return;
  }
  const rep = data.report;
  lastStudioDrafts = data.queue_drafts || {};
  const gapsHtml = (rep.gaps || []).length === 0
    ? '<div class="pill ok">0 gaps — all ' + rep.picks.length + ' cards inside tested envelope</div>'
    : rep.gaps.map((g) =>
        '<div class="cand-card" style="margin-top:8px">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
        '<span><code>' + esc(g.card_id) + '</code> · <strong>' + esc(g.category) + '</strong> (' + esc(g.fit) + ' / ' + esc(g.kind) + ')</span>' +
        '<button type="button" class="primary sm" data-card="' + esc(g.card_id) + '" onclick="loadStudioGapIntoForm(this.dataset.card)">Load Gap into Launch Form</button>' +
        '</div>' +
        '<div class="muted" style="margin-top:4px">' + esc(g.summary) + '</div>' +
        '</div>'
      ).join("");
  out.innerHTML = '<div><strong>Recommended template:</strong> <code>' + esc(rep.template) + '</code> · <strong>Picks:</strong> ' + rep.picks.length + ' · <strong>Gaps:</strong> ' + rep.gaps.length + '</div>' + gapsHtml;
};

window.loadStudioGapIntoForm = (cardId) => {
  const draft = lastStudioDrafts[cardId];
  if (!draft) return;
  const setVal = (id, v) => { const n = document.getElementById(id); if (n) n.value = v; };
  setVal("claim", draft.claim || "");
  setVal("expect", draft.expect || "");
  setVal("falsified_if", draft.falsified_if || "");
  setVal("control", draft.control || "");
  setVal("lands_in", Array.isArray(draft.lands_in) ? draft.lands_in.join(", ") : "");
  setVal("detail", draft.detail || "");
  if (draft.source) selectedSource = draft.source;
  switchTab("launch");
};

window.refreshOpsBrief = async () => {
  const btn = document.getElementById("ops-refresh-btn");
  btn.disabled = true;
  btn.textContent = "Collecting…";
  try {
    const res = await fetch("/api/ops-brief/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
    const data = await res.json();
    if (!res.ok) alert("Ops brief refresh failed: " + (data.error || res.status));
    await refreshObservatory();
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh Brief";
  }
};

let selectedCabralesDays = 7;
let cabralesFilter = "all";
let lastCabralesData = null;
let lastObsGhRepo = null;
let parmigianoFilter = "all";
let lastParmigianoData = null;
let brieFilter = "all";
let lastBrieData = null;

function renderBriefMd(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  const fmtInline = (line) =>
    esc(line)
      .replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>")
      .replace(/\\x60([^\\x60]+)\\x60/g, "<code>$1</code>");
  const lines = text.split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean);
  const items = lines.map((l) => "<li>" + fmtInline(l.replace(/^[-*•]\\s+/, "")) + "</li>").join("");
  return '<div class="brief-md"><ul>' + items + "</ul></div>";
}

function getCabralesReviewed() {
  try {
    return JSON.parse(localStorage.getItem("cabrales_reviewed_v1") || "{}") || {};
  } catch {
    return {};
  }
}

window.toggleCabralesReviewed = (key) => {
  const map = getCabralesReviewed();
  if (map[key]) delete map[key];
  else map[key] = true;
  try { localStorage.setItem("cabrales_reviewed_v1", JSON.stringify(map)); } catch {}
  renderCabralesCard(lastCabralesData, lastObsGhRepo);
};

window.setCabralesFilter = (f) => {
  cabralesFilter = f;
  renderCabralesCard(lastCabralesData, lastObsGhRepo);
};

window.setCabralesDays = (days) => {
  selectedCabralesDays = days;
  for (const b of document.querySelectorAll("#cabrales-days-group .seg-btn")) {
    b.classList.toggle("active", Number(b.dataset.days) === days);
  }
  refreshCabralesBrief();
};

window.jumpToJobsFor = (qid) => {
  switchTab("jobs");
  const rows = document.querySelectorAll("#jobs-tbody tr");
  for (const r of rows) {
    if (r.textContent && r.textContent.includes(qid)) {
      r.scrollIntoView({ behavior: "smooth", block: "center" });
      r.style.outline = "2px solid var(--accent)";
      setTimeout(() => { r.style.outline = ""; }, 2200);
      break;
    }
  }
};

window.refreshCabralesBrief = async () => {
  const btn = document.getElementById("cabrales-refresh-btn");
  btn.disabled = true;
  btn.textContent = "Collecting…";
  try {
    const res = await fetch("/api/cabrales/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ days: selectedCabralesDays }) });
    const data = await res.json();
    if (!res.ok) alert("Cabrales brief refresh failed: " + (data.error || res.status));
    await refreshObservatory();
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh Catch-Up";
  }
};

window.setParmigianoFilter = (cat) => {
  parmigianoFilter = cat;
  renderParmigianoCard(lastParmigianoData);
};

window.refreshParmigianoAudit = async () => {
  const btn = document.getElementById("parmigiano-refresh-btn");
  btn.disabled = true;
  btn.textContent = "Scanning…";
  try {
    const res = await fetch("/api/parmigiano/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
    const data = await res.json();
    if (!res.ok) alert("Parmigiano audit failed: " + (data.error || res.status));
    await refreshObservatory();
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh Audit";
  }
};

window.setBrieFilter = (v) => {
  brieFilter = v;
  renderBrieCard(lastBrieData);
};

window.refreshBrieAudit = async () => {
  const btn = document.getElementById("brie-refresh-btn");
  btn.disabled = true;
  btn.textContent = "Auditing…";
  try {
    const res = await fetch("/api/brie/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
    const data = await res.json();
    if (!res.ok) alert("Brie audit failed: " + (data.error || res.status));
    await refreshObservatory();
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh Audit";
  }
};

window.triggerBurrataRun = async () => {
  const btn = document.getElementById("burrata-run-btn");
  btn.disabled = true;
  btn.textContent = "Starting…";
  try {
    const res = await fetch("/api/burrata/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
    const data = await res.json();
    if (!res.ok) {
      alert("Burrata run failed: " + (data.error || res.status));
    } else {
      btn.textContent = data.alreadyRunning ? "Already Running…" : "Running in bg…";
      setTimeout(() => { btn.disabled = false; btn.textContent = "Run Next Sweep"; refreshObservatory(); }, 4000);
      return;
    }
  } finally {
    if (btn.textContent === "Starting…") {
      btn.disabled = false;
      btn.textContent = "Run Next Sweep";
    }
  }
};

window.applyCloudScriptDefaults = (force) => {
  if (document.getElementById("template").value !== "cloud-sweep") return;
  const script = document.getElementById("cloud_script").value;
  const meta = loadedCloudScripts[script];
  if (!meta) return;
  const warnEl = document.getElementById("unscripted-warn");
  if (warnEl) warnEl.style.display = "none";
  const runs = Number(document.getElementById("runs").value) || 5;
  const baseName = script.split("/").pop() || script;
  const slugBase = baseName.replace(/^compare-/, "").replace(/\.ts$/, "");
  const setIf = (id, val) => {
    const el = document.getElementById(id);
    if (el && (force || !el.value.trim())) el.value = val;
  };
  setIf("slug", slugBase + (runs >= 10 ? "-confirm" : ""));
  setIf("claim", meta.description);
  setIf("control", "In-sweep baseline control arm interleaved batch-by-batch in " + baseName);
  setIf("expect", "At n=" + runs + ": treatment arm(s) hold or confirm the expected accuracy/cost/latency tradeoff in " + baseName + ".");
  setIf("falsified_if", "Treatment arm trails the in-sweep control on pass rate (07e permutation p < 0.05) or fails to deliver its expected cost/latency tradeoff.");
  setIf("detail", "Parameterized cloud-sweep (" + baseName + ", n=" + runs + ") launched from Private Tasting Room.");
  setIf("lands_in", "docs/sources.jsonl, docs/lab.md");
  if (force && meta.estimatePerBatchUsd) {
    const suggestedCap = Math.min(${MAX_TEMPLATE_USD}, Math.max(1, Math.ceil(meta.estimatePerBatchUsd * runs * 3 * 2) / 2));
    document.getElementById("max_usd").value = String(suggestedCap);
  }
  if (force) {
    selectedSource = { kind: "lab", ref: script + " (Tasting Room cloud-sweep)" };
  }
};

window.toggleTemplateFields = () => {
  const tpl = document.getElementById("template").value;
  const isCloud = tpl === "cloud-sweep";
  const isCanary = tpl === "canary-sweep";
  for (const el of document.querySelectorAll(".gpu-only")) el.style.display = !isCloud && !isCanary ? "" : "none";
  for (const el of document.querySelectorAll(".cloud-only")) el.style.display = isCloud ? "" : "none";
  for (const el of document.querySelectorAll(".canary-only")) el.style.display = isCanary ? "" : "none";
  document.getElementById("cloud_script").required = isCloud;
  if (!isCloud) {
    const warnEl = document.getElementById("unscripted-warn");
    if (warnEl) warnEl.style.display = "none";
  }
  if (isCloud) applyCloudScriptDefaults(false);
};

async function refreshTemplates() {
  const tpl = await fetch("/api/templates").then((r) => r.json());
  loadedCloudScripts = tpl.cloud_scripts || {};
  const cloudSel = document.getElementById("cloud_script");
  const prevVal = cloudSel.value;
  cloudSel.innerHTML = '<option value="">— select a sweep script —</option>' + Object.entries(loadedCloudScripts).map(([k, v]) => '<option value="' + esc(k) + '">' + esc(k.split("/").pop()) + ' — ' + esc(v.description) + '</option>').join("");
  if (prevVal && prevVal in loadedCloudScripts) cloudSel.value = prevVal;
  return tpl;
}

async function init() {
  const initialTab = location.hash.replace(/^#/, "");
  if (VALID_TABS.includes(initialTab)) switchTab(initialTab);
  const tpl = await refreshTemplates();
  document.getElementById("ollama_model").innerHTML = tpl.models.map((m) => '<option value="' + esc(m) + '">' + esc(m) + '</option>').join("");
  const cloudModels = tpl.cloud_models || [];
  document.getElementById("candidate_model").innerHTML = cloudModels.map((m) => '<option value="' + esc(m) + '"' + (m === "claude-sonnet-5-5" ? " selected" : "") + '>' + esc(m) + '</option>').join("");
  document.getElementById("control_model").innerHTML = cloudModels.map((m) => '<option value="' + esc(m) + '"' + (m === "claude-haiku-5-5" ? " selected" : "") + '>' + esc(m) + '</option>').join("");
  document.getElementById("canaries").innerHTML = (tpl.canaries || []).map((c) => '<label><input type="checkbox" name="canary" value="' + esc(c.id) + '" checked /> ' + esc(c.id) + '</label>').join("");
  document.getElementById("workers").innerHTML = tpl.workers.map((w) => '<label><input type="checkbox" name="worker" value="' + esc(w) + '" checked /> ' + esc(w) + '</label>').join("");
  document.getElementById("arms").innerHTML = tpl.arms.map((a) => '<label><input type="checkbox" name="arm" value="' + esc(a) + '" /> ' + esc(a) + '</label>').join("");
  toggleTemplateFields();
  await Promise.all([refreshCandidates(), refreshObservatory(), refreshJobs()]);
}

function renderCabralesCard(cb, ghRepo) {
  const cabEl = document.getElementById("obs-cabrales");
  if (!cb) {
    cabEl.innerHTML = '<p style="color:var(--muted);margin:0">No Cabrales weekly brief yet. Click <strong>Refresh Catch-Up</strong> or enable <code>cabrales-digest.timer</code> on <code>spain</code> (see <code>docs/cabrales.md</code>).</p>';
    return;
  }
  const snap = cb.snapshot || {};
  const q = snap.queue || {};
  const winDays = snap.window_days || 7;
  for (const b of document.querySelectorAll("#cabrales-days-group .seg-btn")) {
    b.classList.toggle("active", Number(b.dataset.days) === winDays);
  }
  const closed = Array.isArray(q.closed_in_window) ? q.closed_in_window : [];
  const closedCount = q.closed_count !== undefined ? q.closed_count : closed.length;
  const gcCount = q.guide_changed_count !== undefined ? q.guide_changed_count : closed.filter((c) => c.outcome === "guide-changed").length;
  const incCount = q.inconclusive_count !== undefined ? q.inconclusive_count : closed.filter((c) => c.outcome === "inconclusive").length;
  const ncCount = q.no_change_count !== undefined ? q.no_change_count : closed.filter((c) => c.outcome === "no-change").length;
  const spent = Number(q.spent_usd_in_window || 0).toFixed(2);
  const driftWarns = (snap.observatory && snap.observatory.drift_warn_count) || 0;

  const reviewedMap = getCabralesReviewed();
  const needsEyes = Array.isArray(snap.needs_eyes) ? snap.needs_eyes : [];
  const remainingEyes = needsEyes.filter((item) => !reviewedMap[item]).length;
  const effAttention = remainingEyes === 0 && cb.attention === "action" ? "review" : (cb.attention || "quiet");
  const attCls = effAttention === "quiet" ? "ok" : effAttention === "review" ? "warn" : "bad";

  const kpiHtml = '<div class="kpis" style="margin-bottom:10px">' +
    '<div class="kpi"><div class="kpi-label">Closed (' + esc(winDays) + 'd)</div><div class="kpi-val">' + esc(closedCount) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Guide-Changed</div><div class="kpi-val" style="' + (gcCount > 0 ? 'color:var(--warn)' : '') + '">' + esc(gcCount) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Inconclusive</div><div class="kpi-val" style="' + (incCount > 0 ? 'color:var(--bad)' : '') + '">' + esc(incCount) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Open Queue</div><div class="kpi-val">' + esc(q.open_count ?? 0) + ' / ' + esc(q.max_open ?? 3) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">' + esc(winDays) + 'd Spend</div><div class="kpi-val">$' + esc(spent) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Drift Warns</div><div class="kpi-val" style="' + (driftWarns > 0 ? 'color:var(--warn)' : 'color:var(--ok)') + '">' + esc(driftWarns) + '</div></div>' +
    '</div>';

  const closedById = {};
  for (const c of closed) closedById[c.id] = c;

  const eyesHtml = needsEyes.length > 0
    ? '<div style="display:flex;justify-content:space-between;align-items:center;margin:8px 0 4px"><span style="font-size:0.78rem;text-transform:uppercase;letter-spacing:0.05em;color:var(--muted);font-weight:600">Needs Your Eyes (' + remainingEyes + ' / ' + needsEyes.length + ' left)</span></div><div class="eyes-list">' +
      needsEyes.map((item) => {
        const isRev = Boolean(reviewedMap[item]);
        const qMatch = /\\b(q-\\d+)\\b/.exec(item);
        const qid = qMatch ? qMatch[1] : null;
        const ci = qid ? closedById[qid] : null;
        const pillCls = ci ? (ci.outcome === "guide-changed" ? "warn" : ci.outcome === "inconclusive" ? "bad" : "ok") : "warn";
        const pillTxt = ci ? ci.outcome : "attention";
        const links = [];
        if (qid) {
          links.push('<button type="button" onclick="jumpToJobsFor(\\'' + esc(qid) + '\\')">View ' + esc(qid) + ' in Jobs</button>');
        }
        if (ghRepo && ci && Array.isArray(ci.changed)) {
          for (const f of ci.changed.slice(0, 3)) {
            if (/^[A-Za-z0-9._\\/-]+$/.test(f)) {
              links.push('<a href="https://github.com/' + esc(ghRepo) + '/blob/master/' + esc(f) + '" target="_blank" rel="noopener">' + esc(f.split("/").pop()) + ' ↗</a>');
            }
          }
        }
        return '<div class="eyes-row' + (isRev ? ' reviewed' : '') + '">' +
          '<input type="checkbox" ' + (isRev ? 'checked' : '') + ' onchange="toggleCabralesReviewed(' + esc(JSON.stringify(item)) + ')" title="Mark reviewed" />' +
          '<div style="flex:1;min-width:0"><div><span class="pill ' + pillCls + '" style="margin-right:6px">' + esc(pillTxt) + '</span>' + esc(item) + '</div>' +
          (links.length > 0 ? '<div class="eyes-links">' + links.join("") + '</div>' : '') +
          '</div></div>';
      }).join("") + '</div>'
    : '';

  const filteredClosed = cabralesFilter === "all" ? closed : closed.filter((c) => c.outcome === cabralesFilter);
  const filterBar = '<div class="seg-group" style="margin-bottom:8px">' +
    '<button type="button" class="seg-btn' + (cabralesFilter === "all" ? " active" : "") + '" onclick="setCabralesFilter(\\'all\\')">All (' + closed.length + ')</button>' +
    '<button type="button" class="seg-btn' + (cabralesFilter === "guide-changed" ? " active" : "") + '" onclick="setCabralesFilter(\\'guide-changed\\')">Guide-Changed (' + gcCount + ')</button>' +
    '<button type="button" class="seg-btn' + (cabralesFilter === "inconclusive" ? " active" : "") + '" onclick="setCabralesFilter(\\'inconclusive\\')">Inconclusive (' + incCount + ')</button>' +
    '<button type="button" class="seg-btn' + (cabralesFilter === "no-change" ? " active" : "") + '" onclick="setCabralesFilter(\\'no-change\\')">No-Change (' + ncCount + ')</button>' +
    '</div>';

  const closedDrawer = closed.length > 0
    ? '<details style="margin-top:10px;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:10px 12px"><summary style="cursor:pointer;font-size:0.84rem;color:var(--muted);font-weight:500">All Closed Items (' + closed.length + ' in last ' + esc(winDays) + 'd)</summary><div style="margin-top:10px">' + filterBar +
      '<div class="table-wrap"><table><thead><tr><th>ID</th><th>Outcome</th><th>Claim</th><th>Spend</th><th>Changed</th></tr></thead><tbody>' +
      filteredClosed.map((c) => {
        const oCls = c.outcome === "guide-changed" ? "warn" : c.outcome === "inconclusive" ? "bad" : "ok";
        const ch = (c.changed || []).slice(0, 3).map((f) => ghRepo && /^[A-Za-z0-9._\\/-]+$/.test(f) ? '<a href="https://github.com/' + esc(ghRepo) + '/blob/master/' + esc(f) + '" target="_blank" rel="noopener" style="color:var(--accent)">' + esc(f.split("/").pop()) + '</a>' : '<code>' + esc(f) + '</code>').join(", ");
        return '<tr><td><code>' + esc(c.id) + '</code></td><td><span class="pill ' + oCls + '">' + esc(c.outcome) + '</span></td><td>' + esc(c.claim) + '</td><td>$' + esc(Number(c.spent_usd || 0).toFixed(2)) + '</td><td>' + (ch || '—') + '</td></tr>';
      }).join("") +
      '</tbody></table></div></div></details>'
    : '';

  cabEl.innerHTML = '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px"><span class="pill ' + attCls + '">' + esc(effAttention.toUpperCase()) + '</span><span style="color:var(--muted);font-size:0.82rem">' + esc(cb.generated_at || cb.file) + ' · model: <code>' + esc(cb.model || "deterministic") + '</code> (' + esc(cb.wall_s) + 's)</span></div>' +
    kpiHtml +
    renderBriefMd(cb.summary_markdown || "") +
    eyesHtml +
    closedDrawer;
}

function renderParmigianoCard(p) {
  const el = document.getElementById("health-parmigiano");
  if (!el) return;
  if (!p) {
    el.innerHTML = '<p style="color:var(--muted);margin:0">No Parmigiano trace audit yet. Click <strong>Refresh Audit</strong> or enable <code>parmigiano-traces.timer</code> on <code>spain</code> (see <code>docs/parmigiano.md</code>).</p>';
    return;
  }
  const items = Array.isArray(p.items) ? p.items : [];
  const byCat = p.by_category || {};
  const cats = Object.entries(byCat).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const kpis = '<div class="kpis" style="margin-bottom:10px">' +
    '<div class="kpi"><div class="kpi-label">Jobs Scanned</div><div class="kpi-val">' + esc((p.jobs_scanned || []).length) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Traces Scanned</div><div class="kpi-val">' + esc(p.traces_scanned ?? 0) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Anomalies</div><div class="kpi-val" style="' + ((p.anomalies_found || 0) > 0 ? 'color:var(--warn)' : 'color:var(--ok)') + '">' + esc(p.anomalies_found ?? 0) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Top Failure Mode</div><div class="kpi-val" style="font-size:0.88rem">' + esc(p.top_category || "none") + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Classified</div><div class="kpi-val">' + esc(p.classified_llm ?? 0) + ' LLM / ' + esc(p.classified_deterministic ?? 0) + ' det</div></div>' +
    '</div>';

  const filterBar = items.length > 0
    ? '<div class="seg-group" style="margin-bottom:8px;flex-wrap:wrap">' +
      '<button type="button" class="seg-btn' + (parmigianoFilter === "all" ? " active" : "") + '" onclick="setParmigianoFilter(\\'all\\')">All (' + items.length + ')</button>' +
      cats.map(([c, n]) => '<button type="button" class="seg-btn' + (parmigianoFilter === c ? " active" : "") + '" onclick="setParmigianoFilter(\\'' + esc(c) + '\\')">' + esc(c) + ' (' + esc(n) + ')</button>').join("") +
      '</div>'
    : '';

  const shown = parmigianoFilter === "all" ? items : items.filter((it) => it.category === parmigianoFilter);
  const tbl = shown.length > 0
    ? '<div class="table-wrap"><table><thead><tr><th>Job / Trace</th><th>Model</th><th>Category</th><th>Signals</th><th>Reason &amp; Fix Hint</th></tr></thead><tbody>' +
      shown.map((it) => {
        const cCls = it.category === "api_or_transport" || it.category === "loop_spin" ? "bad" : it.category === "other_or_benign" ? "ok" : "warn";
        return '<tr><td><button type="button" class="sm" style="padding:2px 6px;min-height:22px;font-size:0.76rem" onclick="jumpToJobsFor(\\'' + esc(it.job) + '\\')">' + esc(it.job) + '</button><div style="font-size:0.74rem;color:var(--muted);margin-top:2px"><code>' + esc((it.file || "").split("/").pop()) + '</code></div></td>' +
          '<td><code>' + esc(it.model) + '</code></td>' +
          '<td><span class="pill ' + cCls + '">' + esc(it.category) + '</span><div style="font-size:0.72rem;color:var(--muted);margin-top:2px">' + esc(it.classified_by) + '</div></td>' +
          '<td>' + (it.signals || []).map((s) => '<span class="pill" style="margin:1px 2px">' + esc(s) + '</span>').join("") + '</td>' +
          '<td>' + esc(it.reason) + (it.harness_fix_hint ? '<div style="font-size:0.78rem;color:var(--accent);margin-top:3px">Fix: ' + esc(it.harness_fix_hint) + '</div>' : '') + '</td></tr>';
      }).join("") + '</tbody></table></div>'
    : '<p style="color:var(--ok);margin:0">No anomalous traces in this view.</p>';

  const hdr = '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px"><span style="color:var(--muted);font-size:0.82rem">' + esc(p.generated_at || p.file) + ' · model: <code>' + esc(p.model || "deterministic") + '</code> (' + esc(p.wall_s) + 's)' + (p.yielded ? ' · <span class="pill warn">yielded</span>' : '') + '</span></div>';
  el.innerHTML = hdr + kpis + filterBar + tbl;
}

function renderBrieCard(b) {
  const el = document.getElementById("obs-brie");
  if (!el) return;
  if (!b) {
    el.innerHTML = '<p style="color:var(--muted);margin:0">No Brie receipt audit yet. Click <strong>Refresh Audit</strong> or enable <code>brie-audit.timer</code> on <code>spain</code> (see <code>docs/brie.md</code>).</p>';
    return;
  }
  const items = Array.isArray(b.items) ? b.items : [];
  const bv = b.by_verdict || { flag: 0, caveat: 0, clean: 0 };
  const kpis = '<div class="kpis" style="margin-bottom:10px">' +
    '<div class="kpi"><div class="kpi-label">Audited</div><div class="kpi-val">' + esc(b.items_audited ?? items.length) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Flagged</div><div class="kpi-val" style="' + ((bv.flag || 0) > 0 ? 'color:var(--bad)' : 'color:var(--ok)') + '">' + esc(bv.flag ?? 0) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Caveats</div><div class="kpi-val" style="' + ((bv.caveat || 0) > 0 ? 'color:var(--warn)' : '') + '">' + esc(bv.caveat ?? 0) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Clean</div><div class="kpi-val" style="color:var(--ok)">' + esc(bv.clean ?? 0) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Audited By</div><div class="kpi-val">' + esc(b.audited_llm ?? 0) + ' LLM / ' + esc(b.audited_deterministic ?? 0) + ' det</div></div>' +
    '</div>';

  const filterBar = items.length > 0
    ? '<div class="seg-group" style="margin-bottom:8px;flex-wrap:wrap">' +
      '<button type="button" class="seg-btn' + (brieFilter === "all" ? " active" : "") + '" onclick="setBrieFilter(\\'all\\')">All (' + items.length + ')</button>' +
      '<button type="button" class="seg-btn' + (brieFilter === "flag" ? " active" : "") + '" onclick="setBrieFilter(\\'flag\\')">Flag (' + (bv.flag ?? 0) + ')</button>' +
      '<button type="button" class="seg-btn' + (brieFilter === "caveat" ? " active" : "") + '" onclick="setBrieFilter(\\'caveat\\')">Caveat (' + (bv.caveat ?? 0) + ')</button>' +
      '<button type="button" class="seg-btn' + (brieFilter === "clean" ? " active" : "") + '" onclick="setBrieFilter(\\'clean\\')">Clean (' + (bv.clean ?? 0) + ')</button>' +
      '</div>'
    : '';

  const shown = brieFilter === "all" ? items : items.filter((it) => it.verdict === brieFilter);
  const tbl = shown.length > 0
    ? '<div class="table-wrap"><table><thead><tr><th>Receipt</th><th>Outcome</th><th>Verdict</th><th>Skeptical Findings &amp; Revisit Hint</th></tr></thead><tbody>' +
      shown.map((it) => {
        const vCls = it.verdict === "flag" ? "bad" : it.verdict === "caveat" ? "warn" : "ok";
        const oCls = it.outcome === "guide-changed" ? "warn" : it.outcome === "inconclusive" ? "bad" : "ok";
        const fList = (it.findings || []).map((f) => '<li>' + esc(f) + '</li>').join("");
        return '<tr><td><button type="button" class="sm" style="padding:2px 6px;min-height:22px;font-size:0.76rem" onclick="jumpToJobsFor(\\'' + esc(it.id) + '\\')">' + esc(it.id) + '</button><div style="font-size:0.72rem;color:var(--muted);margin-top:2px">n=' + esc(it.n) + ' · $' + esc(Number(it.spent_usd || 0).toFixed(2)) + '</div></td>' +
          '<td><span class="pill ' + oCls + '">' + esc(it.outcome) + '</span></td>' +
          '<td><span class="pill ' + vCls + '">' + esc(it.verdict) + '</span><div style="font-size:0.72rem;color:var(--muted);margin-top:2px">' + esc(it.audited_by) + '</div></td>' +
          '<td><ul style="margin:0;padding-left:16px">' + fList + '</ul>' + (it.revisit_suggestion ? '<div style="font-size:0.78rem;color:var(--accent);margin-top:4px">Revisit when: ' + esc(it.revisit_suggestion) + '</div>' : '') + '</td></tr>';
      }).join("") + '</tbody></table></div>'
    : '<p style="color:var(--muted);margin:0">No receipts in this filter.</p>';

  const hdr = '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px"><span style="color:var(--muted);font-size:0.82rem">' + esc(b.generated_at || b.file) + ' · model: <code>' + esc(b.model || "deterministic") + '</code> (' + esc(b.wall_s) + 's)' + (b.yielded ? ' · <span class="pill warn">yielded</span>' : '') + '</span></div>';
  el.innerHTML = hdr + kpis + filterBar + tbl;
}

function renderBurrataCard(m) {
  const el = document.getElementById("health-burrata");
  if (!el) return;
  if (!m || !m.entries || Object.keys(m.entries).length === 0) {
    el.innerHTML = '<p style="color:var(--muted);margin:0">No Burrata portability runs yet. Click <strong>Run Next Sweep</strong> or enable <code>burrata-portability.timer</code> on <code>spain</code> (see <code>docs/burrata.md</code>).</p>';
    return;
  }
  const entries = Object.values(m.entries).sort((a, b) => (b.last_run_at || "").localeCompare(a.last_run_at || ""));
  let portable = 0, degraded = 0, broken = 0, yielded = 0;
  for (const e of entries) {
    for (const w of Object.values(e.workers || {})) {
      if (w.status === "portable") portable++;
      else if (w.status === "degraded") degraded++;
      else if (w.status === "broken") broken++;
      else yielded++;
    }
  }
  const kpis = '<div class="kpis" style="margin-bottom:10px">' +
    '<div class="kpi"><div class="kpi-label">Scripts Covered</div><div class="kpi-val">' + esc(entries.length) + ' / ' + esc(m.total_scripts_catalog || entries.length) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Portable</div><div class="kpi-val" style="color:var(--ok)">' + esc(portable) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Degraded</div><div class="kpi-val" style="color:var(--warn)">' + esc(degraded) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Broken</div><div class="kpi-val" style="color:var(--bad)">' + esc(broken) + '</div></div>' +
    '<div class="kpi"><div class="kpi-label">Yielded / Err</div><div class="kpi-val">' + esc(yielded) + '</div></div>' +
    '</div>';

  const fmtCell = (w) => {
    if (!w) return '<span style="color:var(--muted)">—</span>';
    const cls = w.status === "portable" ? "ok" : w.status === "degraded" || w.status === "yielded" ? "warn" : "bad";
    const pct = w.best_pass_pct !== null && w.best_pass_pct !== undefined
      ? ' <strong>' + esc(w.best_pass_pct) + '%</strong>' + (w.worst_pass_pct !== null && w.worst_pass_pct !== w.best_pass_pct ? ' <span style="color:var(--muted);font-size:0.76rem">(' + esc(w.worst_pass_pct) + '→' + esc(w.best_pass_pct) + '%)</span>' : '')
      : '';
    const sub = w.best_arm
      ? '<div style="font-size:0.74rem;color:var(--muted);margin-top:2px">best: <code>' + esc(w.best_arm) + '</code> · ' + esc(w.wall_s) + 's</div>'
      : (w.yielded_reason || w.error ? '<div style="font-size:0.74rem;color:var(--muted);margin-top:2px">' + esc((w.yielded_reason || w.error).slice(0, 80)) + '</div>' : '');
    return '<span class="pill ' + cls + '">' + esc(w.status) + '</span>' + pct + sub;
  };

  const rows = entries.map((e) =>
    '<tr><td><strong>' + esc(e.label) + '</strong><div style="font-size:0.74rem;color:var(--muted)"><code>' + esc(e.claim) + '</code></div></td>' +
    '<td>' + fmtCell(e.workers && e.workers.italy) + '</td>' +
    '<td>' + fmtCell(e.workers && e.workers.france) + '</td>' +
    '<td style="font-size:0.78rem;color:var(--muted)">' + esc((e.last_run_at || "").slice(0, 16).replace("T", " ")) + '</td></tr>'
  ).join("");

  const hdr = '<div style="margin-bottom:10px;color:var(--muted);font-size:0.82rem">Updated ' + esc(m.updated_at) + (m.last_script ? ' · last: <code>' + esc(m.last_script.split("/").pop()) + '</code>' : '') + '</div>';
  el.innerHTML = hdr + kpis + '<div class="table-wrap"><table><thead><tr><th>Sweep / Claim</th><th>italy (gemma4:e4b)</th><th>france (qwen3:14b)</th><th>Last Run</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
}

async function refreshObservatory() {
  const data = await fetch("/api/observatory").then((r) => r.json());
  lastCabralesData = data.latestCabralesBrief || null;
  lastObsGhRepo = data.ghRepo || null;
  renderCabralesCard(lastCabralesData, lastObsGhRepo);
  lastBrieData = data.latestBrieAudit || null;
  renderBrieCard(lastBrieData);
  lastParmigianoData = data.latestParmigianoAudit || null;
  renderParmigianoCard(lastParmigianoData);
  renderBurrataCard(data.latestBurrataMatrix || null);

  // Meta Brief
  const metaEl = document.getElementById("obs-meta");
  const picks = (data.latestMeta && data.latestMeta.synthesis && data.latestMeta.synthesis.top_track_b_candidates) || [];
  document.getElementById("badge-observatory").textContent = String(picks.length);
  if (data.latestMeta && data.latestMeta.synthesis) {
    const syn = data.latestMeta.synthesis;
    const hdr = '<p style="color:var(--muted);margin:0 0 10px;font-size:0.84rem"><strong>' + esc(data.latestMeta.file) + '</strong> · ' + picks.length + ' Track B pick(s) · ' + (syn.convergences || []).length + ' convergence(s)</p>';
    metaEl.innerHTML = hdr + (picks.length > 0
      ? '<div class="table-wrap"><table><thead><tr><th>Track B Pick</th><th>Target</th><th>Hypothesis</th></tr></thead><tbody>' + picks.map((p) => '<tr><td><strong>' + esc(p.title || p.slug || "") + '</strong>' + (p.repo ? '<div style="font-size:0.78rem;color:var(--muted)"><code>' + esc(p.repo) + (p.id ? " · " + esc(p.id) : "") + '</code></div>' : '') + '</td><td><code>' + esc(p.lesson_or_template || p.integration_target || "") + '</code></td><td>' + esc(p.minimal_trap_hypothesis || p.hypothesis || p.claim || p.promotion_reason || "") + '</td></tr>').join("") + '</tbody></table></div>'
      : '<p style="color:var(--muted);margin:0">No Track B picks in latest Meta Brief.</p>');
  } else {
    metaEl.innerHTML = '<p style="color:var(--muted);margin:0">No Meta Brief yet. Enable <code>observatory-watch.timer</code> on <code>spain</code>.</p>';
  }

  // Watch Digest
  const digEl = document.getElementById("obs-digest");
  if (data.latestDigest && Array.isArray(data.latestDigest.repos)) {
    const active = data.latestDigest.repos.filter((r) => (r.escalation_tier || 0) >= 1);
    digEl.innerHTML = '<p style="color:var(--muted);margin:0 0 10px;font-size:0.84rem"><strong>' + esc(data.latestDigest.file) + '</strong> · ' + active.length + ' active of ' + data.latestDigest.repos.length + ' watched repos</p>' +
      (active.length > 0
        ? '<div class="table-wrap"><table><thead><tr><th>Repo</th><th>Tier</th><th>Score</th><th>Triage</th></tr></thead><tbody>' + active.map((r) => { const score = r.total_score !== undefined ? r.total_score : (r.signals ? r.signals.total_score : ""); return '<tr><td><code>' + esc(r.repo || (r.signals && r.signals.repo) || "") + '</code></td><td><span class="pill">T' + esc(r.escalation_tier) + '</span></td><td>' + esc(typeof score === "number" ? score.toFixed(1) : score) + '</td><td>' + esc(r.triage ? r.triage.items.length + " items" : (r.triage_skipped_reason || "—")) + '</td></tr>'; }).join("") + '</tbody></table></div>'
        : '<p style="color:var(--muted);margin:0">All watched repos quiet (Tier 0).</p>');
  } else {
    digEl.innerHTML = '<p style="color:var(--muted);margin:0">No watch digest yet.</p>';
  }

  // Shadow Ollama comparison
  const shEl = document.getElementById("obs-shadow");
  if (data.latestComparison && Array.isArray(data.latestComparison.comparisons) && data.latestComparison.comparisons.length > 0) {
    shEl.innerHTML = '<p style="color:var(--muted);margin:0 0 10px;font-size:0.84rem"><strong>' + esc(data.latestComparison.file) + '</strong> · ' + data.latestComparison.comparisons.length + ' repo(s) compared</p>' +
      '<div class="table-wrap"><table><thead><tr><th>Repo</th><th>Shadow Model</th><th>Overlap</th><th>Haiku-only</th><th>Ollama-only</th><th>Wall (H / O)</th></tr></thead><tbody>' + data.latestComparison.comparisons.map((c) => '<tr><td><code>' + esc(c.repo) + '</code></td><td><code>' + esc(c.shadow_model) + '</code></td><td>' + esc((c.overlap || []).length) + '</td><td>' + esc((c.primary_only || []).length) + '</td><td>' + esc((c.shadow_only || []).length) + '</td><td>' + esc(c.primary_wall_s) + 's / ' + esc(c.shadow_wall_s) + 's' + (c.shadow_error ? ' <span class="pill bad" title="' + esc(c.shadow_error) + '">ERR</span>' : '') + '</td></tr>').join("") + '</tbody></table></div>';
  } else {
    shEl.innerHTML = '<p style="color:var(--muted);margin:0">No shadow Ollama comparison yet.</p>';
  }

  // Health & Telemetry Tab
  const d = data.latestDrift;
  const fc = data.latestCounters;
  const alerts = (d && Array.isArray(d.alerts)) ? d.alerts : [];
  const warns = alerts.filter((a) => a.severity === "warn");
  document.getElementById("badge-health").textContent = String(warns.length);

  const kpis = [];
  if (d) {
    kpis.push({ label: "SDK Version", val: d.sdk_version || "—" });
    kpis.push({ label: "Default Model", val: d.default_model || "—" });
    kpis.push({ label: "Drift Warnings", val: String(warns.length), cls: warns.length > 0 ? "color:var(--warn)" : "color:var(--ok)" });
    kpis.push({ label: "Open Revisit When", val: String((d.revisit_triggers || []).length) });
  }
  if (fc && fc.totals) {
    kpis.push({ label: "Cache Hit Rate", val: fc.totals.cache_hit_pct + "%" });
    kpis.push({ label: "Recent Turns", val: String(fc.totals.turns) });
    kpis.push({ label: "Est API Spend", val: "$" + Number(fc.totals.est_cost_usd || 0).toFixed(4) });
    kpis.push({ label: "Unqueued Claims", val: String((fc.unqueued_field_claims || []).length) });
  }
  document.getElementById("health-kpis").innerHTML = kpis.map((k) =>
    '<div class="kpi"><div class="kpi-label">' + esc(k.label) + '</div><div class="kpi-val" style="' + (k.cls || "") + '">' + esc(k.val) + '</div></div>'
  ).join("");

  const opsEl = document.getElementById("health-ops");
  const ob = data.latestOpsBrief;
  if (ob) {
    const stCls = ob.overall_status === "green" ? "ok" : ob.overall_status === "amber" ? "warn" : "bad";
    const hosts = (ob.snapshot && ob.snapshot.hosts) || [];
    const hostRows = hosts.map((h) => {
      const disk = h.root_disk_pct !== undefined ? h.root_disk_pct + '% (' + (h.root_disk_avail || '?') + ')' : '—';
      const extra = h.raid_status ? ' · RAID ' + h.raid_status : '';
      const failed = (h.failed_units || []).length;
      return '<tr><td><code>' + esc(h.host) + '</code></td><td><span class="pill ' + (h.reachable ? 'ok' : 'bad') + '">' + (h.reachable ? 'up' : 'down') + '</span></td><td>' + esc(disk + extra) + '</td><td>' + (failed > 0 ? '<span class="pill warn">' + failed + ' failed</span>' : '0') + '</td><td>' + esc((h.recent_errors || []).length) + '</td></tr>';
    }).join("");
    const hostsWithIssues = hosts.filter((h) => (h.recent_errors || []).length > 0 || (h.failed_units || []).length > 0);
    const issueDetails = hostsWithIssues.length > 0
      ? '<details style="margin-top:10px;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:10px 12px"><summary style="cursor:pointer;font-size:0.84rem;color:var(--warn);font-weight:500">Inspect 24h Journal Errors &amp; Failed Units (' + hostsWithIssues.length + ' host(s))</summary>' +
        hostsWithIssues.map((h) =>
          '<div style="margin-top:10px"><strong><code>' + esc(h.host) + '</code></strong>' +
          ((h.failed_units || []).length > 0 ? ' <span class="pill warn">failed: ' + esc(h.failed_units.join(", ")) + '</span>' : '') +
          '<div style="font-size:0.78rem;color:var(--muted);margin:3px 0">Inspect more: <code>ssh ' + esc(h.host) + ' "sudo journalctl -p err --since -24h --no-pager"</code></div>' +
          ((h.recent_errors || []).length > 0 ? '<pre style="margin:4px 0 0;white-space:pre-wrap;max-height:180px">' + esc(h.recent_errors.join("\\n")) + '</pre>' : '') +
          '</div>'
        ).join("") + '</details>'
      : '';
    opsEl.innerHTML = '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px"><span class="pill ' + stCls + '">' + esc((ob.overall_status || "").toUpperCase()) + '</span><span style="color:var(--muted);font-size:0.82rem">' + esc(ob.generated_at || ob.file) + ' · model: <code>' + esc(ob.model || "deterministic") + '</code> (' + esc(ob.wall_s) + 's)</span></div>' +
      renderBriefMd(ob.summary_markdown || "") +
      (hosts.length ? '<div class="table-wrap"><table><thead><tr><th>Host</th><th>State</th><th>Disk / RAID</th><th>Failed Units</th><th>24h Errs</th></tr></thead><tbody>' + hostRows + '</tbody></table></div>' : '') +
      issueDetails;
  } else {
    opsEl.innerHTML = '<p style="color:var(--muted);margin:0">No Manchego ops brief yet. Click <strong>Refresh Brief</strong> or enable <code>manchego-ops.timer</code> on <code>spain</code> (see <code>docs/manchego.md</code>).</p>';
  }

  const driftEl = document.getElementById("health-drift");
  if (d) {
    const gapCount = (d.decision_gaps || []).length;
    const workerSummary = (d.ollama || []).map((w) => '<span class="pill ' + (w.reachable ? 'ok' : 'bad') + '">' + esc(w.worker) + ': ' + (w.reachable ? Object.keys(w.models || {}).length + ' models' : 'unreachable') + '</span>').join(" ");
    driftEl.innerHTML = '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px"><span style="color:var(--muted);font-size:0.84rem">' + esc(d.file) + ' · ' + gapCount + ' decision gap(s)</span> ' + workerSummary + '</div>' +
      (alerts.length > 0
        ? '<ul style="margin:0;padding-left:18px;font-size:0.85rem">' + alerts.map((a) => '<li style="margin-bottom:4px"><strong style="color:' + (a.severity === "warn" ? 'var(--warn)' : 'var(--muted)') + '">[' + esc(a.severity) + ']</strong> ' + esc(a.message) + '</li>').join("") + '</ul>'
        : '<p style="color:var(--ok);margin:0">No drift alerts.</p>');
  } else {
    driftEl.innerHTML = '<p style="color:var(--muted);margin:0">No drift report yet. Run <code>npm run observatory:drift</code> on <code>spain</code>.</p>';
  }

  const cntEl = document.getElementById("health-counters");
  if (fc && fc.totals) {
    const models = Object.entries(fc.by_model || {});
    const jobs = Object.entries(fc.by_job || {});
    const modelTbl = models.length > 0
      ? '<div class="table-wrap"><table><thead><tr><th>Model</th><th>Turns</th><th>Cache Hit</th><th>Tool Calls / Errs</th><th>Mean Turn</th><th>Est API</th></tr></thead><tbody>' + models.map(([m, b]) => '<tr><td><code>' + esc(m) + '</code></td><td>' + esc(b.turns) + '</td><td>' + esc(b.cache_hit_pct) + '%</td><td>' + esc(b.tool_calls) + ' / ' + esc(b.tool_errors) + '</td><td>' + esc(b.mean_ms) + 'ms</td><td>$' + esc(Number(b.est_cost_usd || 0).toFixed(4)) + '</td></tr>').join("") + '</tbody></table></div>'
      : '';
    const jobTbl = jobs.length > 0
      ? '<p style="color:var(--muted);margin:14px 0 6px;font-size:0.82rem">By Recent Sweep Job</p><div class="table-wrap"><table><thead><tr><th>Job</th><th>Files</th><th>Turns</th><th>Cache Hit</th><th>Tool Errs</th><th>Est API</th></tr></thead><tbody>' + jobs.map(([j, b]) => '<tr><td><code>' + esc(j) + '</code></td><td>' + esc(b.files) + '</td><td>' + esc(b.turns) + '</td><td>' + esc(b.cache_hit_pct) + '%</td><td>' + esc(b.tool_errors) + '</td><td>$' + esc(Number(b.est_cost_usd || 0).toFixed(4)) + '</td></tr>').join("") + '</tbody></table></div>'
      : '';
    const epMap = fc.episodes_by_harness || {};
    const lockMap = fc.lockfiles_by_harness || {};
    const stage3Harnesses = [...new Set([...Object.keys(epMap), ...Object.keys(lockMap)])].sort();
    const stage3Tbl = stage3Harnesses.length > 0
      ? '<p style="color:var(--muted);margin:14px 0 6px;font-size:0.82rem">Field Episodes & Lockfiles (Stage 3)</p><div class="table-wrap"><table><thead><tr><th>Harness</th><th>Episodes (Pass)</th><th>Human Overrides</th><th>Dead Rules (07i)</th><th>Lockfile</th></tr></thead><tbody>' +
        stage3Harnesses.map((h) => {
          const ep = epMap[h];
          const lk = lockMap[h];
          const epCell = ep ? esc(ep.total_episodes) + ' (' + esc(ep.verdict_passed) + '/' + esc(ep.verdict_total) + ')' : '—';
          const ovCell = ep ? esc(ep.human_overrides) + ' (' + esc(ep.override_rate_pct) + '%)' : '—';
          const deadCell = ep
            ? (ep.dead_rules && ep.dead_rules.length > 0
              ? '<span class="pill warn">' + esc(ep.dead_rules.length) + '</span> <code>' + esc(ep.dead_rules.join(", ")) + '</code>'
              : '<span class="pill ok">0</span>')
            : '—';
          const lkCell = lk
            ? (lk.status === 'up-to-date'
              ? '<span class="pill ok">up-to-date</span> <code>' + esc(lk.locked_commit) + '</code>'
              : '<span class="pill warn">' + esc((lk.drifted_kit_files || []).length) + ' drifted</span> <code>' + esc(lk.template) + '</code>')
            : '—';
          return '<tr><td><code>' + esc(h) + '</code></td><td>' + epCell + '</td><td>' + ovCell + '</td><td>' + deadCell + '</td><td>' + lkCell + '</td></tr>';
        }).join("") + '</tbody></table></div>'
      : '';
    cntEl.innerHTML = '<p style="color:var(--muted);margin:0 0 10px;font-size:0.84rem"><strong>' + esc(fc.file) + '</strong> · ' + (fc.jobs_scanned || []).length + ' sweep(s) scanned · ' + esc(fc.totals.files) + ' trace files</p>' + modelTbl + jobTbl + stage3Tbl;
  } else {
    cntEl.innerHTML = '<p style="color:var(--muted);margin:0">No field trace counters yet. Run <code>npm run observatory:counters</code> on <code>spain</code>.</p>';
  }
}

async function refreshCandidates() {
  const data = await fetch("/api/candidates").then((r) => r.json());
  loadedCandidates = data.candidates || [];
  const validIds = new Set(loadedCandidates.map((c) => c.id));
  for (const id of [...selectedCandidateIds]) {
    if (!validIds.has(id)) selectedCandidateIds.delete(id);
  }
  pendingLaunches = data.pendingLaunches || [];
  requestedSweeps = {};
  for (const r of data.requestedSweeps || []) {
    if (r && r.candidateId) requestedSweeps[r.candidateId] = r;
  }
  const originSel = document.getElementById("cand-origin");
  if (originSel) {
    const prev = originSel.value;
    const origins = [...new Set(loadedCandidates.map((c) => c.origin).filter(Boolean))];
    originSel.innerHTML = '<option value="">All origins (' + loadedCandidates.length + ')</option>' +
      origins.map((o) => {
        const cnt = loadedCandidates.filter((c) => c.origin === o).length;
        return '<option value="' + esc(o) + '">' + esc(o) + ' (' + cnt + ')</option>';
      }).join("");
    if (origins.includes(prev)) originSel.value = prev;
  }
  document.getElementById("badge-launch").textContent = String(loadedCandidates.length);
  renderCandidates();
}

window.onCandFilterChange = () => {
  candPage = 1;
  renderCandidates();
};

window.setCandPage = (p) => {
  candPage = Math.max(1, Number(p) || 1);
  renderCandidates();
};

window.toggleCandSelected = (idx, checked) => {
  const c = loadedCandidates[idx];
  if (!c) return;
  if (checked) selectedCandidateIds.add(c.id);
  else selectedCandidateIds.delete(c.id);
  updateBatchBtn();
};

function candidateClaimNum(c) {
  const m = /^source-claim:sc-(\d+)$/.exec((c && c.id) || "");
  return m ? Number(m[1]) : -1;
}

function renderCandidates() {
  const pendEl = document.getElementById("pending-launches");
  if (pendingLaunches.length) {
    pendEl.style.display = "";
    pendEl.innerHTML = pendingLaunches.map((p) =>
      '<div style="padding:8px 10px;background:var(--surface);border:1px solid var(--border);border-radius:6px;margin-bottom:6px;font-size:0.84rem;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
      '<div><span class="pill warn">Pending PR</span> <code>' + esc(p.queueId) + '</code> — ' +
      '<a href="' + esc(p.prUrl) + '" target="_blank" rel="noreferrer" style="color:var(--accent)">' + esc(p.prUrl) + '</a></div>' +
      '<button type="button" class="sm" onclick="dismissPending()">Dismiss</button></div>'
    ).join("");
  } else {
    pendEl.style.display = "none";
  }
  const el = document.getElementById("candidates");
  const pagerEl = document.getElementById("candidates-pager");
  if (!loadedCandidates.length) {
    el.innerHTML = '<p style="color:var(--muted);margin:0">No unqueued candidates found.</p>';
    if (pagerEl) pagerEl.style.display = "none";
    updateBatchBtn();
    return;
  }

  const q = ((document.getElementById("cand-search") && document.getElementById("cand-search").value) || "").trim().toLowerCase();
  const originFilter = (document.getElementById("cand-origin") && document.getElementById("cand-origin").value) || "";
  const statusFilter = (document.getElementById("cand-status") && document.getElementById("cand-status").value) || "";
  const sortMode = (document.getElementById("cand-sort") && document.getElementById("cand-sort").value) || "default";
  const pageSize = Number((document.getElementById("cand-page-size") && document.getElementById("cand-page-size").value) || "15");

  let rows = loadedCandidates.map((c, idx) => ({ c, idx })).filter(({ c }) => {
    if (originFilter && c.origin !== originFilter) return false;
    const isNeedsScript = !c.ready && c.prefill && c.prefill.template === "cloud-sweep" && !c.prefill.script;
    const isRequested = Boolean(requestedSweeps[c.id]);
    if (statusFilter === "ready" && !c.ready) return false;
    if (statusFilter === "needs-script" && (!isNeedsScript || isRequested)) return false;
    if (statusFilter === "requested" && !isRequested) return false;
    if (q) {
      const hay = [
        c.id, c.origin, c.title, c.summary,
        c.prefill && c.prefill.claim,
        c.prefill && c.prefill.detail,
        c.prefill && c.prefill.script,
      ].filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (sortMode === "claim-desc") {
    rows.sort((a, b) => candidateClaimNum(b.c) - candidateClaimNum(a.c) || a.idx - b.idx);
  } else if (sortMode === "claim-asc") {
    rows.sort((a, b) => {
      const an = candidateClaimNum(a.c);
      const bn = candidateClaimNum(b.c);
      if (an >= 0 && bn >= 0) return an - bn;
      if (an >= 0) return -1;
      if (bn >= 0) return 1;
      return a.idx - b.idx;
    });
  }

  const totalFiltered = rows.length;
  if (!totalFiltered) {
    el.innerHTML = '<p style="color:var(--muted);margin:0">No candidates match the current search/filter.</p>';
    if (pagerEl) {
      pagerEl.style.display = "flex";
      pagerEl.innerHTML = '<span>Showing 0 of ' + loadedCandidates.length + ' total</span>';
    }
    updateBatchBtn();
    return;
  }

  const totalPages = pageSize > 0 ? Math.max(1, Math.ceil(totalFiltered / pageSize)) : 1;
  if (candPage > totalPages) candPage = totalPages;
  const start = pageSize > 0 ? (candPage - 1) * pageSize : 0;
  const pageRows = pageSize > 0 ? rows.slice(start, start + pageSize) : rows;
  const end = start + pageRows.length;

  el.innerHTML = '<table><thead><tr><th style="width:32px"></th><th>Origin</th><th>Candidate</th><th>Action</th></tr></thead><tbody>' +
    pageRows.map(({ c, idx }) => {
      const isNeedsScript = !c.ready && c.prefill && c.prefill.template === "cloud-sweep" && !c.prefill.script;
      const reqInfo = requestedSweeps[c.id];
      const reqAction = reqInfo
        ? '<a href="' + esc(reqInfo.issueUrl) + '" target="_blank" rel="noreferrer" class="pill ok" style="text-decoration:none;margin-right:6px">Requested' + (reqInfo.issueNumber ? ' #' + esc(reqInfo.issueNumber) : '') + ' →</a>'
        : (isNeedsScript ? '<button type="button" class="sm" style="margin-right:6px" onclick="requestSweepPr(' + idx + ')">Request Sweep PR</button>' : '');
      const isChecked = selectedCandidateIds.has(c.id) ? ' checked' : '';
      return '<tr><td>' + (c.ready && c.prefill ? '<input type="checkbox" class="batch-cb" data-idx="' + idx + '"' + isChecked + ' onchange="toggleCandSelected(' + idx + ', this.checked)" style="width:auto;min-height:auto" />' : '') + '</td>' +
        '<td><code>' + esc(c.origin) + '</code>' + (c.ready ? ' <span class="pill ok">ready</span>' : (isNeedsScript ? ' <span class="pill warn">needs script</span>' : '')) + '</td>' +
        '<td><strong>' + esc(c.title) + '</strong><div style="color:var(--muted);font-size:0.82rem;margin-top:2px">' + esc(c.summary) + '</div></td>' +
        '<td style="white-space:nowrap">' + reqAction + '<button type="button" class="primary sm" onclick="loadCandidate(' + idx + ')">Load</button></td></tr>';
    }).join("") +
    '</tbody></table>';

  if (pagerEl) {
    pagerEl.style.display = "flex";
    const summaryText = 'Showing ' + (start + 1) + '–' + end + ' of ' + totalFiltered +
      (totalFiltered !== loadedCandidates.length ? ' matching (' + loadedCandidates.length + ' total)' : '');
    const navHtml = totalPages > 1
      ? '<div style="display:flex;gap:6px;align-items:center">' +
        '<button type="button" class="sm"' + (candPage <= 1 ? ' disabled' : '') + ' onclick="setCandPage(' + (candPage - 1) + ')">← Prev</button>' +
        '<span>Page ' + candPage + ' / ' + totalPages + '</span>' +
        '<button type="button" class="sm"' + (candPage >= totalPages ? ' disabled' : '') + ' onclick="setCandPage(' + (candPage + 1) + ')">Next →</button>' +
        '</div>'
      : '';
    pagerEl.innerHTML = '<span>' + summaryText + '</span>' + navHtml;
  }
  updateBatchBtn();
}

window.requestSweepPr = async (idx) => {
  const c = loadedCandidates[idx];
  if (!c) return;
  const notes = window.prompt("Optional notes or constraints for the sweep author (leave blank for defaults):", "");
  if (notes === null) return;
  const m = /^source-claim:(sc-\d+)$/.exec(c.id || "");
  const payload = {
    candidateId: c.id,
    ...(m ? { claimId: m[1] } : {}),
    title: c.title,
    claim: (c.prefill && c.prefill.claim) || c.summary || c.title,
    ...(c.prefill && c.prefill.detail ? { detail: c.prefill.detail } : {}),
    ...(notes.trim() ? { notes: notes.trim() } : {}),
  };
  const out = document.getElementById("batch-out");
  out.style.display = "";
  out.textContent = "Opening author-sweep request issue for " + (m ? m[1] : c.title) + "…";
  const res = await fetch("/api/request-sweep", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  const data = await res.json();
  out.textContent = JSON.stringify(data, null, 2);
  if (res.ok) await refreshCandidates();
};

window.updateBatchBtn = () => {
  const count = selectedCandidateIds.size;
  const btn = document.getElementById("batch-launch-btn");
  if (count > 0) {
    btn.style.display = "";
    btn.textContent = "Batch Launch Selected (" + count + ")";
    btn.disabled = count > 3;
  } else {
    btn.style.display = "none";
  }
};

window.batchLaunchSelected = async () => {
  const items = loadedCandidates.filter((c) => selectedCandidateIds.has(c.id) && c.prefill).map((c) => c.prefill);
  if (!items.length) return;
  const out = document.getElementById("batch-out");
  out.style.display = "";
  out.textContent = "Validating & opening batch Launch PR for " + items.length + " sweep(s)…";
  const res = await fetch("/api/launch-batch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items }) });
  const data = await res.json();
  out.textContent = JSON.stringify(data, null, 2);
  if (res.ok) {
    selectedCandidateIds.clear();
    await refreshCandidates();
  }
};

window.dismissPending = async () => {
  await fetch("/api/pending/clear", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
  await refreshCandidates();
};

window.loadCandidate = (idx) => {
  const c = loadedCandidates[idx];
  if (!c || !c.prefill) return;
  const p = c.prefill;
  document.getElementById("template").value = p.template === "cloud-sweep" ? "cloud-sweep" : p.template === "canary-sweep" ? "canary-sweep" : "mixed-model-sweep";
  toggleTemplateFields();
  const warnEl = document.getElementById("unscripted-warn");
  if (p.template === "cloud-sweep") {
    if (p.script) {
      document.getElementById("cloud_script").value = p.script;
      if (warnEl) warnEl.style.display = "none";
    } else {
      document.getElementById("cloud_script").value = "";
      if (warnEl) {
        warnEl.innerHTML = '<strong>No dedicated sweep script yet</strong> for <code>' + esc(c.title) + '</code>. Author a script in <code>scripts/sweeps/</code> and register it in <code>CLOUD_SWEEP_SCRIPTS</code> first, or explicitly pick a matching <strong>Cloud Script</strong> below before launching.';
        warnEl.style.display = "";
      }
    }
  } else if (warnEl) {
    warnEl.style.display = "none";
  }
  if (p.candidate_model) document.getElementById("candidate_model").value = p.candidate_model;
  if (p.control_model) document.getElementById("control_model").value = p.control_model;
  if (Array.isArray(p.canaries)) {
    for (const cb of document.querySelectorAll('input[name="canary"]')) cb.checked = p.canaries.includes(cb.value);
  } else {
    for (const cb of document.querySelectorAll('input[name="canary"]')) cb.checked = true;
  }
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
  document.getElementById("claim").value = p.claim != null ? p.claim : "";
  document.getElementById("control").value = p.control != null ? p.control : "";
  document.getElementById("expect").value = p.expect != null ? p.expect : "";
  document.getElementById("falsified_if").value = p.falsified_if != null ? p.falsified_if : "";
  if (p.detail != null) document.getElementById("detail").value = p.detail;
  if (Array.isArray(p.lands_in)) document.getElementById("lands_in").value = p.lands_in.join(", ");
  if (p.template === "cloud-sweep") applyCloudScriptDefaults(false);
  selectedSource = p.source || { kind: "field", ref: "customer-ops" };
  selectedData = p.data || "field/customer-ops/compare-mixed-models.ts";
  const details = document.getElementById("custom-launch-details");
  details.open = true;
  details.scrollIntoView({ behavior: "smooth" });
};

function statePill(state) {
  const cls = state === "done" ? "ok" : (state === "running" || state === "preflight" || state === "queued") ? "warn" : (state === "failed" || state === "cancelled") ? "bad" : "";
  return '<span class="pill ' + cls + '">' + esc(state) + '</span>';
}

let cachedJobs = [];

function queueNumOf(j) {
  const m = /^q-(\d+)/i.exec(j.queue_id || j.job || "");
  return m ? Number.parseInt(m[1], 10) : -1;
}

function jobTimestamp(j) {
  return j.started_at || j.ended_at || "";
}

window.renderJobs = () => {
  const el = document.getElementById("jobs");
  if (!cachedJobs.length) { el.innerHTML = '<p style="color:var(--muted);margin:0">No jobs in store.</p>'; return; }
  const mode = (document.getElementById("jobs-sort") || {}).value || "qnnn";
  const sorted = [...cachedJobs].sort((a, b) => {
    if (mode === "recent") {
      return jobTimestamp(b).localeCompare(jobTimestamp(a)) || (queueNumOf(b) - queueNumOf(a)) || b.job.localeCompare(a.job);
    }
    return (queueNumOf(b) - queueNumOf(a)) || jobTimestamp(b).localeCompare(jobTimestamp(a)) || b.job.localeCompare(a.job);
  });
  el.innerHTML = '<table><thead><tr><th>Job</th><th>State</th><th>Spend</th><th>Workers / Findings</th><th>Actions</th></tr></thead><tbody>' +
    sorted.map((j) => {
      const workers = (j.workers || []).map((w) => w.worker);
      const tailBtn = workers.length
        ? '<button type="button" class="sm" onclick="openTail(\\'' + esc(j.job) + '\\', ' + esc(JSON.stringify(workers)) + ', \\'' + esc(j.state) + '\\')">Logs</button> '
        : '';
      const reportLink = j.reportUrl
        ? '<a href="' + esc(j.reportUrl) + '" target="_blank" rel="noreferrer" style="color:var(--accent);text-decoration:none;font-weight:500">Findings →</a>'
        : (j.commitUrl ? '<a href="' + esc(j.commitUrl) + '" target="_blank" rel="noreferrer" style="color:var(--muted);font-size:0.8rem">commit ' + esc((j.sha || "").slice(0, 7)) + '</a>' : '—');
      const wList = workers.length ? '<div style="color:var(--muted);font-size:0.78rem;margin-top:2px">' + esc(workers.join(", ")) + '</div>' : '';
      return '<tr><td><code>' + esc(j.job) + '</code><div style="color:var(--muted);font-size:0.78rem">attempt ' + j.attempt + '</div></td>' +
        '<td>' + statePill(j.state) + (j.error ? '<div style="color:var(--bad);font-size:0.78rem;margin-top:3px">' + esc(j.error) + '</div>' : '') + '</td>' +
        '<td>$' + (j.spent_usd || 0).toFixed(4) + '</td>' +
        '<td>' + reportLink + wList + '</td>' +
        '<td style="white-space:nowrap">' + tailBtn +
        (j.state === "failed" || j.state === "cancelled" ? '<button type="button" class="sm" onclick="act(\\'retry\\',\\'' + esc(j.job) + '\\')">Retry</button> ' : '') +
        (j.state === "queued" || j.state === "preflight" || j.state === "running" ? '<button type="button" class="sm danger" onclick="act(\\'cancel\\',\\'' + esc(j.job) + '\\')">Cancel</button>' : '') +
        '</td></tr>';
    }).join("") + '</tbody></table>';
};

async function refreshJobs() {
  const st = await (await fetch("/api/status")).json();
  const lockEl = document.getElementById("lock-pill");
  if (st.lock && st.lock.job) {
    lockEl.className = "pill warn";
    lockEl.textContent = "running: " + st.lock.job;
  } else {
    lockEl.className = "pill ok";
    lockEl.textContent = "lock: free";
  }
  cachedJobs = st.jobs || [];
  const activeCount = cachedJobs.filter((j) => j.state === "running" || j.state === "preflight" || j.state === "queued").length;
  document.getElementById("badge-jobs").textContent = activeCount > 0 ? activeCount + " live" : String(cachedJobs.length);
  renderJobs();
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
function collectLaunchPayload() {
  const template = document.getElementById("template").value;
  const slug = document.getElementById("slug").value.trim();
  const base = {
    template,
    runs: Number(document.getElementById("runs").value),
    max_usd: Number(document.getElementById("max_usd").value),
    timeout_min: Number(document.getElementById("timeout_min").value),
    ...(slug ? { slug } : {}),
    source: selectedSource,
    claim: document.getElementById("claim").value.trim(),
    control: document.getElementById("control").value.trim(),
    expect: document.getElementById("expect").value.trim(),
    falsified_if: document.getElementById("falsified_if").value.trim(),
    detail: document.getElementById("detail").value.trim(),
    lands_in: document.getElementById("lands_in").value.split(",").map((s) => s.trim()).filter(Boolean),
  };
  if (template === "canary-sweep") {
    return {
      ...base,
      candidate_model: document.getElementById("candidate_model").value,
      control_model: document.getElementById("control_model").value,
      canaries: [...document.querySelectorAll('input[name="canary"]:checked')].map((i) => i.value),
      data: "scripts/sweeps/run-canaries.ts",
    };
  }
  if (template === "cloud-sweep") {
    const cloudWorkers = [...document.querySelectorAll('input[name="cloud_worker"]:checked')].map((i) => i.value);
    return {
      ...base,
      script: document.getElementById("cloud_script").value,
      workers: cloudWorkers.length ? cloudWorkers : ["spain"],
      data: document.getElementById("cloud_script").value,
    };
  }
  return {
    ...base,
    ollama_model: document.getElementById("ollama_model").value,
    thinking: document.getElementById("thinking").checked,
    workers: [...document.querySelectorAll('input[name="worker"]:checked')].map((i) => i.value),
    arms: [...document.querySelectorAll('input[name="arm"]:checked')].map((i) => i.value),
    data: selectedData,
  };
}

function renderStagedBatch() {
  const btn = document.getElementById("stage-batch-btn");
  const box = document.getElementById("staged-batch-box");
  const title = document.getElementById("staged-batch-title");
  const list = document.getElementById("staged-batch-list");
  btn.textContent = "+ Add to Batch (" + stagedBatch.length + "/3)";
  btn.disabled = stagedBatch.length >= 3;
  if (!stagedBatch.length) { box.style.display = "none"; return; }
  box.style.display = "";
  title.textContent = "Staged Batch (" + stagedBatch.length + "/3)";
  list.innerHTML = stagedBatch.map((item, idx) =>
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 8px;border:1px solid var(--border);border-radius:6px">' +
    '<div><strong>#' + (idx + 1) + ' ' + esc(item.template) + '</strong> · <code>' + esc(item.script || item.ollama_model || item.candidate_model || "") + '</code> · n=' + esc(item.runs) + (item.workers ? ' · ' + esc(item.workers.join(",")) : '') + '<div style="color:var(--muted);font-size:0.78rem">' + esc((item.claim || "").slice(0, 110)) + '</div></div>' +
    '<button type="button" class="sm" onclick="removeStagedItem(' + idx + ')">Remove</button></div>'
  ).join("");
}

window.addFormToBatch = () => {
  const form = document.getElementById("launch-form");
  if (!form.reportValidity()) return;
  if (stagedBatch.length >= 3) return;
  stagedBatch.push(collectLaunchPayload());
  renderStagedBatch();
};

window.removeStagedItem = (idx) => {
  stagedBatch.splice(idx, 1);
  renderStagedBatch();
};

window.clearStagedBatch = () => {
  stagedBatch = [];
  renderStagedBatch();
};

window.launchStagedBatch = async () => {
  if (!stagedBatch.length) return;
  const out = document.getElementById("launch-out");
  out.style.display = "";
  out.textContent = "Validating & opening batch Launch PR for " + stagedBatch.length + " staged sweep(s)…";
  const res = await fetch("/api/launch-batch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items: stagedBatch }) });
  const data = await res.json();
  out.textContent = JSON.stringify(data, null, 2);
  if (res.ok) {
    stagedBatch = [];
    renderStagedBatch();
    await refreshCandidates();
  }
};

document.getElementById("launch-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const payload = collectLaunchPayload();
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

/** Summarize all `field/*` harnesses (lockfile upgrade drift, dead rules, and recent versions.jsonl entries). */
export function readStudioSummary(repoRoot: string): {
  card_count: number;
  harnesses: {
    name: string;
    upgrade: UpgradeReport | null;
    upgrade_error?: string;
    recent_versions: { id: string; ts: string; origin: string; summary: string }[];
  }[];
} {
  const fieldDir = join(repoRoot, "field");
  const harnesses: {
    name: string;
    upgrade: UpgradeReport | null;
    upgrade_error?: string;
    recent_versions: { id: string; ts: string; origin: string; summary: string }[];
  }[] = [];
  if (existsSync(fieldDir)) {
    for (const entry of readdirSync(fieldDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const hDir = join(fieldDir, entry.name);
      let upgrade: UpgradeReport | null = null;
      let upgradeError: string | undefined;
      if (existsSync(join(hDir, "harness.lock.json"))) {
        try {
          upgrade = checkHarnessUpgrade({ harnessDir: hDir, repoRoot });
        } catch (err) {
          upgradeError = err instanceof Error ? err.message : String(err);
        }
      }
      const recentVersions: { id: string; ts: string; origin: string; summary: string }[] = [];
      const vPath = join(hDir, "versions.jsonl");
      if (existsSync(vPath)) {
        const lines = readFileSync(vPath, "utf8").split(/\r?\n/).filter((l) => l.trim());
        for (const raw of lines.slice(-5).reverse()) {
          try {
            const obj = JSON.parse(raw) as Record<string, unknown>;
            recentVersions.push({
              id: String(obj.id ?? obj.version ?? "?"),
              ts: String(obj.ts ?? obj.date ?? ""),
              origin: String(obj.origin ?? "unknown"),
              summary: String(obj.what ?? obj.change ?? obj.why ?? "").slice(0, 140),
            });
          } catch {
            // skip malformed version line
          }
        }
      }
      harnesses.push({
        name: entry.name,
        upgrade,
        ...(upgradeError ? { upgrade_error: upgradeError } : {}),
        recent_versions: recentVersions,
      });
    }
  }
  return { card_count: DECISION_CARDS.length, harnesses };
}

/** Create the private Tasting Room Control HTTP server (does not call `listen`). */
export function createTastingRoomCtlServer(deps: TastingRoomCtlDeps): Server {
  const pendingLaunches = new Map<string, PendingLaunch>();
  let burrataRunning = false;
  const requestedSweeps = new Map<string, RequestedSweep>();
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
      const ctx = deps.loadPlanContext();
      sendJson(res, 200, {
        templates: SWEEP_TEMPLATES,
        cloud_scripts: ctx.cloudScripts ?? CLOUD_SWEEP_SCRIPTS,
        cloud_models: ALLOWED_CLOUD_MODELS,
        canaries: CANARY_SUITE.map((c) => ({ id: c.id, kind: c.kind, lesson: c.lesson })),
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
        : loadSweepCandidates(deps.repo, { excludeClaims, ...(deps.observatoryDir ? { observatoryDir: deps.observatoryDir } : {}) });
      const unscriptedIds = new Set(candidates.filter((c) => !c.ready).map((c) => c.id));
      for (const cid of [...requestedSweeps.keys()]) {
        if (!unscriptedIds.has(cid)) requestedSweeps.delete(cid);
      }
      sendJson(res, 200, {
        candidates,
        pendingLaunches: [...pendingLaunches.values()],
        requestedSweeps: [...requestedSweeps.values()],
      });
      return;
    }
    if (method === "GET" && url === "/api/observatory") {
      const obsDir = deps.observatoryDir ?? deps.repo;
      sendJson(res, 200, { ...readObservatorySummary(obsDir), ghRepo: deps.ghRepo ?? null });
      return;
    }
    if (method === "GET" && url === "/api/studio") {
      sendJson(res, 200, readStudioSummary(deps.repo));
      return;
    }
    if (method === "GET" && url === "/api/status") {
      const qNum = (s: { queue_id?: string; job: string }) => {
        const m = /^q-(\d+)/i.exec(s.queue_id ?? s.job);
        return m ? Number.parseInt(m[1]!, 10) : -1;
      };
      const jobs = listStatuses(deps.home)
        .sort(
          (a, b) =>
            qNum(b) - qNum(a) ||
            (b.started_at ?? b.ended_at ?? "").localeCompare(a.started_at ?? a.ended_at ?? "") ||
            b.job.localeCompare(a.job),
        )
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

    if (
      method === "POST" &&
      (url === "/api/launch" ||
        url === "/api/launch-batch" ||
        url === "/api/request-sweep" ||
        url === "/api/pending/clear" ||
        url === "/api/ops-brief/refresh" ||
        url === "/api/cabrales/refresh" ||
        url === "/api/parmigiano/refresh" ||
        url === "/api/brie/refresh" ||
        url === "/api/burrata/run" ||
        url === "/api/studio/evaluate" ||
        url === "/api/retry" ||
        url === "/api/cancel")
    ) {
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

      if (url === "/api/studio/evaluate") {
        const b = (body ?? {}) as Record<string, unknown>;
        const model = typeof b.model === "string" && b.model.trim() ? b.model.trim() : "claude-haiku-5-5";
        const situation: HarnessSituation = {
          ...(typeof b.name === "string" && b.name.trim() ? { name: b.name.trim() } : {}),
          model,
          ...(typeof b.worker_model === "string" && b.worker_model.trim() ? { worker_model: b.worker_model.trim() } : {}),
          modality: b.modality === "vision" ? "vision" : "text",
          tool_count: typeof b.tool_count === "number" && Number.isFinite(b.tool_count) ? Math.max(1, Math.round(b.tool_count)) : 12,
          max_turns: typeof b.max_turns === "number" && Number.isFinite(b.max_turns) ? Math.max(1, Math.round(b.max_turns)) : 12,
          glossary_terms: typeof b.glossary_terms === "number" && Number.isFinite(b.glossary_terms) ? Math.max(0, Math.round(b.glossary_terms)) : 30,
          trust_scope: b.trust_scope === "trusted" ? "trusted" : "untrusted",
          world_lifetime: b.world_lifetime === "external-process" ? "external-process" : "in-memory",
          has_side_effects: b.has_side_effects !== false,
        };
        const report = buildRecommendations(situation);
        const queueDrafts: Record<string, ReturnType<typeof draftQueueEnvelopeForGap>> = {};
        for (const gap of report.gaps) {
          queueDrafts[gap.card_id] = draftQueueEnvelopeForGap(report, gap.card_id);
        }
        sendJson(res, 200, { ok: true, report, queue_drafts: queueDrafts });
        return;
      }

      if (url === "/api/ops-brief/refresh") {
        if (!deps.refreshOpsBrief) {
          sendJson(res, 501, { ok: false, error: "manchego ops brief refresh not configured" });
          return;
        }
        try {
          const brief = await deps.refreshOpsBrief();
          deps.log?.("refreshed manchego ops brief");
          sendJson(res, 200, { ok: true, brief });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: (err as Error).message });
        }
        return;
      }

      if (url === "/api/cabrales/refresh") {
        if (!deps.refreshCabralesBrief) {
          sendJson(res, 501, { ok: false, error: "cabrales weekly brief refresh not configured" });
          return;
        }
        try {
          const raw = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
          const reqDays = typeof raw.days === "number" && Number.isFinite(raw.days)
            ? Math.max(1, Math.min(30, Math.round(raw.days)))
            : undefined;
          const brief = await deps.refreshCabralesBrief(reqDays);
          deps.log?.(`refreshed cabrales weekly brief${reqDays ? ` (${reqDays}d)` : ""}`);
          sendJson(res, 200, { ok: true, brief });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: (err as Error).message });
        }
        return;
      }

      if (url === "/api/parmigiano/refresh") {
        if (!deps.refreshParmigianoAudit) {
          sendJson(res, 501, { ok: false, error: "parmigiano trace audit refresh not configured" });
          return;
        }
        try {
          const report = await deps.refreshParmigianoAudit();
          deps.log?.("refreshed parmigiano failed-trace audit");
          sendJson(res, 200, { ok: true, report });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: (err as Error).message });
        }
        return;
      }

      if (url === "/api/brie/refresh") {
        if (!deps.refreshBrieAudit) {
          sendJson(res, 501, { ok: false, error: "brie receipt audit refresh not configured" });
          return;
        }
        try {
          const report = await deps.refreshBrieAudit();
          deps.log?.("refreshed brie skeptical receipt audit");
          sendJson(res, 200, { ok: true, report });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: (err as Error).message });
        }
        return;
      }

      if (url === "/api/burrata/run") {
        if (!deps.triggerBurrataRun) {
          sendJson(res, 501, { ok: false, error: "burrata portability runner not configured" });
          return;
        }
        if (burrataRunning) {
          sendJson(res, 202, { ok: true, alreadyRunning: true });
          return;
        }
        burrataRunning = true;
        deps.log?.("started burrata local-model portability run (background)");
        deps
          .triggerBurrataRun()
          .then(() => deps.log?.("completed burrata local-model portability run"))
          .catch((err) => deps.log?.(`burrata run failed: ${(err as Error).message}`))
          .finally(() => {
            burrataRunning = false;
          });
        sendJson(res, 202, { ok: true, started: true });
        return;
      }

      if (url === "/api/pending/clear") {
        pendingLaunches.clear();
        sendJson(res, 200, { ok: true, cleared: true });
        return;
      }

      if (url === "/api/request-sweep") {
        if (!deps.openSweepRequestIssue) {
          sendJson(res, 501, { ok: false, error: "sweep request issue handler is not configured" });
          return;
        }
        const raw = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
        const candidateId = typeof raw.candidateId === "string" ? raw.candidateId.trim() : "";
        const claimId = typeof raw.claimId === "string" && raw.claimId.trim() ? raw.claimId.trim() : undefined;
        const title = typeof raw.title === "string" ? raw.title.trim() : "";
        const claim = typeof raw.claim === "string" ? raw.claim.trim() : "";
        const detail = typeof raw.detail === "string" && raw.detail.trim() ? raw.detail.trim() : undefined;
        const notes = typeof raw.notes === "string" && raw.notes.trim() ? raw.notes.trim() : undefined;
        if (!SAFE_CANDIDATE_ID_RE.test(candidateId)) {
          sendJson(res, 400, { ok: false, error: `invalid candidateId "${candidateId}"` });
          return;
        }
        if (claimId !== undefined && !SAFE_CLAIM_ID_RE.test(claimId)) {
          sendJson(res, 400, { ok: false, error: `invalid claimId "${claimId}"` });
          return;
        }
        if (!title || title.length > 200 || !claim || claim.length > 1000) {
          sendJson(res, 400, { ok: false, error: "title (<=200 chars) and claim (<=1000 chars) are required" });
          return;
        }
        if ((detail && detail.length > 2000) || (notes && notes.length > 2000)) {
          sendJson(res, 400, { ok: false, error: "detail and notes must be <=2000 chars" });
          return;
        }
        const prev = requestedSweeps.get(candidateId);
        if (prev) {
          sendJson(res, 409, { ok: false, error: `Sweep PR already requested for ${candidateId}: ${prev.issueUrl}`, issueUrl: prev.issueUrl });
          return;
        }
        try {
          const reqInput: SweepRequestInput = {
            candidateId,
            ...(claimId ? { claimId } : {}),
            title,
            claim,
            ...(detail ? { detail } : {}),
            ...(notes ? { notes } : {}),
          };
          const issue = await deps.openSweepRequestIssue(reqInput);
          requestedSweeps.set(candidateId, {
            candidateId,
            ...(claimId ? { claimId } : {}),
            title,
            issueUrl: issue.issueUrl,
            ...(issue.issueNumber !== undefined ? { issueNumber: issue.issueNumber } : {}),
            requestedAt: new Date().toISOString(),
          });
          deps.log?.(`requested sweep ${candidateId} -> ${issue.issueUrl}`);
          sendJson(res, issue.existing ? 200 : 201, {
            ok: true,
            candidateId,
            ...(claimId ? { claimId } : {}),
            issueUrl: issue.issueUrl,
            ...(issue.issueNumber !== undefined ? { issueNumber: issue.issueNumber } : {}),
            ...(issue.existing ? { existing: true } : {}),
          });
        } catch (err) {
          sendJson(res, 502, { ok: false, error: (err as Error).message });
        }
        return;
      }

      const pruneAndCheckPending = (ctx: PlanContext): PendingLaunch | null => {
        const queuedClaims = new Set(ctx.derived.items.map((i) => i.opened.claim.trim()));
        for (const claim of [...pendingLaunches.keys()]) {
          if (queuedClaims.has(claim)) pendingLaunches.delete(claim);
        }
        return pendingLaunches.values().next().value ?? null;
      };
      if (url === "/api/launch") {
        const ctx = deps.loadPlanContext();
        const existingPending = pruneAndCheckPending(ctx);
        if (existingPending) {
          sendJson(res, 409, {
            ok: false,
            error: `A Launch PR is already open (${existingPending.queueId}: ${existingPending.prUrl}). Merge or close + dismiss it before opening another so docs/queue.jsonl does not collide.`,
          });
          return;
        }
        const { plan, problems } = buildLaunchPlan(body, ctx);
        if (!plan) {
          sendJson(res, 400, { ok: false, problems });
          return;
        }
        const claimKey = plan.openedEvent.claim.trim();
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

      if (url === "/api/launch-batch") {
        const items = (body as { items?: unknown })?.items;
        if (!Array.isArray(items) || items.length === 0 || items.length > 3) {
          sendJson(res, 400, { ok: false, error: "items must be an array of 1 to 3 sweep parameter objects" });
          return;
        }
        const baseCtx = deps.loadPlanContext();
        const existingPending = pruneAndCheckPending(baseCtx);
        if (existingPending) {
          sendJson(res, 409, {
            ok: false,
            error: `A Launch PR is already open (${existingPending.queueId}: ${existingPending.prUrl}). Merge or close + dismiss it before opening another.`,
          });
          return;
        }

        // Roll PlanContext forward across items so each gets sequential q-NNN IDs and obeys the 3/3 open queue limit.
        const plans: LaunchPlan[] = [];
        let rollingEvents = [...baseCtx.events];
        for (let i = 0; i < items.length; i++) {
          const rollingCtx: PlanContext = {
            ...baseCtx,
            events: rollingEvents,
            derived: deriveQueue(rollingEvents, baseCtx.today),
          };
          const { plan, problems } = buildLaunchPlan(items[i], rollingCtx);
          if (!plan) {
            sendJson(res, 400, { ok: false, itemIndex: i, problems });
            return;
          }
          plans.push(plan);
          rollingEvents = [...rollingEvents, plan.openedEvent];
        }

        try {
          const pr = deps.openBatchLaunchPr
            ? await deps.openBatchLaunchPr(plans)
            : plans.length === 1
              ? await deps.openLaunchPr(plans[0]!)
              : (() => {
                  throw new Error("batch launch handler is not configured");
                })();
          const nowIso = new Date().toISOString();
          for (const plan of plans) {
            const claimKey = plan.openedEvent.claim.trim();
            pendingLaunches.set(claimKey, {
              queueId: plan.queueId,
              claim: claimKey,
              branch: plans.length === 1 ? plan.branch : `launch-batch-${plans[0]!.queueId}-${plans[plans.length - 1]!.queueId}`,
              prUrl: pr.prUrl,
              ...(pr.prNumber !== undefined ? { prNumber: pr.prNumber } : {}),
              launchedAt: nowIso,
            });
          }
          const ids = plans.map((p) => p.queueId);
          deps.log?.(`batch-launched ${ids.join(", ")} -> ${pr.prUrl}`);
          sendJson(res, 201, {
            ok: true,
            queueIds: ids,
            jobPaths: plans.map((p) => p.jobPath),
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

/** Real Git-backed Combined Launch PR opener (1 or more sequential plans in one commit/PR). */
async function openGitBackedLaunchPr(
  repo: string,
  token: string,
  ghRepo: string,
  plans: LaunchPlan[],
): Promise<{ prUrl: string; prNumber: number }> {
  if (plans.length === 0) throw new Error("at least one launch plan is required");
  const single = plans.length === 1 ? plans[0]! : null;
  const branch = single ? single.branch : `launch-batch-${plans[0]!.queueId}-${plans[plans.length - 1]!.queueId}`;
  const prTitle = single
    ? single.prTitle
    : `${plans[0]!.queueId}..${plans[plans.length - 1]!.queueId}: batch launch ${plans.length} sweeps`;
  const prBody = single
    ? single.prBody
    : [
        `Batch Combined Launch PR generated by Tasting Room Control (${plans.length} sequential sweeps; \`rioja\` runs them back-to-back after merge).`,
        "",
        ...plans.flatMap((p) => [`---`, `### \`${p.queueId}\` (\`${p.jobPath}\`)`, p.prBody, ""]),
      ].join("\n");

  git(repo, ["fetch", "--quiet", "origin", "master"]);
  const wt = mkdtempSync(join(tmpdir(), `tasting-ctl-${plans[0]!.queueId}-`));
  try {
    git(repo, ["worktree", "add", "-B", branch, wt, "origin/master"]);
    for (const plan of plans) writeLaunchPlan(wt, plan);
    git(wt, ["add", "docs/queue.jsonl", ...plans.map((p) => p.jobPath)]);
    git(wt, ["-c", "user.name=tasting-room-ctl", "-c", "user.email=tasting-room-ctl@users.noreply.github.com", "commit", "-m", prTitle]);
    const cleanUrl = `https://github.com/${ghRepo}.git`;
    try {
      execFileSync("git", ["-C", wt, "push", cleanUrl, `HEAD:refs/heads/${branch}`], {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        env: gitAuthEnv(token, process.env),
      });
    } catch (err) {
      throw new Error(redactSecrets(err instanceof Error ? err.message : String(err)));
    }

    const res = await fetch(`https://api.github.com/repos/${ghRepo}/pulls`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "harness-lab-tasting-room-ctl",
      },
      body: JSON.stringify({
        title: prTitle,
        head: branch,
        base: "master",
        body: prBody,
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

async function openGitHubSweepRequestIssue(
  token: string,
  ghRepo: string,
  req: SweepRequestInput,
): Promise<{ issueUrl: string; issueNumber: number; existing?: boolean }> {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
    "user-agent": "harness-lab-tasting-room-ctl",
  };
  // Deduplicate against already-open `author-sweep` issues for this candidate/claim.
  const listRes = await fetch(
    `https://api.github.com/repos/${ghRepo}/issues?state=open&labels=author-sweep&per_page=50`,
    { headers },
  );
  if (listRes.ok) {
    const openIssues = (await listRes.json()) as { html_url: string; number: number; title?: string; body?: string }[];
    const match = openIssues.find((iss) => {
      const hay = `${iss.title ?? ""}\n${iss.body ?? ""}`;
      return hay.includes(`candidate_id: ${req.candidateId}`) || (req.claimId ? hay.includes(`claim_id: ${req.claimId}`) : false);
    });
    if (match) {
      return { issueUrl: match.html_url, issueNumber: match.number, existing: true };
    }
  }

  const issueTitle = req.claimId
    ? `author-sweep: ${req.claimId} — ${req.title.slice(0, 120)}`
    : `author-sweep: ${req.title.slice(0, 120)}`;
  const bodyLines = [
    "Requested from Private Tasting Room Control for automated sweep authoring (`.agents/skills/author-sweep/SKILL.md`).",
    "",
    `- \`candidate_id: ${req.candidateId}\``,
    ...(req.claimId ? [`- \`claim_id: ${req.claimId}\``] : []),
    "",
    "## Claim",
    req.claim,
    ...(req.detail ? ["", "## Context", req.detail] : []),
    ...(req.notes ? ["", "## Notes / Constraints", req.notes] : []),
    "",
    "## Expected Deliverable",
    "- New sweep script in `scripts/sweeps/compare-<slug>.ts` + offline fake-model tests (`*.test.ts`).",
    `- Register in \`docs/cloud-sweep-scripts.json\` with \`claims: [${req.claimId ? `"${req.claimId}"` : "..."}]\` (auto-loaded from \`origin/master\` by Private Tasting Room without restart).`,
    "- Fresh-context skeptical review + Draft PR (auto-closes this issue on merge).",
  ];

  const createRes = await fetch(`https://api.github.com/repos/${ghRepo}/issues`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      title: issueTitle,
      body: bodyLines.join("\n"),
      labels: ["author-sweep"],
    }),
  });
  if (!createRes.ok) {
    throw new Error(`GitHub issue create failed (HTTP ${createRes.status}): ${await createRes.text()}`);
  }
  const created = (await createRes.json()) as { html_url: string; number: number };
  return { issueUrl: created.html_url, issueNumber: created.number };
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
    loadPlanContext: () => {
      try {
        git(repo, ["fetch", "--quiet", "origin", "master"]);
      } catch {
        // Offline or non-origin repo; fall back to existing origin/master ref or disk.
      }
      return loadPlanContextFromRef(repo, "origin/master");
    },
    loadCandidates: (excludeClaims) => loadSweepCandidates(repo, { excludeClaims }),
    repoFileExists,
    openLaunchPr: async (plan) => {
      if (!token || !ghRepo) {
        throw new Error("TASTING_ROOM_CTL_GITHUB_TOKEN and RIOJA_GITHUB_REPO are required to open Launch PRs");
      }
      return openGitBackedLaunchPr(repo, token, ghRepo, [plan]);
    },
    openBatchLaunchPr: async (plans) => {
      if (!token || !ghRepo) {
        throw new Error("TASTING_ROOM_CTL_GITHUB_TOKEN and RIOJA_GITHUB_REPO are required to open Launch PRs");
      }
      return openGitBackedLaunchPr(repo, token, ghRepo, plans);
    },
    openSweepRequestIssue: async (req) => {
      if (!token || !ghRepo) {
        throw new Error("TASTING_ROOM_CTL_GITHUB_TOKEN and RIOJA_GITHUB_REPO are required to request Sweep PRs");
      }
      return openGitHubSweepRequestIssue(token, ghRepo, req);
    },
    refreshOpsBrief: async () => (await runManchego({ workDir: observatoryDir })).brief,
    refreshCabralesBrief: async (windowDays?: number) =>
      (await runCabrales({ workDir: observatoryDir, repoDir: repo, ...(windowDays !== undefined ? { windowDays } : {}) })).brief,
    refreshParmigianoAudit: async () =>
      (await runParmigiano({
        tracesRoot: process.env.RIOJA_TRACES?.trim() || "/srv/traces",
        workDir: observatoryDir,
      })).report,
    refreshBrieAudit: async () =>
      (await runBrie({
        workDir: observatoryDir,
        repoDir: repo,
      })).report,
    triggerBurrataRun: async () =>
      (await runBurrata({
        workDir: observatoryDir,
        repoDir: repo,
        runs: 2,
      })).matrix,
    retryJob: (job) => retry(riojaDeps, job),
    cancelJob: (job) => cancel(riojaDeps, job),
    log,
  });

  server.listen(port, bind, () => {
    const addr = server.address() as AddressInfo;
    console.log(`tasting-room-ctl listening on http://${addr.address}:${addr.port} (home=${home}, repo=${repo}, gh=${token ? "on" : "off"})`);
  });
}
