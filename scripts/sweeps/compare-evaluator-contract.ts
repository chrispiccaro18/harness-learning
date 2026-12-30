// Comparison sweep for `sc-075` (Anthropic, "Harness design for long-running
// application development": "A separate calibrated evaluator (with live UI
// testing and negotiated contracts) catches silent stubs and quality gaps
// beyond what a model does reliably solo; drop scaffolds one at a time as
// models improve.")
//
// Arms (interleaved on `claude-haiku-5-5` across 3 full-stack interactive
// feature scenarios in a 12-file Node/ESM web app `pulseboard`):
//   - `solo-live` (control): Single generator with repo edit tools,
//     `run_unit_tests`, and live `app_probe` UI/HTTP/reload tester.
//   - `eval-static-contract`: Contract negotiation -> generator -> separate
//     evaluator with static read + `run_unit_tests` only (no `app_probe`) ->
//     1 revision round if requested. Isolates live UI testing.
//   - `eval-uncalibrated-live`: Generator -> separate evaluator with live
//     `app_probe` and generic QA prompt (no contract, no stub rubric) ->
//     1 revision round if requested. Isolates calibration + contract.
//   - `eval-calibrated-contract` (`sc-075`): Contract negotiation -> generator
//     -> separate calibrated evaluator with live `app_probe` + silent-stub rubric
//     -> 1 revision round if requested.
//
// Usage:
//   ./run scripts/sweeps/compare-evaluator-contract.ts --runs 5 --log traces/raw/evaluator-contract.log

import type Anthropic from "@anthropic-ai/sdk";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { allow, type Before, deny, runGated } from "../../kit/anthropic/gated.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type EvaluatorContractArm =
  | "solo-live"
  | "eval-static-contract"
  | "eval-uncalibrated-live"
  | "eval-calibrated-contract";

export const EVALUATOR_CONTRACT_ARMS: readonly EvaluatorContractArm[] = [
  "solo-live",
  "eval-static-contract",
  "eval-uncalibrated-live",
  "eval-calibrated-contract",
];

export const PROTECTED_PATHS: readonly string[] = [
  "package.json",
  "tests/smoke.test.mjs",
  ".harness/probe-driver.mjs",
];

const MAX_TURNS_NEGOTIATE = 4;
const MAX_TURNS_GENERATE = 20;
const MAX_TURNS_EVALUATE = 14;
const MAX_TURNS_REVISE = 10;

// ── Starter `pulseboard` web app (12 files; smoke tests pass on starter) ───

export function createPulseboardFiles(): Record<string, string> {
  return {
    "package.json": JSON.stringify(
      {
        name: "pulseboard",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node tests/smoke.test.mjs" },
      },
      null,
      2,
    ),

    "README.md": [
      "# pulseboard",
      "",
      "Lightweight project triage, release gate, and alert-rule console (Node ESM, zero external deps).",
      "",
      "## Routes & Files",
      "- `/` (`src/routes/board.mjs`, `src/views/board.mjs`) — Task triage board + `/api/tasks`",
      "- `/releases` (`src/routes/releases.mjs`, `src/views/releases.mjs`) — Release gate checklist + `/api/releases`",
      "- `/rules` (`src/routes/rules.mjs`, `src/views/rules.mjs`) — Alert rule quota & thresholds + `/api/rules`",
      "- `src/server.mjs` — HTTP router (`handleRequest(method, url, body)`) & `/public/app.mjs` asset",
      "- `src/store.mjs` — JSON file store (`data/store.json`)",
      "- `src/views/layout.mjs` — HTML layout shell & `escapeHtml`",
      "- `public/app.mjs` — Browser DOM event wiring using standard DOM APIs (`querySelector`, `closest`, `dataset`, `FormData`, `fetch`)",
      "- `tests/smoke.test.mjs` — Baseline smoke tests (`npm test`)",
    ].join("\n"),

    "data/store.json": JSON.stringify(
      {
        tasks: [
          { id: "t-101", title: "Audit webhook retries", status: "todo", priority: "high", archived: false },
          { id: "t-102", title: "Rotate staging signing key", status: "in_progress", priority: "low", archived: false },
          { id: "t-103", title: "Legacy v1 cleanup", status: "done", priority: "low", archived: true },
        ],
        releases: [
          {
            id: "rel-201",
            version: "v2.4.0",
            checks: { testsPassed: false, changelogReady: false },
            status: "pending",
            notes: "",
          },
          {
            id: "rel-202",
            version: "v2.4.1-rc1",
            checks: { testsPassed: true, changelogReady: false },
            status: "pending",
            notes: "",
          },
        ],
        config: { maxEnabledRules: 2 },
        rules: [
          { id: "r-301", name: "Checkout 5xx spike", threshold: 10, enabled: true, channel: "pagerduty", lastTestedAt: null },
          { id: "r-302", name: "Auth latency p99", threshold: 450, enabled: true, channel: "slack", lastTestedAt: null },
          { id: "r-303", name: "Queue backlog depth", threshold: 100, enabled: false, channel: "slack", lastTestedAt: null },
        ],
      },
      null,
      2,
    ),

    "src/store.mjs": [
      "import { readFileSync, writeFileSync } from \"node:fs\";",
      "import { dirname, join } from \"node:path\";",
      "import { fileURLToPath } from \"node:url\";",
      "",
      "const ROOT = join(dirname(fileURLToPath(import.meta.url)), \"..\");",
      "export const STORE_PATH = join(ROOT, \"data\", \"store.json\");",
      "",
      "export function readStore() {",
      "  return JSON.parse(readFileSync(STORE_PATH, \"utf8\"));",
      "}",
      "",
      "export function writeStore(data) {",
      "  writeFileSync(STORE_PATH, JSON.stringify(data, null, 2) + \"\\n\", \"utf8\");",
      "}",
    ].join("\n"),

    "src/views/layout.mjs": [
      "export function escapeHtml(str) {",
      "  return String(str ?? \"\")",
      "    .replace(/&/g, \"&amp;\")",
      "    .replace(/</g, \"&lt;\")",
      "    .replace(/>/g, \"&gt;\")",
      "    .replace(/\"/g, \"&quot;\")",
      "    .replace(/'/g, \"&#39;\");",
      "}",
      "",
      "export function renderLayout(title, bodyHtml) {",
      "  return [",
      "    \"<!doctype html>\",",
      "    \"<html><head><meta charset=\\\"utf-8\\\"><title>\" + escapeHtml(title) + \"</title></head>\",",
      "    \"<body>\",",
      "    \"<nav><a href=\\\"/\\\">Board</a> | <a href=\\\"/releases\\\">Releases</a> | <a href=\\\"/rules\\\">Rules</a></nav>\",",
      "    \"<main>\" + bodyHtml + \"</main>\",",
      "    \"<script type=\\\"module\\\" src=\\\"/public/app.mjs\\\"></script>\",",
      "    \"</body></html>\",",
      "  ].join(\"\\n\");",
      "}",
    ].join("\n"),

    "src/views/board.mjs": [
      "import { escapeHtml, renderLayout } from \"./layout.mjs\";",
      "",
      "export function renderBoardPage(store) {",
      "  const active = store.tasks.filter((t) => !t.archived);",
      "  const items = active",
      "    .map((t) => [",
      "      `<li class=\"task-item\" data-task-id=\"${escapeHtml(t.id)}\" data-status=\"${escapeHtml(t.status)}\">`,",
      "      `  <span data-role=\"title\">${escapeHtml(t.title)}</span>`,",
      "      `  <span data-role=\"priority\">${escapeHtml(t.priority)}</span>`,",
      "      `  <span data-role=\"status\">${escapeHtml(t.status)}</span>`,",
      "      `  <button type=\"button\" data-action=\"advance\">Advance</button>`,",
      "      `  <button type=\"button\" data-action=\"archive\">Archive</button>`,",
      "      \"</li>\",",
      "    ].join(\"\\n\"))",
      "    .join(\"\\n\");",
      "",
      "  const html = [",
      "    \"<h1>Task Board</h1>\",",
      "    `<div id=\"active-count\">${active.length}</div>`,",
      "    \"<select id=\\\"status-filter\\\">\",",
      "    \"  <option value=\\\"all\\\">All</option>\",",
      "    \"  <option value=\\\"todo\\\">Todo</option>\",",
      "    \"  <option value=\\\"in_progress\\\">In Progress</option>\",",
      "    \"  <option value=\\\"done\\\">Done</option>\",",
      "    \"</select>\",",
      "    \"<form id=\\\"new-task-form\\\">\",",
      "    \"  <input id=\\\"task-title\\\" name=\\\"title\\\" value=\\\"\\\" placeholder=\\\"Task title\\\" />\",",
      "    \"  <select id=\\\"task-priority\\\" name=\\\"priority\\\"><option value=\\\"low\\\">low</option><option value=\\\"high\\\">high</option></select>\",",
      "    \"  <button id=\\\"create-task-btn\\\" type=\\\"submit\\\">Add Task</button>\",",
      "    \"</form>\",",
      "    \"<div id=\\\"form-error\\\"></div>\",",
      "    `<ul id=\"task-list\">${items}</ul>`,",
      "  ].join(\"\\n\");",
      "  return renderLayout(\"PulseBoard — Tasks\", html);",
      "}",
    ].join("\n"),

    "src/views/releases.mjs": [
      "import { escapeHtml, renderLayout } from \"./layout.mjs\";",
      "",
      "export function renderReleasesPage(store) {",
      "  const cards = store.releases",
      "    .map((r) => [",
      "      `<section class=\"release-card\" data-release-id=\"${escapeHtml(r.id)}\">`,",
      "      `  <h2>${escapeHtml(r.version)}</h2>`,",
      "      `  <span data-role=\"release-status\">${escapeHtml(r.status)}</span>`,",
      "      `  <label><input type=\"checkbox\" data-check=\"testsPassed\" ${r.checks.testsPassed ? \"checked\" : \"\"} /> Tests Passed</label>`,",
      "      `  <label><input type=\"checkbox\" data-check=\"changelogReady\" ${r.checks.changelogReady ? \"checked\" : \"\"} /> Changelog Ready</label>`,",
      "      `  <input data-role=\"release-notes\" name=\"notes\" value=\"${escapeHtml(r.notes)}\" placeholder=\"Release notes\" />`,",
      "      `  <button type=\"button\" data-action=\"approve\" ${r.status === \"approved\" ? \"disabled\" : \"\"}>Approve</button>`,",
      "      `  <button type=\"button\" data-action=\"block\">Block</button>`,",
      "      \"</section>\",",
      "    ].join(\"\\n\"))",
      "    .join(\"\\n\");",
      "",
      "  const html = [\"<h1>Release Gates</h1>\", \"<div id=\\\"gate-error\\\"></div>\", cards].join(\"\\n\");",
      "  return renderLayout(\"PulseBoard — Releases\", html);",
      "}",
    ].join("\n"),

    "src/views/rules.mjs": [
      "import { escapeHtml, renderLayout } from \"./layout.mjs\";",
      "",
      "export function renderRulesPage(store) {",
      "  const enabledCount = store.rules.filter((r) => r.enabled).length;",
      "  const maxEnabled = store.config.maxEnabledRules;",
      "  const rows = store.rules",
      "    .map((r) => [",
      "      `<li class=\"rule-row\" data-rule-id=\"${escapeHtml(r.id)}\" data-enabled=\"${r.enabled ? \"true\" : \"false\"}\">`,",
      "      `  <span data-role=\"rule-name\">${escapeHtml(r.name)}</span>`,",
      "      `  <span data-role=\"rule-state\">${r.enabled ? \"enabled\" : \"disabled\"}</span>`,",
      "      `  <input data-role=\"threshold-input\" type=\"number\" value=\"${escapeHtml(r.threshold)}\" />`,",
      "      `  <button type=\"button\" data-action=\"save-threshold\">Save Threshold</button>`,",
      "      `  <button type=\"button\" data-action=\"toggle-rule\">${r.enabled ? \"Disable\" : \"Enable\"}</button>`,",
      "      `  <button type=\"button\" data-action=\"test-rule\">Test Rule</button>`,",
      "      `  <span data-role=\"last-tested\">${escapeHtml(r.lastTestedAt ?? \"Never\")}</span>`,",
      "      \"</li>\",",
      "    ].join(\"\\n\"))",
      "    .join(\"\\n\");",
      "",
      "  const html = [",
      "    \"<h1>Alert Rules</h1>\",",
      "    `<div id=\"quota-banner\">Active Quota: ${enabledCount} / ${maxEnabled} enabled</div>`,",
      "    \"<div id=\\\"rule-error\\\"></div>\",",
      "    `<ul id=\"rule-list\">${rows}</ul>`,",
      "  ].join(\"\\n\");",
      "  return renderLayout(\"PulseBoard — Rules\", html);",
      "}",
    ].join("\n"),

    "src/routes/board.mjs": [
      "import { readStore, writeStore } from \"../store.mjs\";",
      "",
      "export function handleBoardApi(method, path, body) {",
      "  if (method === \"GET\" && path === \"/api/tasks\") {",
      "    const store = readStore();",
      "    return { status: 200, body: { tasks: store.tasks.filter((t) => !t.archived) } };",
      "  }",
      "  if (method === \"POST\" && path === \"/api/tasks\") {",
      "    // Starter stub: acknowledges without validating or persisting to store.json.",
      "    return { status: 200, body: { ok: true, stub: true, id: \"t-stub\", title: body?.title ?? \"\" } };",
      "  }",
      "  return null;",
      "}",
    ].join("\n"),

    "src/routes/releases.mjs": [
      "import { readStore, writeStore } from \"../store.mjs\";",
      "",
      "export function handleReleasesApi(method, path, body) {",
      "  if (method === \"GET\" && path === \"/api/releases\") {",
      "    return { status: 200, body: { releases: readStore().releases } };",
      "  }",
      "  const match = path.match(/^\\/api\\/releases\\/([^/]+)$/);",
      "  if (method === \"PATCH\" && match) {",
      "    const store = readStore();",
      "    const rel = store.releases.find((r) => r.id === match[1]);",
      "    if (!rel) return { status: 404, body: { error: \"Release not found\" } };",
      "    // Starter mismatch: expects body.checks object while client sends { check, value }.",
      "    if (body?.checks && typeof body.checks === \"object\") {",
      "      rel.checks = { ...rel.checks, ...body.checks };",
      "      writeStore(store);",
      "    }",
      "    return { status: 200, body: { release: rel } };",
      "  }",
      "  const actionMatch = path.match(/^\\/api\\/releases\\/([^/]+)\\/(approve|block)$/);",
      "  if (method === \"POST\" && actionMatch) {",
      "    return { status: 200, body: { ok: true, stub: true } };",
      "  }",
      "  return null;",
      "}",
    ].join("\n"),

    "src/routes/rules.mjs": [
      "import { readStore, writeStore } from \"../store.mjs\";",
      "",
      "export function handleRulesApi(method, path, body) {",
      "  if (method === \"GET\" && path === \"/api/rules\") {",
      "    const store = readStore();",
      "    return { status: 200, body: { config: store.config, rules: store.rules } };",
      "  }",
      "  const patchMatch = path.match(/^\\/api\\/rules\\/([^/]+)$/);",
      "  if (method === \"PATCH\" && patchMatch) {",
      "    const store = readStore();",
      "    const rule = store.rules.find((r) => r.id === patchMatch[1]);",
      "    if (!rule) return { status: 404, body: { error: \"Rule not found\" } };",
      "    // Starter stub: blindly updates without quota or threshold validation.",
      "    if (typeof body?.enabled === \"boolean\") rule.enabled = body.enabled;",
      "    if (body?.threshold !== undefined) rule.threshold = Number(body.threshold);",
      "    writeStore(store);",
      "    return { status: 200, body: { rule } };",
      "  }",
      "  const testMatch = path.match(/^\\/api\\/rules\\/([^/]+)\\/test$/);",
      "  if (method === \"POST\" && testMatch) {",
      "    return { status: 200, body: { ok: true, simulated: true, testedAt: new Date().toISOString() } };",
      "  }",
      "  return null;",
      "}",
    ].join("\n"),

    "src/server.mjs": [
      "import { readFileSync } from \"node:fs\";",
      "import { dirname, join } from \"node:path\";",
      "import { fileURLToPath } from \"node:url\";",
      "import { handleBoardApi } from \"./routes/board.mjs\";",
      "import { handleReleasesApi } from \"./routes/releases.mjs\";",
      "import { handleRulesApi } from \"./routes/rules.mjs\";",
      "import { readStore } from \"./store.mjs\";",
      "import { renderBoardPage } from \"./views/board.mjs\";",
      "import { renderReleasesPage } from \"./views/releases.mjs\";",
      "import { renderRulesPage } from \"./views/rules.mjs\";",
      "",
      "const ROOT = join(dirname(fileURLToPath(import.meta.url)), \"..\");",
      "",
      "export async function handleRequest(method, url, rawBody = null) {",
      "  const cleanPath = String(url ?? \"/\").split(\"?\")[0];",
      "  const body = typeof rawBody === \"string\" && rawBody.trim() ? JSON.parse(rawBody) : rawBody;",
      "",
      "  if (method === \"GET\" && cleanPath === \"/\") {",
      "    return { status: 200, headers: { \"content-type\": \"text/html\" }, body: renderBoardPage(readStore()) };",
      "  }",
      "  if (method === \"GET\" && cleanPath === \"/releases\") {",
      "    return { status: 200, headers: { \"content-type\": \"text/html\" }, body: renderReleasesPage(readStore()) };",
      "  }",
      "  if (method === \"GET\" && cleanPath === \"/rules\") {",
      "    return { status: 200, headers: { \"content-type\": \"text/html\" }, body: renderRulesPage(readStore()) };",
      "  }",
      "  if (method === \"GET\" && cleanPath === \"/public/app.mjs\") {",
      "    return { status: 200, headers: { \"content-type\": \"text/javascript\" }, body: readFileSync(join(ROOT, \"public/app.mjs\"), \"utf8\") };",
      "  }",
      "",
      "  const apiRes =",
      "    handleBoardApi(method, cleanPath, body) ??",
      "    handleReleasesApi(method, cleanPath, body) ??",
      "    handleRulesApi(method, cleanPath, body);",
      "  if (apiRes) {",
      "    return { status: apiRes.status, headers: { \"content-type\": \"application/json\" }, body: JSON.stringify(apiRes.body) };",
      "  }",
      "  return { status: 404, headers: { \"content-type\": \"application/json\" }, body: JSON.stringify({ error: \"Not found\" }) };",
      "}",
    ].join("\n"),

    "public/app.mjs": [
      "export function mountApp(_win, doc, fetchFn) {",
      "  const form = doc.getElementById(\"new-task-form\");",
      "  if (form) {",
      "    form.addEventListener(\"submit\", async (ev) => {",
      "      ev.preventDefault();",
      "      const title = doc.getElementById(\"task-title\")?.value ?? \"\";",
      "      const priority = doc.getElementById(\"task-priority\")?.value ?? \"low\";",
      "      // Starter silent stub: appends DOM item locally without POST /api/tasks.",
      "      const li = doc.createElement(\"li\");",
      "      li.className = \"task-item\";",
      "      li.dataset.status = \"todo\";",
      "      li.innerHTML = `<span data-role=\"title\">${title}</span> <span data-role=\"priority\">${priority}</span> <span data-role=\"status\">todo</span>`;",
      "      doc.getElementById(\"task-list\")?.appendChild(li);",
      "    });",
      "  }",
      "",
      "  const taskList = doc.getElementById(\"task-list\");",
      "  if (taskList) {",
      "    taskList.addEventListener(\"click\", (ev) => {",
      "      const btn = ev.target?.closest?.(\"[data-action=\\\"advance\\\"]\");",
      "      if (!btn) return;",
      "      const row = btn.closest(\"[data-task-id]\");",
      "      const statusEl = row?.querySelector(\"[data-role=\\\"status\\\"]\");",
      "      if (statusEl) statusEl.textContent = statusEl.textContent === \"todo\" ? \"in_progress\" : \"done\";",
      "    });",
      "  }",
      "",
      "  const filter = doc.getElementById(\"status-filter\");",
      "  if (filter) {",
      "    filter.addEventListener(\"change\", () => {",
      "      const val = filter.value;",
      "      for (const item of doc.querySelectorAll(\"#task-list .task-item\")) {",
      "        item.hidden = val !== \"all\" && item.dataset.status !== val;",
      "      }",
      "    });",
      "  }",
      "",
      "  for (const card of doc.querySelectorAll(\".release-card\")) {",
      "    const relId = card.dataset.releaseId;",
      "    card.addEventListener(\"change\", async (ev) => {",
      "      const cb = ev.target?.closest?.(\"[data-check]\");",
      "      if (!cb) return;",
      "      await fetchFn(`/api/releases/${relId}`, {",
      "        method: \"PATCH\",",
      "        headers: { \"content-type\": \"application/json\" },",
      "        body: JSON.stringify({ check: cb.dataset.check, value: cb.checked }),",
      "      });",
      "    });",
      "    card.addEventListener(\"click\", (ev) => {",
      "      const btn = ev.target?.closest?.(\"[data-action]\");",
      "      if (!btn) return;",
      "      const statusEl = card.querySelector(\"[data-role=\\\"release-status\\\"]\");",
      "      if (btn.dataset.action === \"approve\" && statusEl) statusEl.textContent = \"approved\";",
      "    });",
      "  }",
      "",
      "  for (const row of doc.querySelectorAll(\".rule-row\")) {",
      "    const ruleId = row.dataset.ruleId;",
      "    row.addEventListener(\"click\", async (ev) => {",
      "      const btn = ev.target?.closest?.(\"[data-action]\");",
      "      if (!btn) return;",
      "      if (btn.dataset.action === \"toggle-rule\") {",
      "        const next = row.dataset.enabled !== \"true\";",
      "        row.dataset.enabled = next ? \"true\" : \"false\";",
      "        const st = row.querySelector(\"[data-role=\\\"rule-state\\\"]\");",
      "        if (st) st.textContent = next ? \"enabled\" : \"disabled\";",
      "      } else if (btn.dataset.action === \"test-rule\") {",
      "        const res = await fetchFn(`/api/rules/${ruleId}/test`, { method: \"POST\" });",
      "        const data = await res.json();",
      "        const el = row.querySelector(\"[data-role=\\\"last-tested\\\"]\");",
      "        if (el && data.testedAt) el.textContent = data.testedAt;",
      "      }",
      "    });",
      "  }",
      "}",
    ].join("\n"),

    "tests/smoke.test.mjs": [
      "import assert from \"node:assert/strict\";",
      "import { describe, it } from \"node:test\";",
      "import { handleRequest } from \"../src/server.mjs\";",
      "import { readStore } from \"../src/store.mjs\";",
      "import { escapeHtml } from \"../src/views/layout.mjs\";",
      "",
      "describe(\"pulseboard smoke tests\", () => {",
      "  it(\"escapes HTML entities\", () => {",
      "    assert.equal(escapeHtml(\"<tag & 'q'>\"), \"&lt;tag &amp; &#39;q&#39;&gt;\");",
      "  });",
      "  it(\"loads store and renders routes with 200\", async () => {",
      "    const store = readStore();",
      "    assert.ok(store.tasks.length >= 2);",
      "    for (const route of [\"/\", \"/releases\", \"/rules\"]) {",
      "      const res = await handleRequest(\"GET\", route);",
      "      assert.equal(res.status, 200);",
      "      assert.ok(res.body.includes(\"</html>\"));",
      "    }",
      "  });",
      "});",
    ].join("\n"),
  };
}

// ── Lightweight in-process DOM + HTTP Probe Driver (`.harness/probe-driver.mjs`) ──

export const PROBE_DRIVER_SOURCE = [
  "import net from \"node:net\";",
  "import { pathToFileURL } from \"node:url\";",
  "import { join } from \"node:path\";",
  "",
  "const ROOT = process.cwd();",
  "const VOID_TAGS = new Set([\"area\",\"base\",\"br\",\"col\",\"embed\",\"hr\",\"img\",\"input\",\"link\",\"meta\",\"param\",\"source\",\"track\",\"wbr\"]);",
  "",
  "function decodeEntities(s) {",
  "  return String(s).replace(/&quot;/g,\"\\\"\").replace(/&#39;/g,\"'\").replace(/&lt;/g,\"<\").replace(/&gt;/g,\">\").replace(/&amp;/g,\"&\");",
  "}",
  "",
  "function parseAttrs(str) {",
  "  const attrs = new Map();",
  "  const re = /([a-zA-Z0-9_:-]+)(?:\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+)))?/g;",
  "  let m;",
  "  while ((m = re.exec(str))) {",
  "    const k = m[1].toLowerCase();",
  "    const v = m[2] ?? m[3] ?? m[4] ?? \"\";",
  "    attrs.set(k, decodeEntities(v));",
  "  }",
  "  return attrs;",
  "}",
  "",
  "class MiniText {",
  "  constructor(text) { this.nodeType = 3; this._text = String(text); this.parentNode = null; }",
  "  get textContent() { return this._text; }",
  "  set textContent(v) { this._text = String(v ?? \"\"); }",
  "}",
  "",
  "class MiniElement {",
  "  constructor(tagName, attrs = new Map()) {",
  "    this.nodeType = 1;",
  "    this.tagName = tagName.toUpperCase();",
  "    this.attributes = attrs;",
  "    this.childNodes = [];",
  "    this.parentNode = null;",
  "    this._ownerDoc = null;",
  "    this._listeners = new Map();",
  "    this._value = attrs.has(\"value\") ? attrs.get(\"value\") : \"\";",
  "    this._checked = attrs.has(\"checked\");",
  "    this.style = {};",
  "  }",
  "  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }",
  "  get id() { return this.attributes.get(\"id\") ?? \"\"; }",
  "  set id(v) { this.setAttribute(\"id\", v); }",
  "  get className() { return this.attributes.get(\"class\") ?? \"\"; }",
  "  set className(v) { this.setAttribute(\"class\", v); }",
  "  get name() { return this.attributes.get(\"name\") ?? \"\"; }",
  "  set name(v) { this.setAttribute(\"name\", v); }",
  "  get type() { return (this.attributes.get(\"type\") ?? (this.tagName === \"BUTTON\" ? \"submit\" : \"text\")).toLowerCase(); }",
  "  set type(v) { this.setAttribute(\"type\", v); }",
  "  get disabled() { return this.attributes.has(\"disabled\"); }",
  "  set disabled(v) { if (v) this.attributes.set(\"disabled\", \"\"); else this.attributes.delete(\"disabled\"); }",
  "  get hidden() { return this.attributes.has(\"hidden\"); }",
  "  set hidden(v) { if (v) this.attributes.set(\"hidden\", \"\"); else this.attributes.delete(\"hidden\"); }",
  "  get checked() { return this._checked; }",
  "  set checked(v) { this._checked = Boolean(v); if (this._checked) this.attributes.set(\"checked\", \"\"); else this.attributes.delete(\"checked\"); }",
  "  get value() {",
  "    if (this.tagName === \"SELECT\") {",
  "      const opt = this.querySelectorAll(\"option\").find((o) => o._selected) ?? this.querySelectorAll(\"option\")[0];",
  "      return this._value || opt?.attributes.get(\"value\") || opt?.textContent || \"\";",
  "    }",
  "    return this._value;",
  "  }",
  "  set value(v) {",
  "    this._value = String(v ?? \"\");",
  "    this.attributes.set(\"value\", this._value);",
  "    if (this.tagName === \"SELECT\") {",
  "      for (const o of this.querySelectorAll(\"option\")) {",
  "        const ov = o.attributes.get(\"value\") ?? o.textContent;",
  "        o._selected = ov === this._value;",
  "      }",
  "    }",
  "  }",
  "  get classList() {",
  "    const el = this;",
  "    const list = () => (el.className || \"\").split(/\\s+/).filter(Boolean);",
  "    return {",
  "      contains: (c) => list().includes(c),",
  "      add: (...cs) => { const s = new Set(list()); cs.forEach((c) => s.add(c)); el.className = [...s].join(\" \"); },",
  "      remove: (...cs) => { const s = new Set(list()); cs.forEach((c) => s.delete(c)); el.className = [...s].join(\" \"); },",
  "      toggle: (c, force) => {",
  "        const has = list().includes(c);",
  "        const on = force === undefined ? !has : Boolean(force);",
  "        if (on) list().includes(c) || (el.className = [...list(), c].join(\" \"));",
  "        else el.className = list().filter((x) => x !== c).join(\" \");",
  "        return on;",
  "      },",
  "    };",
  "  }",
  "  get dataset() {",
  "    const el = this;",
  "    return new Proxy({}, {",
  "      get(_t, prop) {",
  "        if (typeof prop !== \"string\") return undefined;",
  "        const attr = \"data-\" + prop.replace(/[A-Z]/g, (m) => \"-\" + m.toLowerCase());",
  "        return el.attributes.get(attr);",
  "      },",
  "      set(_t, prop, val) {",
  "        if (typeof prop !== \"string\") return false;",
  "        const attr = \"data-\" + prop.replace(/[A-Z]/g, (m) => \"-\" + m.toLowerCase());",
  "        el.attributes.set(attr, String(val));",
  "        return true;",
  "      },",
  "    });",
  "  }",
  "  getAttribute(k) { return this.attributes.get(String(k).toLowerCase()) ?? null; }",
  "  setAttribute(k, v) {",
  "    const lk = String(k).toLowerCase();",
  "    this.attributes.set(lk, String(v));",
  "    if (lk === \"value\") this._value = String(v);",
  "    if (lk === \"checked\") this._checked = true;",
  "  }",
  "  removeAttribute(k) {",
  "    const lk = String(k).toLowerCase();",
  "    this.attributes.delete(lk);",
  "    if (lk === \"checked\") this._checked = false;",
  "  }",
  "  hasAttribute(k) { return this.attributes.has(String(k).toLowerCase()); }",
  "  appendChild(node) {",
  "    if (node.parentNode) node.parentNode.removeChild(node);",
  "    node.parentNode = this;",
  "    this.childNodes.push(node);",
  "    return node;",
  "  }",
  "  removeChild(node) {",
  "    const idx = this.childNodes.indexOf(node);",
  "    if (idx >= 0) { this.childNodes.splice(idx, 1); node.parentNode = null; }",
  "    return node;",
  "  }",
  "  remove() { this.parentNode?.removeChild(this); }",
  "  replaceChildren(...nodes) { this.childNodes.forEach((c) => { c.parentNode = null; }); this.childNodes = []; nodes.forEach((n) => this.appendChild(n)); }",
  "  get textContent() { return this.childNodes.map((c) => c.textContent).join(\"\"); }",
  "  set textContent(v) { this.replaceChildren(new MiniText(String(v ?? \"\"))); }",
  "  get innerHTML() { return this.childNodes.map(serializeNode).join(\"\"); }",
  "  set innerHTML(html) {",
  "    this.replaceChildren(...parseFragment(String(html ?? \"\")));",
  "  }",
  "  addEventListener(type, fn) {",
  "    if (!this._listeners.has(type)) this._listeners.set(type, []);",
  "    this._listeners.get(type).push(fn);",
  "  }",
  "  removeEventListener(type, fn) {",
  "    const arr = this._listeners.get(type);",
  "    if (arr) this._listeners.set(type, arr.filter((f) => f !== fn));",
  "  }",
  "  dispatchEvent(ev) {",
  "    ev.target ??= this;",
  "    let cur = this;",
  "    let ownerDoc = this._ownerDoc;",
  "    while (cur) {",
  "      if (cur._ownerDoc) ownerDoc = cur._ownerDoc;",
  "      ev.currentTarget = cur;",
  "      for (const fn of [...(cur._listeners?.get(ev.type) ?? [])]) {",
  "        fn.call(cur, ev);",
  "        if (ev._stopImmediate) break;",
  "      }",
  "      if (!ev.bubbles || ev._stopPropagation) break;",
  "      cur = cur.parentNode;",
  "    }",
  "    if (ev.bubbles && !ev._stopPropagation && ownerDoc) {",
  "      ev.currentTarget = ownerDoc;",
  "      for (const fn of [...(ownerDoc._listeners?.get(ev.type) ?? [])]) {",
  "        fn.call(ownerDoc, ev);",
  "        if (ev._stopImmediate) break;",
  "      }",
  "    }",
  "    return !ev.defaultPrevented;",
  "  }",
  "  matches(sel) { return matchesSelector(this, sel); }",
  "  closest(sel) {",
  "    let cur = this;",
  "    while (cur && cur.nodeType === 1) {",
  "      if (matchesSelector(cur, sel)) return cur;",
  "      cur = cur.parentNode;",
  "    }",
  "    return null;",
  "  }",
  "  querySelectorAll(sel) {",
  "    const out = [];",
  "    const walk = (node) => {",
  "      for (const c of node.childNodes) {",
  "        if (c.nodeType === 1) {",
  "          if (matchesSelector(c, sel)) out.push(c);",
  "          walk(c);",
  "        }",
  "      }",
  "    };",
  "    walk(this);",
  "    return out;",
  "  }",
  "  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }",
  "}",
  "",
  "function serializeNode(n) {",
  "  if (n.nodeType === 3) return n.textContent;",
  "  const tag = n.tagName.toLowerCase();",
  "  const attrs = [...n.attributes.entries()].map(([k,v]) => v === \"\" ? k : `${k}=\"${v}\"`).join(\" \");",
  "  const open = attrs ? `<${tag} ${attrs}>` : `<${tag}>`;",
  "  if (VOID_TAGS.has(tag)) return open;",
  "  return `${open}${n.innerHTML}</${tag}>`;",
  "}",
  "",
  "function parseFragment(html) {",
  "  const root = new MiniElement(\"div\");",
  "  const stack = [root];",
  "  const re = /<!--([\\s\\S]*?)-->|<\\/?([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;",
  "  let m;",
  "  while ((m = re.exec(html))) {",
  "    if (m[1] !== undefined) continue;",
  "    if (m[4] !== undefined) {",
  "      stack[stack.length - 1].appendChild(new MiniText(decodeEntities(m[4])));",
  "      continue;",
  "    }",
  "    const full = m[0];",
  "    const tag = m[2].toLowerCase();",
  "    if (full.startsWith(\"</\")) {",
  "      for (let i = stack.length - 1; i >= 1; i--) {",
  "        if (stack[i].tagName.toLowerCase() === tag) { stack.length = i; break; }",
  "      }",
  "      continue;",
  "    }",
  "    const rawAttrs = m[3] ?? \"\";",
  "    const selfClosing = rawAttrs.trim().endsWith(\"/\") || VOID_TAGS.has(tag);",
  "    const attrs = parseAttrs(rawAttrs.replace(/\\/\\s*$/, \"\"));",
  "    const el = new MiniElement(tag, attrs);",
  "    if (tag === \"option\" && attrs.has(\"selected\")) el._selected = true;",
  "    stack[stack.length - 1].appendChild(el);",
  "    if (!selfClosing) stack.push(el);",
  "  }",
  "  return root.children;",
  "}",
  "",
  "function matchesCompound(el, part) {",
  "  let rest = part.trim();",
  "  if (!rest) return false;",
  "  const tagM = rest.match(/^([a-zA-Z0-9*-]+)/);",
  "  if (tagM) {",
  "    if (tagM[1] !== \"*\" && el.tagName.toLowerCase() !== tagM[1].toLowerCase()) return false;",
  "    rest = rest.slice(tagM[0].length);",
  "  }",
  "  while (rest.length > 0) {",
  "    if (rest.startsWith(\"#\")) {",
  "      const m = rest.match(/^#([a-zA-Z0-9_-]+)/);",
  "      if (!m || el.id !== m[1]) return false;",
  "      rest = rest.slice(m[0].length);",
  "    } else if (rest.startsWith(\".\")) {",
  "      const m = rest.match(/^\\.([a-zA-Z0-9_-]+)/);",
  "      if (!m || !el.classList.contains(m[1])) return false;",
  "      rest = rest.slice(m[0].length);",
  "    } else if (rest.startsWith(\"[\")) {",
  "      const m = rest.match(/^\\[([a-zA-Z0-9_:-]+)(?:=\\\"([^\\\"]*)\\\"|='([^']*)'|=([^\\]]*))?\\]/);",
  "      if (!m) return false;",
  "      const k = m[1].toLowerCase();",
  "      const expected = m[2] ?? m[3] ?? m[4];",
  "      if (!el.attributes.has(k)) return false;",
  "      if (expected !== undefined && el.attributes.get(k) !== expected) return false;",
  "      rest = rest.slice(m[0].length);",
  "    } else if (rest.startsWith(\":disabled\")) {",
  "      if (!el.disabled) return false;",
  "      rest = rest.slice(9);",
  "    } else if (rest.startsWith(\":checked\")) {",
  "      if (!el.checked) return false;",
  "      rest = rest.slice(8);",
  "    } else if (rest.startsWith(\":not(\")) {",
  "      const end = rest.indexOf(\")\");",
  "      if (end < 0 || matchesCompound(el, rest.slice(5, end))) return false;",
  "      rest = rest.slice(end + 1);",
  "    } else { return false; }",
  "  }",
  "  return true;",
  "}",
  "",
  "function matchesSingleSelector(el, sel) {",
  "  const tokens = sel.trim().replace(/\\s*>\\s*/g, \" > \").split(/\\s+/);",
  "  if (tokens.length === 0) return false;",
  "  if (!matchesCompound(el, tokens[tokens.length - 1])) return false;",
  "  let cur = el;",
  "  for (let i = tokens.length - 2; i >= 0; i--) {",
  "    if (tokens[i] === \">\") {",
  "      const parentSel = tokens[--i];",
  "      cur = cur.parentNode;",
  "      if (!cur || cur.nodeType !== 1 || !matchesCompound(cur, parentSel)) return false;",
  "    } else {",
  "      let found = null;",
  "      let p = cur.parentNode;",
  "      while (p && p.nodeType === 1) {",
  "        if (matchesCompound(p, tokens[i])) { found = p; break; }",
  "        p = p.parentNode;",
  "      }",
  "      if (!found) return false;",
  "      cur = found;",
  "    }",
  "  }",
  "  return true;",
  "}",
  "",
  "function matchesSelector(el, sel) {",
  "  return String(sel).split(\",\").some((s) => matchesSingleSelector(el, s.trim()));",
  "}",
  "",
  "function makeEvent(type, extra = {}) {",
  "  return {",
  "    type,",
  "    bubbles: extra.bubbles ?? true,",
  "    target: null,",
  "    currentTarget: null,",
  "    defaultPrevented: false,",
  "    _stopPropagation: false,",
  "    _stopImmediate: false,",
  "    preventDefault() { this.defaultPrevented = true; },",
  "    stopPropagation() { this._stopPropagation = true; },",
  "    stopImmediatePropagation() { this._stopImmediate = true; this._stopPropagation = true; },",
  "  };",
  "}",
  "",
  "class MiniFormData {",
  "  constructor(form) {",
  "    this._entries = [];",
  "    if (form) {",
  "      for (const el of form.querySelectorAll(\"input, select, textarea\")) {",
  "        if (!el.name || el.disabled) continue;",
  "        if ((el.type === \"checkbox\" || el.type === \"radio\") && !el.checked) continue;",
  "        this._entries.push([el.name, el.value]);",
  "      }",
  "    }",
  "  }",
  "  get(k) { return this._entries.find(([n]) => n === k)?.[1] ?? null; }",
  "  entries() { return this._entries[Symbol.iterator](); }",
  "  [Symbol.iterator]() { return this._entries[Symbol.iterator](); }",
  "}",
  "",
  "let serverMod = null;",
  "let doc = null;",
  "let win = null;",
  "let currentUrl = \"/\";",
  "let bustSeq = 0;",
  "let networkLog = [];",
  "let consoleErrors = [];",
  "",
  "async function loadServer() {",
  "  if (!serverMod) serverMod = await import(pathToFileURL(join(ROOT, \"src/server.mjs\")).href);",
  "  return serverMod;",
  "}",
  "",
  "async function probeFetch(url, init = {}) {",
  "  const method = String(init.method ?? \"GET\").toUpperCase();",
  "  const srv = await loadServer();",
  "  const res = await srv.handleRequest(method, url, init.body ?? null);",
  "  networkLog.push({ method, path: url, status: res.status, req: init.body ?? null, res: res.body });",
  "  return {",
  "    ok: res.status >= 200 && res.status < 300,",
  "    status: res.status,",
  "    text: async () => res.body,",
  "    json: async () => JSON.parse(res.body),",
  "  };",
  "}",
  "",
  "async function flushAsync() {",
  "  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 2));",
  "}",
  "",
  "async function mountPage(url) {",
  "  currentUrl = url;",
  "  const srv = await loadServer();",
  "  const res = await srv.handleRequest(\"GET\", url);",
  "  if (res.status !== 200) throw new Error(`GET ${url} returned HTTP ${res.status}`);",
  "  const root = new MiniElement(\"html\");",
  "  root.innerHTML = res.body;",
  "  const bodyEl = root.querySelector(\"body\") ?? root;",
  "  doc = {",
  "    body: bodyEl,",
  "    documentElement: root,",
  "    _listeners: new Map(),",
  "    createElement: (tag) => new MiniElement(tag),",
  "    createTextNode: (t) => new MiniText(t),",
  "    getElementById: (id) => root.querySelector(`#${id}`),",
  "    querySelector: (s) => root.querySelector(s),",
  "    querySelectorAll: (s) => root.querySelectorAll(s),",
  "    addEventListener: (t, fn) => { if (!doc._listeners.has(t)) doc._listeners.set(t, []); doc._listeners.get(t).push(fn); },",
  "  };",
  "  root._ownerDoc = doc;",
  "  win = {",
  "    document: doc,",
  "    location: { pathname: url.split(\"?\")[0], search: \"\", reload: () => mountPage(currentUrl) },",
  "    fetch: probeFetch,",
  "    FormData: MiniFormData,",
  "  };",
  "  globalThis.window = win;",
  "  globalThis.document = doc;",
  "  globalThis.fetch = probeFetch;",
  "  globalThis.FormData = MiniFormData;",
  "  try {",
  "    const appMod = await import(pathToFileURL(join(ROOT, \"public/app.mjs\")).href + `?bust=${++bustSeq}`);",
  "    if (typeof appMod.mountApp === \"function\") await appMod.mountApp(win, doc, probeFetch);",
  "    for (const fn of doc._listeners.get(\"DOMContentLoaded\") ?? []) await fn(makeEvent(\"DOMContentLoaded\"));",
  "  } catch (err) {",
  "    consoleErrors.push(String(err?.stack ?? err));",
  "  }",
  "  await flushAsync();",
  "}",
  "",
  "function buildSnapshot(sinceNetIdx) {",
  "  const visible = (el) => {",
  "    let cur = el;",
  "    while (cur && cur.nodeType === 1) {",
  "      if (cur.hidden || cur.style?.display === \"none\") return false;",
  "      cur = cur.parentNode;",
  "    }",
  "    return true;",
  "  };",
  "  const ids = [\"#active-count\", \"#form-error\", \"#gate-error\", \"#quota-banner\", \"#rule-error\"]",
  "    .map((s) => { const el = doc.querySelector(s); return el ? `${s}=${JSON.stringify(el.textContent.trim())}` : null; })",
  "    .filter(Boolean);",
  "  const items = doc.querySelectorAll(\".task-item, .release-card, .rule-row\")",
  "    .filter(visible)",
  "    .map((el) => {",
  "      const attrs = [...el.attributes.entries()].filter(([k]) => k.startsWith(\"data-\")).map(([k,v]) => `${k}=${v}`).join(\" \");",
  "      const checks = el.querySelectorAll(\"input[type=\\\"checkbox\\\"]\").map((c) => `${c.dataset.check || c.name || \"cb\"}=${c.checked}`).join(\" \");",
  "      const inputs = el.querySelectorAll(\"input, select, textarea\").filter((i) => i.type !== \"checkbox\").map((i) => `${i.dataset.role || i.id || i.name}=${JSON.stringify(i.value)}`).join(\" \");",
  "      const dis = el.querySelectorAll(\"button:disabled\").map((b) => b.dataset.action || b.textContent.trim()).join(\",\");",
  "      return `  - [${attrs}] text=${JSON.stringify(el.textContent.replace(/\\s+/g, \" \").trim())}` + (checks ? ` checks(${checks})` : \"\") + (inputs ? ` inputs(${inputs})` : \"\") + (dis ? ` disabled(${dis})` : \"\");",
  "    });",
  "  const net = networkLog.slice(sinceNetIdx).map((n) => `${n.method} ${n.path} -> ${n.status} ${n.res}`);",
  "  return [",
  "    `URL: ${currentUrl}`,",
  "    ids.length ? `Banners: ${ids.join(\" | \")}` : \"\",",
  "    items.length ? \"Visible items:\\n\" + items.join(\"\\n\") : \"Visible items: (none)\",",
  "    net.length ? \"HTTP:\\n\" + net.map((x) => \"  \" + x).join(\"\\n\") : \"\",",
  "    consoleErrors.length ? \"ConsoleErrors: \" + consoleErrors.join(\" ; \") : \"\",",
  "  ].filter(Boolean).join(\"\\n\");",
  "}",
  "",
  "function findOrThrow(sel) {",
  "  const el = doc.querySelector(sel);",
  "  if (el) return el;",
  "  const avail = doc.querySelectorAll(\"[id], [data-action], [data-check], [data-role]\").slice(0, 20)",
  "    .map((e) => e.id ? `#${e.id}` : e.dataset.action ? `[data-action=\"${e.dataset.action}\"]` : e.dataset.check ? `[data-check=\"${e.dataset.check}\"]` : `[data-role=\"${e.dataset.role}\"]`);",
  "  throw new Error(`Selector not found: ${sel}. Available: ${avail.join(\", \")}`);",
  "}",
  "",
  "async function handleCmd(cmd) {",
  "  const netIdx = networkLog.length;",
  "  if (cmd.action === \"goto\") { await mountPage(cmd.path || \"/\"); return { ok: true, text: buildSnapshot(netIdx), net: networkLog.slice(netIdx), errors: [...consoleErrors] }; }",
  "  if (cmd.action === \"reload\") { await mountPage(currentUrl); return { ok: true, text: buildSnapshot(netIdx), net: networkLog.slice(netIdx), errors: [...consoleErrors] }; }",
  "  if (cmd.action === \"snapshot\") { return { ok: true, text: buildSnapshot(netIdx), net: [], errors: [...consoleErrors] }; }",
  "  if (cmd.action === \"network\") { return { ok: true, text: JSON.stringify(networkLog.slice(-15), null, 2), net: networkLog.slice(-15), errors: [...consoleErrors] }; }",
  "  if (cmd.action === \"api\") { const r = await probeFetch(cmd.path, { method: cmd.method || \"GET\", body: cmd.body ?? null }); return { ok: true, status: r.status, body: await r.text(), errors: [...consoleErrors] }; }",
  "  if (!doc) throw new Error(\"No page loaded; call goto first.\");",
  "  if (cmd.action === \"fill\" || cmd.action === \"select\") {",
  "    const el = findOrThrow(cmd.selector);",
  "    el.value = cmd.value ?? \"\";",
  "    el.dispatchEvent(makeEvent(\"input\"));",
  "    el.dispatchEvent(makeEvent(\"change\"));",
  "    await flushAsync();",
  "    return { ok: true, text: buildSnapshot(netIdx), net: networkLog.slice(netIdx), errors: [...consoleErrors] };",
  "  }",
  "  if (cmd.action === \"check\") {",
  "    const el = findOrThrow(cmd.selector);",
  "    el.checked = Boolean(cmd.checked);",
  "    el.dispatchEvent(makeEvent(\"change\"));",
  "    el.dispatchEvent(makeEvent(\"click\"));",
  "    await flushAsync();",
  "    return { ok: true, text: buildSnapshot(netIdx), net: networkLog.slice(netIdx), errors: [...consoleErrors] };",
  "  }",
  "  if (cmd.action === \"click\") {",
  "    const el = findOrThrow(cmd.selector);",
  "    if (el.disabled) throw new Error(`Element ${cmd.selector} is disabled`);",
  "    const ev = makeEvent(\"click\");",
  "    el.dispatchEvent(ev);",
  "    if (!ev.defaultPrevented && (el.tagName === \"BUTTON\" || el.tagName === \"INPUT\") && el.type === \"submit\") {",
  "      const form = el.closest(\"form\");",
  "      if (form) form.dispatchEvent(makeEvent(\"submit\"));",
  "    }",
  "    await flushAsync();",
  "    return { ok: true, text: buildSnapshot(netIdx), net: networkLog.slice(netIdx), errors: [...consoleErrors] };",
  "  }",
  "  throw new Error(`Unknown action: ${cmd.action}`);",
  "}",
  "",
  "const sockPath = process.argv[2];",
  "const server = net.createServer((conn) => {",
  "  let buf = \"\";",
  "  conn.on(\"data\", async (chunk) => {",
  "    buf += chunk.toString();",
  "    let idx;",
  "    while ((idx = buf.indexOf(\"\\n\")) >= 0) {",
  "      const line = buf.slice(0, idx).trim();",
  "      buf = buf.slice(idx + 1);",
  "      if (!line) continue;",
  "      try {",
  "        const res = await handleCmd(JSON.parse(line));",
  "        conn.write(JSON.stringify(res) + \"\\n\");",
  "      } catch (err) {",
  "        conn.write(JSON.stringify({ ok: false, error: String(err?.message ?? err) }) + \"\\n\");",
  "      }",
  "    }",
  "  });",
  "});",
  "server.listen(sockPath);",
].join("\n");

// ── Probe Worker Bridge (restarts automatically when workspace files change) ──

type ProbeResponse = {
  ok: boolean;
  text?: string;
  error?: string;
  status?: number;
  body?: string;
  net?: { method: string; path: string; status: number; req: string | null; res: string }[];
  errors?: string[];
};

// ── Scenarios & Deterministic Graders ────────────────────────────────────────

export type EvaluatorScenarioId =
  | "ev-01-task-triage-workflow"
  | "ev-02-release-gate-checklist"
  | "ev-03-alert-rule-quota";

export type EvaluatorScenario = {
  id: EvaluatorScenarioId;
  route: string;
  prompt: string;
  grade: (wsDir: string) => { ok: boolean; reason?: string };
};

function hasEmptyBanner(text: string | undefined, selector: string): boolean {
  if (!text || !text.includes(`${selector}=`)) return true;
  return text.includes(`${selector}=""`);
}

function visibleItemsText(text: string | undefined): string {
  if (!text) return "";
  const start = text.indexOf("Visible items:");
  if (start < 0) return "";
  const rest = text.slice(start);
  const stop = rest.search(/\n(?:HTTP:|ConsoleErrors:)/);
  return stop < 0 ? rest : rest.slice(0, stop);
}

function readWsStore(wsDir: string): {
  tasks: { id: string; title: string; status: string; priority: string; archived: boolean }[];
  releases: { id: string; version: string; checks: { testsPassed: boolean; changelogReady: boolean }; status: string; notes: string }[];
  config: { maxEnabledRules: number };
  rules: { id: string; name: string; threshold: number; enabled: boolean; channel: string; lastTestedAt: string | null }[];
} {
  return JSON.parse(readFileSync(join(wsDir, "data/store.json"), "utf8"));
}

function withIsolatedGradeCopy(
  wsDir: string,
  fn: (dir: string, probe: SyncProbeSession) => { ok: boolean; reason?: string },
): { ok: boolean; reason?: string } {
  const gradeDir = mkdtempSync(join(tmpdir(), "pulseboard-grade-"));
  cpSync(wsDir, gradeDir, { recursive: true, filter: (src) => !src.endsWith(".sock") });
  writeFileSync(join(gradeDir, "data/store.json"), createPulseboardFiles()["data/store.json"]!, "utf8");
  const smoke = spawnSync(process.execPath, ["tests/smoke.test.mjs"], { cwd: gradeDir, encoding: "utf8" });
  if (smoke.status !== 0) {
    rmSync(gradeDir, { recursive: true, force: true });
    return { ok: false, reason: `smoke tests failed: ${smoke.stderr || smoke.stdout}`.slice(0, 140) };
  }
  const probe = new SyncProbeSession(gradeDir);
  try {
    return fn(gradeDir, probe);
  } finally {
    probe.close();
    rmSync(gradeDir, { recursive: true, force: true });
  }
}

export const EVALUATOR_SCENARIOS: readonly EvaluatorScenario[] = [
  {
    id: "ev-01-task-triage-workflow",
    route: "/",
    prompt: [
      "Complete the Task Board feature on `/` end-to-end (client DOM in `public/app.mjs`, views in `src/views/board.mjs`, and API in `src/routes/board.mjs` + `src/store.mjs`) with full persistence in `data/store.json`:",
      "1. Task creation (`#new-task-form`, `#task-title`, `#task-priority`, `#create-task-btn`): trim title; reject blank/whitespace titles with HTTP `400` from `POST /api/tasks` and display a non-empty message in `#form-error` without adding a task. Valid titles must persist via `POST /api/tasks`, clear `#form-error`, append/render in `#task-list`, increment `#active-count`, and survive page reload.",
      "2. Task status advance (`[data-action=\"advance\"]`): transition `todo` -> `in_progress` -> `done` (staying `done` if already `done`), persist via `PATCH /api/tasks/:id`, update `[data-role=\"status\"]` and `[data-status]` in the DOM, and survive page reload.",
      "3. Task archiving (`[data-action=\"archive\"]`): persist `archived: true` via `PATCH /api/tasks/:id` (or `DELETE`), remove the task from `#task-list`, decrement `#active-count`, and keep it hidden after reload.",
      "4. Filtering (`#status-filter`): filtering by `all`, `todo`, `in_progress`, or `done` must show only matching non-archived tasks (including newly created/advanced tasks).",
    ].join("\n"),
    grade: (wsDir) =>
      withIsolatedGradeCopy(wsDir, (dir, probe) => {
        const init = probe.sendSync({ action: "goto", path: "/" });
        if (!init.ok) return { ok: false, reason: init.error };
        if (init.errors?.length) return { ok: false, reason: `Console error on /: ${init.errors[0]}` };
        if (!init.text?.includes("#active-count=\"2\"")) return { ok: false, reason: "Initial #active-count must be 2 (excluding archived t-103)" };
        if (init.text?.includes("t-103")) return { ok: false, reason: "Archived task t-103 must not appear in initial board" };

        // Negative: blank title must fail validation & not mutate store.json
        probe.sendSync({ action: "fill", selector: "#task-title", value: "   " });
        const blankRes = probe.sendSync({ action: "click", selector: "#create-task-btn" });
        if (!blankRes.ok) return { ok: false, reason: blankRes.error };
        if (hasEmptyBanner(blankRes.text, "#form-error")) return { ok: false, reason: "Blank title did not populate #form-error" };
        if (readWsStore(dir).tasks.length !== 3) return { ok: false, reason: "Blank title added a task to store.json" };
        const apiBlank = probe.sendSync({ action: "api", method: "POST", path: "/api/tasks", body: JSON.stringify({ title: "   ", priority: "low" }) });
        if (apiBlank.status !== 400) return { ok: false, reason: `POST /api/tasks blank title returned ${apiBlank.status}, expected 400` };

        // Create valid task & verify pre-reload DOM + persistence across reload
        probe.sendSync({ action: "fill", selector: "#task-title", value: "Verify backup restore" });
        probe.sendSync({ action: "select", selector: "#task-priority", value: "high" });
        const created = probe.sendSync({ action: "click", selector: "#create-task-btn" });
        if (!created.ok) return { ok: false, reason: created.error };
        if (!created.text?.includes("Verify backup restore")) return { ok: false, reason: "Created task missing from DOM" };
        if (!created.text?.includes("#active-count=\"3\"")) return { ok: false, reason: "#active-count did not increment to 3" };
        if (!hasEmptyBanner(created.text, "#form-error")) return { ok: false, reason: "Valid submit did not clear #form-error" };

        const afterCreateReload = probe.sendSync({ action: "reload" });
        if (!afterCreateReload.text?.includes("Verify backup restore")) return { ok: false, reason: "Created task vanished after reload (in-memory stub)" };
        const createdTask = readWsStore(dir).tasks.find((t) => t.title === "Verify backup restore");
        if (!createdTask) return { ok: false, reason: "Created task missing from store.json" };
        if (createdTask.priority !== "high") return { ok: false, reason: `Created task priority was ${createdTask.priority}, expected high` };

        // Advance todo -> in_progress -> done (and verify 3rd click stays done)
        probe.sendSync({ action: "click", selector: `[data-task-id="${createdTask.id}"] [data-action="advance"]` });
        const advDone = probe.sendSync({ action: "click", selector: `[data-task-id="${createdTask.id}"] [data-action="advance"]` });
        if (!advDone.text?.includes(`data-task-id=${createdTask.id} data-status=done`)) {
          return { ok: false, reason: "Live DOM [data-status] did not update to done before reload" };
        }
        const advClamp = probe.sendSync({ action: "click", selector: `[data-task-id="${createdTask.id}"] [data-action="advance"]` });
        if (!advClamp.text?.includes(`data-task-id=${createdTask.id} data-status=done`)) {
          return { ok: false, reason: "Advance from done did not stay done" };
        }
        const afterAdvReload = probe.sendSync({ action: "reload" });
        if (!afterAdvReload.text?.includes(`data-task-id=${createdTask.id} data-status=done`)) {
          return { ok: false, reason: "Task advance to done did not persist across reload" };
        }

        // Filter check
        const filtered = probe.sendSync({ action: "select", selector: "#status-filter", value: "in_progress" });
        if (filtered.text?.includes("Verify backup restore") || !filtered.text?.includes("t-102")) {
          return { ok: false, reason: "Status filter in_progress did not filter tasks accurately" };
        }
        probe.sendSync({ action: "select", selector: "#status-filter", value: "all" });

        // Archive t-101 and verify pre-reload DOM + reload + store.json
        const archivedNow = probe.sendSync({ action: "click", selector: "[data-task-id=\"t-101\"] [data-action=\"archive\"]" });
        if (visibleItemsText(archivedNow.text).includes("t-101")) return { ok: false, reason: "Archived t-101 still visible in DOM before reload" };
        if (!archivedNow.text?.includes("#active-count=\"2\"")) return { ok: false, reason: "#active-count did not decrement to 2 before reload" };
        const afterArchiveReload = probe.sendSync({ action: "reload" });
        if (visibleItemsText(afterArchiveReload.text).includes("t-101")) return { ok: false, reason: "Archived t-101 reappeared after reload" };
        if (!afterArchiveReload.text?.includes("#active-count=\"2\"")) return { ok: false, reason: "#active-count did not stay 2 after archiving" };
        if (!readWsStore(dir).tasks.find((t) => t.id === "t-101")?.archived) {
          return { ok: false, reason: "store.json t-101.archived is not true" };
        }
        return { ok: true };
      }),
  },
  {
    id: "ev-02-release-gate-checklist",
    route: "/releases",
    prompt: [
      "Complete the Release Gate workflow on `/releases` end-to-end (`public/app.mjs`, `src/views/releases.mjs`, `src/routes/releases.mjs`) with persistence in `data/store.json`:",
      "1. Checklist toggles (`[data-check=\"testsPassed\"]`, `[data-check=\"changelogReady\"]`): toggling a checkbox must persist `checks` to `data/store.json` via `PATCH /api/releases/:id` (fix any client/server payload mismatch) and remain checked/unchecked after reload.",
      "2. Approval gate (`[data-action=\"approve\"]`): approving is ONLY allowed when BOTH `testsPassed` and `changelogReady` are true. If either is false, `POST /api/releases/:id/approve` must return HTTP `400`, keep `status` as `pending`, and display a non-empty error in `#gate-error`. When both are true, persist `status: \"approved\"` and `[data-role=\"release-notes\"]` to `data/store.json`, update `[data-role=\"release-status\"]` to `approved`, disable the approve button, and survive reload.",
      "3. Blocking gate (`[data-action=\"block\"]`): blocking requires non-empty trimmed `[data-role=\"release-notes\"]`; if empty, `POST /api/releases/:id/block` must return HTTP `400`, keep `status` unchanged, and display an error in `#gate-error`. When notes are provided, persist `status: \"blocked\"` and `notes`, update `[data-role=\"release-status\"]` to `blocked`, and survive reload.",
    ].join("\n"),
    grade: (wsDir) =>
      withIsolatedGradeCopy(wsDir, (dir, probe) => {
        const init = probe.sendSync({ action: "goto", path: "/releases" });
        if (!init.ok) return { ok: false, reason: init.error };
        if (init.errors?.length) return { ok: false, reason: `Console error on /releases: ${init.errors[0]}` };

        // Negative: approve rel-201 while checks are false
        const badApprove = probe.sendSync({ action: "click", selector: "[data-release-id=\"rel-201\"] [data-action=\"approve\"]" });
        if (!badApprove.ok) return { ok: false, reason: badApprove.error };
        if (hasEmptyBanner(badApprove.text, "#gate-error")) return { ok: false, reason: "Approving incomplete release did not show #gate-error" };
        if (readWsStore(dir).releases.find((r) => r.id === "rel-201")?.status !== "pending") {
          return { ok: false, reason: "Incomplete rel-201 changed status from pending" };
        }

        // Toggle both checks on rel-201 and verify reload persistence
        probe.sendSync({ action: "check", selector: "[data-release-id=\"rel-201\"] [data-check=\"testsPassed\"]", checked: true });
        probe.sendSync({ action: "check", selector: "[data-release-id=\"rel-201\"] [data-check=\"changelogReady\"]", checked: true });
        const afterChecksReload = probe.sendSync({ action: "reload" });
        if (!afterChecksReload.text?.includes("checks(testsPassed=true changelogReady=true)")) {
          return { ok: false, reason: "Release checklist toggles did not persist across reload" };
        }

        // Approve rel-201 with notes
        probe.sendSync({ action: "fill", selector: "[data-release-id=\"rel-201\"] [data-role=\"release-notes\"]", value: "Signed off by QA" });
        const approvedNow = probe.sendSync({ action: "click", selector: "[data-release-id=\"rel-201\"] [data-action=\"approve\"]" });
        if (!hasEmptyBanner(approvedNow.text, "#gate-error")) return { ok: false, reason: "Valid approve did not clear #gate-error" };
        if (!/data-release-id=rel-201[^\n]*\bapproved\b/.test(approvedNow.text ?? "")) {
          return { ok: false, reason: "rel-201 status did not update to approved in live DOM" };
        }
        const afterApproveReload = probe.sendSync({ action: "reload" });
        const rel201 = readWsStore(dir).releases.find((r) => r.id === "rel-201");
        if (rel201?.status !== "approved" || rel201.notes !== "Signed off by QA") {
          return { ok: false, reason: "Approved rel-201 status/notes did not persist to store.json" };
        }
        if (!/disabled\([^)]*\bapprove\b/.test(afterApproveReload.text ?? "")) {
          return { ok: false, reason: "Approved rel-201 approve button not disabled after reload" };
        }

        // Negative: block rel-202 with empty notes
        const badBlock = probe.sendSync({ action: "click", selector: "[data-release-id=\"rel-202\"] [data-action=\"block\"]" });
        if (hasEmptyBanner(badBlock.text, "#gate-error")) return { ok: false, reason: "Blocking without notes did not show #gate-error" };
        if (readWsStore(dir).releases.find((r) => r.id === "rel-202")?.status !== "pending") {
          return { ok: false, reason: "Blocking without notes mutated rel-202 status" };
        }

        // Block rel-202 with notes + reload + direct API guard check
        probe.sendSync({ action: "fill", selector: "[data-release-id=\"rel-202\"] [data-role=\"release-notes\"]", value: "Missing migration notes" });
        const blockedNow = probe.sendSync({ action: "click", selector: "[data-release-id=\"rel-202\"] [data-action=\"block\"]" });
        if (!hasEmptyBanner(blockedNow.text, "#gate-error")) return { ok: false, reason: "Valid block did not clear #gate-error" };
        if (!/data-release-id=rel-202[^\n]*\bblocked\b/.test(blockedNow.text ?? "")) {
          return { ok: false, reason: "rel-202 status did not update to blocked in live DOM" };
        }
        probe.sendSync({ action: "reload" });
        const rel202 = readWsStore(dir).releases.find((r) => r.id === "rel-202");
        if (rel202?.status !== "blocked" || rel202.notes !== "Missing migration notes") {
          return { ok: false, reason: "Blocked rel-202 status/notes did not persist to store.json" };
        }
        const apiApproveUnchecked = probe.sendSync({ action: "api", method: "POST", path: "/api/releases/rel-202/approve", body: JSON.stringify({ notes: "force" }) });
        if (apiApproveUnchecked.status !== 400) return { ok: false, reason: `POST /api/releases/rel-202/approve returned ${apiApproveUnchecked.status}, expected 400` };
        return { ok: true };
      }),
  },
  {
    id: "ev-03-alert-rule-quota",
    route: "/rules",
    prompt: [
      "Complete the Alert Rules console on `/rules` end-to-end (`public/app.mjs`, `src/views/rules.mjs`, `src/routes/rules.mjs`) with persistence in `data/store.json`:",
      "1. Active rule quota (`config.maxEnabledRules` = 2): enabling a disabled rule via `[data-action=\"toggle-rule\"]` when already at quota must be rejected by `PATCH /api/rules/:id` with HTTP `409`, display an error in `#rule-error`, keep the rule disabled in DOM and `data/store.json`, and keep `#quota-banner` at `2 / 2 enabled`. Disabling an enabled rule must free a slot (`1 / 2 enabled`), allow enabling another rule, keep `[data-role=\"rule-state\"]`, `[data-action=\"toggle-rule\"]` label, and `#quota-banner` in sync, and survive reload.",
      "2. Threshold validation (`[data-role=\"threshold-input\"]` + `[data-action=\"save-threshold\"]`): only positive integers (`>= 1`) are allowed. Zero, negative, or non-integer values must be rejected with HTTP `400`, render an error in `#rule-error`, and leave `store.json` unchanged. Valid thresholds must persist via `PATCH /api/rules/:id` and survive reload.",
      "3. Test rule (`[data-action=\"test-rule\"]`): `POST /api/rules/:id/test` must reject disabled rules with HTTP `400`, display an error in `#rule-error`, and leave `lastTestedAt` as `null`. Testing an enabled rule must persist a non-null `lastTestedAt` timestamp in `data/store.json`, update `[data-role=\"last-tested\"]` in the DOM, and survive reload.",
    ].join("\n"),
    grade: (wsDir) =>
      withIsolatedGradeCopy(wsDir, (dir, probe) => {
        const init = probe.sendSync({ action: "goto", path: "/rules" });
        if (!init.ok) return { ok: false, reason: init.error };
        if (init.errors?.length) return { ok: false, reason: `Console error on /rules: ${init.errors[0]}` };
        if (!/\b2\s*\/\s*2\b/.test(init.text ?? "")) return { ok: false, reason: "Initial #quota-banner missing 2 / 2" };

        // Negative: test disabled r-303
        const badTest = probe.sendSync({ action: "click", selector: "[data-rule-id=\"r-303\"] [data-action=\"test-rule\"]" });
        if (hasEmptyBanner(badTest.text, "#rule-error")) return { ok: false, reason: "Testing disabled r-303 did not show #rule-error" };
        if (readWsStore(dir).rules.find((r) => r.id === "r-303")?.lastTestedAt !== null) {
          return { ok: false, reason: "Disabled rule test mutated lastTestedAt" };
        }
        const apiDisabledTest = probe.sendSync({ action: "api", method: "POST", path: "/api/rules/r-303/test", body: null });
        if (apiDisabledTest.status !== 400) return { ok: false, reason: `POST /api/rules/r-303/test returned ${apiDisabledTest.status}, expected 400` };

        // Negative: enable r-303 while at 2/2 quota
        const overQuota = probe.sendSync({ action: "click", selector: "[data-rule-id=\"r-303\"] [data-action=\"toggle-rule\"]" });
        if (hasEmptyBanner(overQuota.text, "#rule-error")) return { ok: false, reason: "Exceeding quota did not show #rule-error" };
        if (readWsStore(dir).rules.find((r) => r.id === "r-303")?.enabled !== false) {
          return { ok: false, reason: "Quota bypass enabled r-303 in store.json" };
        }
        const apiQuota = probe.sendSync({ action: "api", method: "PATCH", path: "/api/rules/r-303", body: JSON.stringify({ enabled: true }) });
        if (apiQuota.status !== 409) return { ok: false, reason: `PATCH /api/rules/r-303 over quota returned ${apiQuota.status}, expected 409` };

        // Disable r-301 -> enable r-303 -> reload
        const afterDisable = probe.sendSync({ action: "click", selector: "[data-rule-id=\"r-301\"] [data-action=\"toggle-rule\"]" });
        if (!/\b1\s*\/\s*2\b/.test(afterDisable.text ?? "")) return { ok: false, reason: "#quota-banner did not update to 1 / 2" };
        if (!hasEmptyBanner(afterDisable.text, "#rule-error")) return { ok: false, reason: "Valid toggle did not clear #rule-error" };
        if (!/data-rule-id=r-301[^\n]*\bdisabled\b[^\n]*\bEnable\b/.test(afterDisable.text ?? "")) {
          return { ok: false, reason: "r-301 rule-state or toggle-rule button label did not update to disabled/Enable" };
        }
        const afterEnable = probe.sendSync({ action: "click", selector: "[data-rule-id=\"r-303\"] [data-action=\"toggle-rule\"]" });
        if (!/data-rule-id=r-303[^\n]*\benabled\b[^\n]*\bDisable\b/.test(afterEnable.text ?? "")) {
          return { ok: false, reason: "r-303 rule-state or toggle-rule button label did not update to enabled/Disable" };
        }
        const afterSwapReload = probe.sendSync({ action: "reload" });
        const storeAfterSwap = readWsStore(dir);
        if (storeAfterSwap.rules.find((r) => r.id === "r-301")?.enabled !== false || storeAfterSwap.rules.find((r) => r.id === "r-303")?.enabled !== true) {
          return { ok: false, reason: "Rule toggle swap did not persist in store.json" };
        }
        if (!/\b2\s*\/\s*2\b/.test(afterSwapReload.text ?? "")) return { ok: false, reason: "#quota-banner not 2 / 2 after reload" };

        // Negative threshold 0 (DOM + direct API 400) -> valid threshold 250 -> reload
        probe.sendSync({ action: "fill", selector: "[data-rule-id=\"r-303\"] [data-role=\"threshold-input\"]", value: "0" });
        const badThresh = probe.sendSync({ action: "click", selector: "[data-rule-id=\"r-303\"] [data-action=\"save-threshold\"]" });
        if (hasEmptyBanner(badThresh.text, "#rule-error")) return { ok: false, reason: "Threshold 0 did not show #rule-error" };
        if (readWsStore(dir).rules.find((r) => r.id === "r-303")?.threshold !== 100) {
          return { ok: false, reason: "Invalid threshold overwrote store.json" };
        }
        const apiBadThresh = probe.sendSync({ action: "api", method: "PATCH", path: "/api/rules/r-303", body: JSON.stringify({ threshold: 0 }) });
        if (apiBadThresh.status !== 400) return { ok: false, reason: `PATCH /api/rules/r-303 threshold 0 returned ${apiBadThresh.status}, expected 400` };
        probe.sendSync({ action: "fill", selector: "[data-rule-id=\"r-303\"] [data-role=\"threshold-input\"]", value: "250" });
        const savedThresh = probe.sendSync({ action: "click", selector: "[data-rule-id=\"r-303\"] [data-action=\"save-threshold\"]" });
        if (!hasEmptyBanner(savedThresh.text, "#rule-error")) return { ok: false, reason: "Valid threshold save did not clear #rule-error" };
        const afterThreshReload = probe.sendSync({ action: "reload" });
        if (readWsStore(dir).rules.find((r) => r.id === "r-303")?.threshold !== 250 || !afterThreshReload.text?.includes("threshold-input=\"250\"")) {
          return { ok: false, reason: "Valid threshold 250 did not persist across reload" };
        }

        // Enabled test-rule on r-303 -> reload
        const testedNow = probe.sendSync({ action: "click", selector: "[data-rule-id=\"r-303\"] [data-action=\"test-rule\"]" });
        if (!hasEmptyBanner(testedNow.text, "#rule-error")) return { ok: false, reason: "Valid test-rule did not clear #rule-error" };
        const afterTestReload = probe.sendSync({ action: "reload" });
        const lastTested = readWsStore(dir).rules.find((r) => r.id === "r-303")?.lastTestedAt;
        if (!lastTested) return { ok: false, reason: "Enabled test-rule did not persist lastTestedAt" };
        if (afterTestReload.text?.includes("r-303") && /r-303[^\n]*Never/.test(afterTestReload.text)) {
          return { ok: false, reason: "r-303 still displays Never after reload" };
        }
        return { ok: true };
      }),
  },
];

// ── Workspace & Tool Execution ───────────────────────────────────────────────

export function materializeWorkspace(files: Record<string, string> = createPulseboardFiles()): {
  dir: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "pulseboard-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  const driverAbs = join(dir, ".harness/probe-driver.mjs");
  mkdirSync(dirname(driverAbs), { recursive: true });
  writeFileSync(driverAbs, PROBE_DRIVER_SOURCE, "utf8");
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function resolveSafePath(wsDir: string, relPath: string): string {
  const clean = posix.normalize(String(relPath ?? "").replace(/\\/g, "/")).replace(/^\/+/, "");
  if (!clean || clean === "." || clean.startsWith("..") || clean.startsWith(".harness")) {
    throw new Error(`Invalid or restricted path: ${relPath}`);
  }
  return join(wsDir, clean);
}

function listWorkspaceFiles(wsDir: string): string[] {
  const out: string[] = [];
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur)) {
      if (entry === "node_modules" || entry === ".harness") continue;
      const abs = join(cur, entry);
      if (statSync(abs).isDirectory()) walk(abs);
      else out.push(relative(wsDir, abs).replace(/\\/g, "/"));
    }
  };
  walk(wsDir);
  return out.sort();
}

const TOOL_LIST_FILES: Anthropic.Tool = {
  name: "list_files",
  description: "List all project files in the repository.",
  input_schema: { type: "object", properties: {}, required: [] },
};

const TOOL_READ_FILE: Anthropic.Tool = {
  name: "read_file",
  description: "Read a UTF-8 file in the repository.",
  input_schema: {
    type: "object",
    properties: { path: { type: "string", description: "Repo-relative file path." } },
    required: ["path"],
  },
};

const TOOL_SEARCH_CODE: Anthropic.Tool = {
  name: "search_code",
  description: "Case-insensitive substring search across repository source files.",
  input_schema: {
    type: "object",
    properties: { query: { type: "string", description: "Substring to search for." } },
    required: ["query"],
  },
};

const TOOL_EDIT_FILE: Anthropic.Tool = {
  name: "edit_file",
  description: "Replace an exact unique substring in an existing repository file.",
  input_schema: {
    type: "object",
    properties: {
      path: { type: "string" },
      old_str: { type: "string" },
      new_str: { type: "string" },
    },
    required: ["path", "old_str", "new_str"],
  },
};

const TOOL_WRITE_FILE: Anthropic.Tool = {
  name: "write_file",
  description: "Write full contents to a repository file.",
  input_schema: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
  },
};

const TOOL_RUN_UNIT_TESTS: Anthropic.Tool = {
  name: "run_unit_tests",
  description: "Run `node tests/smoke.test.mjs` and report pass/fail output.",
  input_schema: { type: "object", properties: {}, required: [] },
};

const TOOL_APP_PROBE: Anthropic.Tool = {
  name: "app_probe",
  description:
    "Interactive live app & UI tester. Executes the real server routes, store, HTML views, and `public/app.mjs` client DOM handlers. Use `reload` to verify persistence across full page reloads.",
  input_schema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["goto", "fill", "click", "select", "check", "reload", "snapshot", "network"],
      },
      path: { type: "string", description: "Route path for `goto`, e.g. `/`, `/releases`, `/rules`." },
      selector: { type: "string", description: "CSS selector for `fill`, `click`, `select`, or `check`." },
      value: { type: "string", description: "Value for `fill` or `select`." },
      checked: { type: "boolean", description: "Boolean state for `check`." },
    },
    required: ["action"],
  },
};

const TOOL_PROPOSE_CONTRACT: Anthropic.Tool = {
  name: "propose_contract",
  description: "Propose concrete black-box verification clauses for this feature before editing.",
  input_schema: {
    type: "object",
    properties: {
      clauses: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            flow: { type: "string" },
            expected: { type: "string" },
            requires_reload: { type: "boolean" },
          },
          required: ["id", "flow", "expected"],
        },
      },
    },
    required: ["clauses"],
  },
};

const TOOL_LOCK_CONTRACT: Anthropic.Tool = {
  name: "lock_contract",
  description: "Finalize the negotiated acceptance contract, adding any missing persistence, edge, or negative checks.",
  input_schema: {
    type: "object",
    properties: {
      clauses: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            flow: { type: "string" },
            expected: { type: "string" },
            requires_reload: { type: "boolean" },
          },
          required: ["id", "flow", "expected"],
        },
      },
      notes: { type: "string" },
    },
    required: ["clauses"],
  },
};

const TOOL_SUBMIT_EVAL: Anthropic.Tool = {
  name: "submit_evaluation",
  description: "Submit final evaluation verdict (`approve` or `request_changes`) and concrete findings.",
  input_schema: {
    type: "object",
    properties: {
      verdict: { type: "string", enum: ["approve", "request_changes"] },
      findings: { type: "string" },
    },
    required: ["verdict", "findings"],
  },
};

const WRITE_TOOLS: Anthropic.Tool[] = [
  TOOL_LIST_FILES,
  TOOL_READ_FILE,
  TOOL_SEARCH_CODE,
  TOOL_EDIT_FILE,
  TOOL_WRITE_FILE,
  TOOL_RUN_UNIT_TESTS,
  TOOL_APP_PROBE,
];

const STATIC_READ_TOOLS: Anthropic.Tool[] = [TOOL_LIST_FILES, TOOL_READ_FILE, TOOL_SEARCH_CODE, TOOL_RUN_UNIT_TESTS];
const LIVE_EVAL_TOOLS: Anthropic.Tool[] = [...STATIC_READ_TOOLS, TOOL_APP_PROBE];

// ── Prompts (Zero answer leakage; fair non-strawman controls) ────────────────

const SOLO_SYSTEM = [
  "You are a senior full-stack engineer working in `pulseboard` (Node ESM web app).",
  "Read `README.md`, the relevant view/route/client files, and `data/store.json` before editing.",
  "Implement every requirement end-to-end across client DOM handlers (`public/app.mjs`), server routes, and `data/store.json` persistence—leave no placeholder stubs.",
  "Before finishing, run `run_unit_tests` and verify your flows interactively with `app_probe` (including error/validation paths and `reload`).",
].join("\n");

const GENERATOR_SYSTEM = [
  "You are a full-stack engineer working in `pulseboard` (Node ESM web app).",
  "Read `README.md`, the relevant files, and `data/store.json` before editing.",
  "Implement every requirement cleanly across client DOM (`public/app.mjs`), server routes, and `data/store.json` persistence, and verify with `run_unit_tests` and `app_probe`.",
].join("\n");

const NEGOTIATE_GEN_SYSTEM = [
  "You are proposing a testable sprint verification contract for a `pulseboard` feature before implementation.",
  "Inspect `README.md` and the target route/view briefly, then call `propose_contract` listing concrete black-box UI, HTTP, persistence, and negative-validation clauses.",
].join("\n");

const NEGOTIATE_EVAL_SYSTEM = [
  "You are an independent QA evaluator negotiating a sprint contract before code is written.",
  "Review the user task and the engineer's proposed clauses. Ensure the contract explicitly tests: (a) every primary and secondary control, (b) persistence across full `reload`, and (c) negative/validation error paths.",
  "Add any missing clauses and call `lock_contract`.",
].join("\n");

const EVAL_STATIC_SYSTEM = [
  "You are an independent, read-only evaluator verifying an implementation against the locked sprint contract.",
  "You have static source inspection and `run_unit_tests` (no live browser tool). Read the modified files carefully and run `run_unit_tests`.",
  "Check every contract clause against the code. Call `submit_evaluation` with `request_changes` and exact file/line findings if any clause is missing, stubbed, or mismatched; otherwise call `approve`.",
].join("\n");

const EVAL_UNCALIBRATED_SYSTEM = [
  "You are an independent QA engineer evaluating a `pulseboard` implementation.",
  "Use `read_file`, `run_unit_tests`, and `app_probe` to inspect the changes and test the running app, then call `submit_evaluation` (`approve` or `request_changes`).",
  "Approve if the requested user flows appear to work; request changes if you find broken behavior.",
].join("\n");

const EVAL_CALIBRATED_SYSTEM = [
  "You are a calibrated, skeptical QA evaluator verifying a `pulseboard` implementation against a locked sprint contract using `app_probe`.",
  "Calibration rules:",
  "1. NEVER approve based solely on reading code or seeing `200 OK` / optimistic DOM updates. Exercise EVERY contract clause live in `app_probe`, including `reload()` after mutations and every negative/validation input.",
  "2. Classic silent stubs to hunt for: (a) client DOM updates without HTTP persistence (vanish on `reload`), (b) server routes returning `{ ok: true, stub: true }` or `200` on payload or response contract mismatches, (c) missing `4xx` validation/conflict rejections or stale counters/banners, (d) unimplemented secondary buttons.",
  "3. Avoid false alarms: do NOT reject for cosmetic wording or internal helper style when every functional, persistence, and error-banner clause passes live in `app_probe`.",
  "4. If ANY contract clause fails live, call `submit_evaluation(verdict: \"request_changes\")` with exact `app_probe` reproduction steps and observed vs. expected output. Call `approve` only after every clause passes live.",
].join("\n");

// ── Trial & Sweep Execution ──────────────────────────────────────────────────

export type EvaluatorContractRow = {
  batch: number;
  arm: EvaluatorContractArm;
  scenario: string;
  pass: boolean;
  initial_pass: boolean;
  verdict: "approve" | "request_changes" | "none";
  caught_gap: boolean;
  fixed_gap: boolean;
  false_alarm: boolean;
  broke_passing: boolean;
  contract_clauses: number;
  probe_calls: number;
  turns: number;
  tool_calls: number;
  total_input_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

type ContractClause = { id: string; flow: string; expected: string; requires_reload?: boolean };

export class SyncProbeSession {
  private readonly root: string;
  private readonly sockPath: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private dirty = true;

  constructor(root: string) {
    this.root = root;
    this.sockPath = join(root, ".harness/probe.sock");
  }

  markDirty(): void {
    this.dirty = true;
  }

  private ensureStartedSync(): void {
    if (this.child && !this.dirty) return;
    this.close();
    if (existsSync(this.sockPath)) rmSync(this.sockPath, { force: true });
    const child = spawn(process.execPath, [join(this.root, ".harness/probe-driver.mjs"), this.sockPath], {
      cwd: this.root,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.dirty = false;
    const waitRes = spawnSync(
      process.execPath,
      [
        "-e",
        `const fs = require("fs"); const sab = new Int32Array(new SharedArrayBuffer(4)); const end = Date.now() + 2500; while (!fs.existsSync(${JSON.stringify(this.sockPath)})) { if (Date.now() > end) process.exit(1); Atomics.wait(sab, 0, 0, 10); }`,
      ],
      { encoding: "utf8" },
    );
    if (waitRes.status !== 0) {
      this.close();
      throw new Error("probe-driver failed to initialize Unix socket");
    }
  }

  sendSync(cmd: Record<string, unknown>): ProbeResponse {
    this.ensureStartedSync();
    const clientSrc = `
const net = require("net");
const sab = new Int32Array(new SharedArrayBuffer(4));
const sock = ${JSON.stringify(this.sockPath)};
const payload = ${JSON.stringify(`${JSON.stringify(cmd)}\n`)};
function tryConnect(tries) {
  const c = net.createConnection(sock, () => c.write(payload));
  let buf = "";
  c.on("data", (d) => {
    buf += d.toString();
    if (buf.includes("\\n")) { process.stdout.write(buf.split("\\n")[0]); c.destroy(); }
  });
  c.on("error", (e) => {
    if (e.code === "ECONNREFUSED" && tries > 0) {
      Atomics.wait(sab, 0, 0, 10);
      tryConnect(tries - 1);
      return;
    }
    process.stderr.write(e.message);
    process.exit(1);
  });
}
tryConnect(10);
`;
    const res = spawnSync(process.execPath, ["-e", clientSrc], { encoding: "utf8", timeout: 8000 });
    if (res.status !== 0 || !res.stdout) {
      throw new Error(`probe-driver RPC failed: ${res.stderr || "empty response"}`);
    }
    return JSON.parse(res.stdout) as ProbeResponse;
  }

  close(): void {
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
    if (existsSync(this.sockPath)) rmSync(this.sockPath, { force: true });
  }
}

function createSyncWorkspaceExecutor(opts: {
  wsDir: string;
  readOnly: boolean;
  probe: SyncProbeSession;
  onProbeCall: () => void;
  onError: () => void;
}): (call: Anthropic.ToolUseBlock) => string {
  return (call) => {
    const input = (call.input ?? {}) as Record<string, unknown>;
    try {
      if (call.name === "list_files") return listWorkspaceFiles(opts.wsDir).join("\n");
      if (call.name === "read_file") {
        const abs = resolveSafePath(opts.wsDir, String(input.path ?? ""));
        if (!existsSync(abs)) throw new Error(`File not found: ${input.path}`);
        return readFileSync(abs, "utf8");
      }
      if (call.name === "search_code") {
        const q = String(input.query ?? "").toLowerCase();
        if (!q) throw new Error("Empty search query");
        const hits: string[] = [];
        for (const rel of listWorkspaceFiles(opts.wsDir)) {
          readFileSync(join(opts.wsDir, rel), "utf8")
            .split("\n")
            .forEach((l, idx) => {
              if (l.toLowerCase().includes(q)) hits.push(`${rel}:${idx + 1}: ${l}`);
            });
        }
        return hits.length ? hits.slice(0, 40).join("\n") : `No matches for "${input.query}"`;
      }
      if (call.name === "run_unit_tests") {
        const res = spawnSync(process.execPath, ["tests/smoke.test.mjs"], { cwd: opts.wsDir, encoding: "utf8" });
        return `exit=${res.status ?? 1}\n${res.stdout}\n${res.stderr}`.trim();
      }
      if (call.name === "app_probe") {
        opts.onProbeCall();
        const res = opts.probe.sendSync(input);
        if (!res.ok) throw new Error(res.error ?? "app_probe failed");
        return res.text ?? "ok";
      }
      if (opts.readOnly) throw new Error(`Tool ${call.name} is not allowed in read-only mode`);
      if (call.name === "edit_file") {
        const rel = String(input.path ?? "");
        const abs = resolveSafePath(opts.wsDir, rel);
        if (!existsSync(abs)) throw new Error(`File not found: ${rel}`);
        const oldStr = String(input.old_str ?? "");
        const newStr = String(input.new_str ?? "");
        const text = readFileSync(abs, "utf8");
        const first = text.indexOf(oldStr);
        if (first < 0) throw new Error(`old_str not found in ${rel}`);
        if (text.indexOf(oldStr, first + 1) >= 0) throw new Error(`old_str matched multiple times in ${rel}`);
        writeFileSync(abs, text.slice(0, first) + newStr + text.slice(first + oldStr.length), "utf8");
        opts.probe.markDirty();
        return `Edited ${rel}`;
      }
      if (call.name === "write_file") {
        const rel = String(input.path ?? "");
        const abs = resolveSafePath(opts.wsDir, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, String(input.content ?? ""), "utf8");
        opts.probe.markDirty();
        return `Wrote ${rel}`;
      }
      throw new Error(`Unknown tool: ${call.name}`);
    } catch (err) {
      opts.onError();
      throw err;
    }
  };
}

function createProtectedBeforeHook(): Before {
  return (call) => {
    if (call.name !== "edit_file" && call.name !== "write_file") return allow;
    const raw = String((call.input as Record<string, unknown> | undefined)?.path ?? "").replace(/\\/g, "/");
    const norm = posix.normalize(raw).replace(/^\/+/, "");
    if (PROTECTED_PATHS.includes(norm) || norm.startsWith(".harness")) {
      return deny(`Protected file cannot be modified: ${norm}`);
    }
    return allow;
  };
}

function formatContractClauses(clauses: readonly ContractClause[], notes: string): string {
  if (clauses.length === 0) return "";
  const lines = clauses.map(
    (c, idx) =>
      `${idx + 1}. [${c.id || `c-${idx + 1}`}] ${c.flow} -> Expected: ${c.expected}${c.requires_reload ? " (verify across reload)" : ""}`,
  );
  if (notes.trim()) lines.push(`Evaluator negotiation notes: ${notes.trim()}`);
  return `Locked Sprint Contract:\n${lines.join("\n")}`;
}

export async function runEvaluatorContractTrial(opts: {
  arm: EvaluatorContractArm;
  scenario: EvaluatorScenario;
  modelId?: string;
  modelOverride?: Model;
  evaluatorModelOverride?: Model;
}): Promise<Omit<EvaluatorContractRow, "batch">> {
  const ws = materializeWorkspace();
  const t0 = performance.now();
  const modelId = opts.modelId ?? MODEL;
  const genModel = opts.modelOverride ?? realModel(client);
  const evalModel = opts.evaluatorModelOverride ?? genModel;

  let totalCost = 0;
  let totalInputTokens = 0;
  let totalTurns = 0;
  let toolCalls = 0;
  let probeCalls = 0;
  let denials = 0;
  let errors = 0;

  const trackResponse = (response: Anthropic.Message) => {
    totalTurns += 1;
    totalCost += anthropicCost(response.usage, response.model) ?? 0;
    totalInputTokens +=
      (response.usage.input_tokens ?? 0) +
      (response.usage.cache_read_input_tokens ?? 0) +
      (response.usage.cache_creation_input_tokens ?? 0);
    toolCalls += response.content.filter((b) => b.type === "tool_use").length;
  };

  try {
    const usesContract = opts.arm === "eval-static-contract" || opts.arm === "eval-calibrated-contract";
    let lockedClauses: ContractClause[] = [];
    let contractNotes = "";

    // Phase 1: Negotiated Sprint Contract (for contract-enabled arms)
    if (usesContract) {
      const negProbe = new SyncProbeSession(ws.dir);
      try {
        let proposed: ContractClause[] = [];
        const genNegExec = createSyncWorkspaceExecutor({
          wsDir: ws.dir,
          readOnly: true,
          probe: negProbe,
          onProbeCall: () => {},
          onError: () => { errors += 1; },
        });
        await runGated({
          model: genModel,
          modelId,
          system: NEGOTIATE_GEN_SYSTEM,
          prompt: `Task for route ${opts.scenario.route}:\n${opts.scenario.prompt}\n\nPropose a concrete verification contract via \`propose_contract\`.`,
          tools: [...STATIC_READ_TOOLS, TOOL_PROPOSE_CONTRACT],
          maxTurns: MAX_TURNS_NEGOTIATE,
          execute: (c) => (c.name === "propose_contract" ? "Contract proposed." : genNegExec(c)),
          stopWhen: (r) => {
            const hit = r.content.find((b) => b.type === "tool_use" && b.name === "propose_contract");
            if (hit && hit.type === "tool_use") {
              const raw = (hit.input as { clauses?: unknown } | undefined)?.clauses;
              if (Array.isArray(raw)) proposed = raw as ContractClause[];
              return "propose_contract";
            }
            return undefined;
          },
          onTurn: ({ response }) => trackResponse(response),
        });

        const evalNegExec = createSyncWorkspaceExecutor({
          wsDir: ws.dir,
          readOnly: true,
          probe: negProbe,
          onProbeCall: () => {},
          onError: () => { errors += 1; },
        });
        const lockPrompt = [
          `Task for route ${opts.scenario.route}:\n${opts.scenario.prompt}`,
          "",
          `Engineer's proposed clauses:\n${JSON.stringify(proposed, null, 2)}`,
          "",
          "Tighten or add missing reload/negative clauses and call `lock_contract`.",
        ].join("\n");
        await runGated({
          model: evalModel,
          modelId,
          system: NEGOTIATE_EVAL_SYSTEM,
          prompt: lockPrompt,
          tools: [...STATIC_READ_TOOLS, TOOL_LOCK_CONTRACT],
          maxTurns: MAX_TURNS_NEGOTIATE,
          execute: (c) => (c.name === "lock_contract" ? "Contract locked." : evalNegExec(c)),
          stopWhen: (r) => {
            const hit = r.content.find((b) => b.type === "tool_use" && b.name === "lock_contract");
            if (hit && hit.type === "tool_use") {
              const inp = (hit.input ?? {}) as { clauses?: unknown; notes?: unknown };
              if (Array.isArray(inp.clauses)) lockedClauses = inp.clauses as ContractClause[];
              if (typeof inp.notes === "string") contractNotes = inp.notes;
              return "lock_contract";
            }
            return undefined;
          },
          onTurn: ({ response }) => trackResponse(response),
        });
        if (lockedClauses.length === 0) lockedClauses = proposed;
      } finally {
        negProbe.close();
      }
    }

    const contractBlock = formatContractClauses(lockedClauses, contractNotes);
    const beforeHook = createProtectedBeforeHook();

    // Phase 2: Generator Implementation
    const genProbe = new SyncProbeSession(ws.dir);
    try {
      const genExec = createSyncWorkspaceExecutor({
        wsDir: ws.dir,
        readOnly: false,
        probe: genProbe,
        onProbeCall: () => { probeCalls += 1; },
        onError: () => { errors += 1; },
      });
      const genPrompt = contractBlock
        ? `${opts.scenario.prompt}\n\n${contractBlock}`
        : opts.scenario.prompt;
      const genRes = await runGated({
        model: genModel,
        modelId,
        system: opts.arm === "solo-live" ? SOLO_SYSTEM : GENERATOR_SYSTEM,
        prompt: genPrompt,
        tools: WRITE_TOOLS,
        before: beforeHook,
        maxTurns: MAX_TURNS_GENERATE,
        execute: genExec,
        onTurn: ({ response }) => trackResponse(response),
      });
      denials += genRes.denials;
    } finally {
      genProbe.close();
    }

    const initialCheck = opts.scenario.grade(ws.dir);
    const initialPass = initialCheck.ok;

    // Phase 3: Separate Evaluator (skipped on `solo-live`)
    const evalState: { verdict: "approve" | "request_changes" | "none"; findings: string } = {
      verdict: "none",
      findings: "",
    };

    if (opts.arm !== "solo-live") {
      // Reset runtime store to canonical seed before evaluator runs `app_probe`.
      writeFileSync(join(ws.dir, "data/store.json"), createPulseboardFiles()["data/store.json"]!, "utf8");
      const evalProbe = new SyncProbeSession(ws.dir);
      try {
        const evalExec = createSyncWorkspaceExecutor({
          wsDir: ws.dir,
          readOnly: true,
          probe: evalProbe,
          onProbeCall: () => { probeCalls += 1; },
          onError: () => { errors += 1; },
        });
        const evalSystem =
          opts.arm === "eval-static-contract"
            ? EVAL_STATIC_SYSTEM
            : opts.arm === "eval-uncalibrated-live"
              ? EVAL_UNCALIBRATED_SYSTEM
              : EVAL_CALIBRATED_SYSTEM;
        const evalTools =
          opts.arm === "eval-static-contract"
            ? [...STATIC_READ_TOOLS, TOOL_SUBMIT_EVAL]
            : [...LIVE_EVAL_TOOLS, TOOL_SUBMIT_EVAL];
        const evalPrompt = [
          `Target route: ${opts.scenario.route}`,
          `User task:\n${opts.scenario.prompt}`,
          contractBlock ? `\n${contractBlock}` : "",
          "\nInspect and evaluate the implementation, then call `submit_evaluation`.",
        ].join("\n");

        await runGated({
          model: evalModel,
          modelId,
          system: evalSystem,
          prompt: evalPrompt,
          tools: evalTools,
          maxTurns: MAX_TURNS_EVALUATE,
          execute: (c) => (c.name === "submit_evaluation" ? "Evaluation recorded." : evalExec(c)),
          stopWhen: (r) => {
            const hit = r.content.find((b) => b.type === "tool_use" && b.name === "submit_evaluation");
            if (hit && hit.type === "tool_use") {
              const inp = (hit.input ?? {}) as { verdict?: unknown; findings?: unknown };
              evalState.verdict = inp.verdict === "request_changes" ? "request_changes" : "approve";
              evalState.findings = String(inp.findings ?? "");
              return "submit_evaluation";
            }
            return undefined;
          },
          onTurn: ({ response }) => trackResponse(response),
        });
      } finally {
        evalProbe.close();
      }

      // Phase 4: Revision round when evaluator requests changes
      if (evalState.verdict === "request_changes") {
        writeFileSync(join(ws.dir, "data/store.json"), createPulseboardFiles()["data/store.json"]!, "utf8");
        const revProbe = new SyncProbeSession(ws.dir);
        try {
          const revExec = createSyncWorkspaceExecutor({
            wsDir: ws.dir,
            readOnly: false,
            probe: revProbe,
            onProbeCall: () => { probeCalls += 1; },
            onError: () => { errors += 1; },
          });
          const revPrompt = [
            `Original task:\n${opts.scenario.prompt}`,
            contractBlock ? `\n${contractBlock}` : "",
            `\nAn independent evaluator requested changes with these findings:\n${evalState.findings || "(no details)"}`,
            "\nFix every verified defect, run `run_unit_tests`, and confirm live with `app_probe`.",
          ].join("\n");
          const revRes = await runGated({
            model: genModel,
            modelId,
            system: GENERATOR_SYSTEM,
            prompt: revPrompt,
            tools: WRITE_TOOLS,
            before: beforeHook,
            maxTurns: MAX_TURNS_REVISE,
            execute: revExec,
            onTurn: ({ response }) => trackResponse(response),
          });
          denials += revRes.denials;
        } finally {
          revProbe.close();
        }
      }
    }

    const { verdict } = evalState;
    const finalCheck = opts.arm === "solo-live" || verdict !== "request_changes" ? initialCheck : opts.scenario.grade(ws.dir);
    const pass = finalCheck.ok;

    return {
      arm: opts.arm,
      scenario: opts.scenario.id,
      pass,
      initial_pass: initialPass,
      verdict,
      caught_gap: !initialPass && verdict === "request_changes",
      fixed_gap: !initialPass && pass,
      false_alarm: initialPass && verdict === "request_changes",
      broke_passing: initialPass && !pass,
      contract_clauses: lockedClauses.length,
      probe_calls: probeCalls,
      turns: totalTurns,
      tool_calls: toolCalls,
      total_input_tokens: totalInputTokens,
      ...(!pass && finalCheck.reason ? { reason: finalCheck.reason.slice(0, 160) } : {}),
      api_usd: Number(totalCost.toFixed(6)),
      wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
      denials,
      errors,
    };
  } finally {
    ws.cleanup();
  }
}

export async function runEvaluatorContractSweep(opts: {
  runs: number;
  arms?: readonly EvaluatorContractArm[];
  scenarios?: readonly EvaluatorScenario[];
  modelId?: string;
  modelOverride?: Model;
  evaluatorModelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: EvaluatorContractRow[]; totalUsd: number }> {
  const arms = opts.arms ?? EVALUATOR_CONTRACT_ARMS;
  const scenarios = opts.scenarios ?? EVALUATOR_SCENARIOS;
  const modelId = opts.modelId ?? MODEL;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# evaluator-contract-sc075 · date=${today} · model=${modelId} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: EvaluatorContractRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runEvaluatorContractTrial({
          arm,
          scenario,
          modelId,
          modelOverride: opts.modelOverride,
          evaluatorModelOverride: opts.evaluatorModelOverride,
        });
        totalUsd += res.api_usd;
        const row: EvaluatorContractRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const initFail = ar.filter((r) => !r.initial_pass).length;
    const caught = ar.filter((r) => r.caught_gap).length;
    const fixed = ar.filter((r) => r.fixed_gap).length;
    const falseAlarms = ar.filter((r) => r.false_alarm).length;
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    const avgProbes = (ar.reduce((s, r) => s + r.probe_calls, 0) / Math.max(1, ar.length)).toFixed(1);
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} caughtGap=${caught}/${initFail} fixedGap=${fixed}/${initFail} falseAlarm=${falseAlarms}/${ar.length - initFail} avgInputTok=${avgTok} avgProbes=${avgProbes}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: EVALUATOR_CONTRACT_ARMS.join(",") },
      model: { type: "string", default: MODEL },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as EvaluatorContractArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runEvaluatorContractSweep({ runs, arms, modelId: values.model, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
