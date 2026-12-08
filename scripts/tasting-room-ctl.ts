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
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancel, retry } from "./rioja/core.ts";
import { loadSweepCandidates, type SweepCandidate } from "./rioja/candidates.ts";
import { repoFromRemote } from "./rioja/github.ts";
import { listStatuses, readLock } from "./rioja/store.ts";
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
const MAX_BODY_BYTES = 32 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

export type TastingRoomCtlDeps = {
  home: string;
  repo: string;
  allowedOrigin?: string;
  loadPlanContext: () => PlanContext;
  loadCandidates?: () => SweepCandidate[];
  openLaunchPr: (plan: LaunchPlan) => Promise<{ prUrl: string; prNumber?: number }>;
  retryJob: (job: string) => Promise<string>;
  cancelJob: (job: string) => Promise<string>;
  log?: (msg: string) => void;
};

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
    <h2>Active / Recent rioja Jobs (Retry / Cancel)</h2>
    <div id="jobs">loading…</div>
  </section>
</main>
<script>
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
let loadedCandidates = [];
let selectedSource = { kind: "field", ref: "customer-ops" };
let selectedData = "field/customer-ops/compare-mixed-models.ts";
async function init() {
  const [tpl, cands] = await Promise.all([
    fetch("/api/templates").then((r) => r.json()),
    fetch("/api/candidates").then((r) => r.json()),
  ]);
  document.getElementById("ollama_model").innerHTML = tpl.models.map((m) => '<option value="' + esc(m) + '">' + esc(m) + '</option>').join("");
  document.getElementById("workers").innerHTML = tpl.workers.map((w) => '<label><input type="checkbox" name="worker" value="' + esc(w) + '" checked /> ' + esc(w) + '</label>').join("");
  document.getElementById("arms").innerHTML = tpl.arms.map((a) => '<label><input type="checkbox" name="arm" value="' + esc(a) + '" /> ' + esc(a) + '</label>').join("");
  loadedCandidates = cands.candidates || [];
  renderCandidates();
  await refreshJobs();
}
function renderCandidates() {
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
  el.innerHTML = '<table><thead><tr><th>Job</th><th>State</th><th>Attempt</th><th>Actions</th></tr></thead><tbody>' +
    st.jobs.map((j) => '<tr><td><code>' + esc(j.job) + '</code></td><td>' + esc(j.state) + '</td><td>' + j.attempt + '</td><td>' +
      (j.state === "failed" || j.state === "cancelled" ? '<button onclick="act(\\'retry\\',\\'' + esc(j.job) + '\\')">Retry</button> ' : '') +
      (j.state === "queued" || j.state === "preflight" || j.state === "running" ? '<button class="danger" onclick="act(\\'cancel\\',\\'' + esc(j.job) + '\\')">Cancel</button>' : '') +
      '</td></tr>').join("") + '</tbody></table>';
}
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
  out.textContent = JSON.stringify(await res.json(), null, 2);
});
init();
</script>
</body>
</html>
`;

/** Create the private Tasting Room Control HTTP server (does not call `listen`). */
export function createTastingRoomCtlServer(deps: TastingRoomCtlDeps): Server {
  const sendJson = (res: import("node:http").ServerResponse, code: number, data: unknown) => {
    res.writeHead(code, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" });
    res.end(`${JSON.stringify(data)}\n`);
  };

  return createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = (req.url ?? "/").split("?")[0]!;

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
      const candidates = deps.loadCandidates ? deps.loadCandidates() : loadSweepCandidates(deps.repo);
      sendJson(res, 200, { candidates });
      return;
    }
    if (method === "GET" && url === "/api/status") {
      sendJson(res, 200, {
        lock: readLock(deps.home),
        jobs: listStatuses(deps.home),
      });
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
        try {
          const pr = await deps.openLaunchPr(plan);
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
  const allowedOrigin = process.env.TASTING_ROOM_CTL_ORIGIN?.trim() || undefined;
  const token = process.env.TASTING_ROOM_CTL_GITHUB_TOKEN?.trim() || undefined;
  const ghRepo = process.env.RIOJA_GITHUB_REPO ?? repoFromRemote(git(repo, ["remote", "get-url", "origin"])) ?? undefined;
  const riojaDeps = realDeps();
  const log = (msg: string) => console.log(`${new Date().toISOString()} tasting-room-ctl: ${msg}`);

  const server = createTastingRoomCtlServer({
    home,
    repo,
    ...(allowedOrigin ? { allowedOrigin } : {}),
    loadPlanContext: () => loadPlanContextFromDisk(repo),
    loadCandidates: () => loadSweepCandidates(repo),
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
