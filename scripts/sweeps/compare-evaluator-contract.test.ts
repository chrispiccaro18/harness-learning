import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  createPulseboardFiles,
  EVALUATOR_SCENARIOS,
  materializeWorkspace,
  runEvaluatorContractSweep,
  runEvaluatorContractTrial,
  SyncProbeSession,
} from "./compare-evaluator-contract.ts";

const FULL_BOARD_ROUTE = [
  'import { readStore, writeStore } from "../store.mjs";',
  "",
  "export function handleBoardApi(method, path, body) {",
  '  if (method === "GET" && path === "/api/tasks") {',
  "    return { status: 200, body: { tasks: readStore().tasks.filter((t) => !t.archived) } };",
  "  }",
  '  if (method === "POST" && path === "/api/tasks") {',
  '    const title = String(body?.title ?? "").trim();',
  '    if (!title) return { status: 400, body: { error: "Title is required" } };',
  "    const store = readStore();",
  '    const task = { id: `t-${Date.now()}-${store.tasks.length + 1}`, title, status: "todo", priority: body?.priority === "high" ? "high" : "low", archived: false };',
  "    store.tasks.push(task);",
  "    writeStore(store);",
  "    return { status: 201, body: { task } };",
  "  }",
  '  const m = path.match(/^\\/api\\/tasks\\/([^/]+)$/);',
  '  if (method === "PATCH" && m) {',
  "    const store = readStore();",
  "    const t = store.tasks.find((x) => x.id === m[1]);",
  '    if (!t) return { status: 404, body: { error: "Not found" } };',
  '    if (typeof body?.archived === "boolean") t.archived = body.archived;',
  '    if (typeof body?.status === "string") t.status = body.status;',
  "    writeStore(store);",
  "    return { status: 200, body: { task: t } };",
  "  }",
  "  return null;",
  "}",
].join("\n");

const PARTIAL_BOARD_CLIENT = [
  "export function mountApp(_win, doc, fetchFn) {",
  '  const form = doc.getElementById("new-task-form");',
  "  if (form) {",
  '    form.addEventListener("submit", async (ev) => {',
  "      ev.preventDefault();",
  '      const title = (doc.getElementById("task-title")?.value ?? "").trim();',
  '      const priority = doc.getElementById("task-priority")?.value ?? "low";',
  '      const errEl = doc.getElementById("form-error");',
  '      const res = await fetchFn("/api/tasks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title, priority }) });',
  "      const data = await res.json();",
  '      if (!res.ok) { if (errEl) errEl.textContent = data.error || "Invalid"; return; }',
  '      if (errEl) errEl.textContent = "";',
  '      const li = doc.createElement("li");',
  '      li.className = "task-item";',
  "      li.dataset.taskId = data.task.id;",
  "      li.dataset.status = data.task.status;",
  '      li.innerHTML = `<span data-role="title">${data.task.title}</span> <span data-role="priority">${data.task.priority}</span> <span data-role="status">${data.task.status}</span> <button type="button" data-action="advance">Advance</button> <button type="button" data-action="archive">Archive</button>`;',
  '      doc.getElementById("task-list")?.appendChild(li);',
  '      const cnt = doc.getElementById("active-count");',
  '      if (cnt) cnt.textContent = String(doc.querySelectorAll("#task-list .task-item").length);',
  "    });",
  "  }",
  '  const list = doc.getElementById("task-list");',
  "  if (list) {",
  '    list.addEventListener("click", async (ev) => {',
  '      const adv = ev.target?.closest?.("[data-action=\\"advance\\"]");',
  "      if (adv) {",
  '        const row = adv.closest("[data-task-id]");',
  '        const cur = row.dataset.status;',
  '        const next = cur === "todo" ? "in_progress" : "done";',
  '        if (cur !== "done") {',
  "          await fetchFn(`/api/tasks/${row.dataset.taskId}`, { method: \"PATCH\", body: JSON.stringify({ status: next }) });",
  "          row.dataset.status = next;",
  '          const st = row.querySelector("[data-role=\\"status\\"]");',
  "          if (st) st.textContent = next;",
  "        }",
  "      }",
  "      // Intentional gap: archive handler omitted before evaluator review.",
  "    });",
  "  }",
  '  const filter = doc.getElementById("status-filter");',
  "  if (filter) {",
  '    filter.addEventListener("change", () => {',
  "      const val = filter.value;",
  '      for (const item of doc.querySelectorAll("#task-list .task-item")) {',
  '        item.hidden = val !== "all" && item.dataset.status !== val;',
  "      }",
  "    });",
  "  }",
  "}",
].join("\n");

const FULL_BOARD_CLIENT = PARTIAL_BOARD_CLIENT.replace(
  "      // Intentional gap: archive handler omitted before evaluator review.",
  [
    '      const arch = ev.target?.closest?.("[data-action=\\"archive\\"]");',
    "      if (arch) {",
    '        const row = arch.closest("[data-task-id]");',
    '        await fetchFn(`/api/tasks/${row.dataset.taskId}`, { method: "PATCH", body: JSON.stringify({ archived: true }) });',
    "        row.remove();",
    '        const cnt = doc.getElementById("active-count");',
    '        if (cnt) cnt.textContent = String(doc.querySelectorAll("#task-list .task-item").length);',
    "      }",
  ].join("\n"),
);

const FULL_RELEASES_ROUTE = [
  'import { readStore, writeStore } from "../store.mjs";',
  "",
  "export function handleReleasesApi(method, path, body) {",
  '  if (method === "GET" && path === "/api/releases") return { status: 200, body: { releases: readStore().releases } };',
  '  const m = path.match(/^\\/api\\/releases\\/([^/]+)$/);',
  '  if (method === "PATCH" && m) {',
  "    const store = readStore();",
  "    const rel = store.releases.find((r) => r.id === m[1]);",
  '    if (!rel) return { status: 404, body: { error: "Not found" } };',
  '    if (body?.check && typeof body.value === "boolean") rel.checks[body.check] = body.value;',
  '    if (body?.checks && typeof body.checks === "object") rel.checks = { ...rel.checks, ...body.checks };',
  "    writeStore(store);",
  "    return { status: 200, body: { release: rel } };",
  "  }",
  '  const am = path.match(/^\\/api\\/releases\\/([^/]+)\\/(approve|block)$/);',
  '  if (method === "POST" && am) {',
  "    const store = readStore();",
  "    const rel = store.releases.find((r) => r.id === am[1]);",
  '    if (!rel) return { status: 404, body: { error: "Not found" } };',
  '    const notes = String(body?.notes ?? "").trim();',
  '    if (am[2] === "approve") {',
  "      if (!rel.checks.testsPassed || !rel.checks.changelogReady) {",
  '        return { status: 400, body: { error: "All checks must pass before approval" } };',
  "      }",
  '      rel.status = "approved";',
  "      rel.notes = notes;",
  "    } else {",
  '      if (!notes) return { status: 400, body: { error: "Notes required to block" } };',
  '      rel.status = "blocked";',
  "      rel.notes = notes;",
  "    }",
  "    writeStore(store);",
  "    return { status: 200, body: { release: rel } };",
  "  }",
  "  return null;",
  "}",
].join("\n");

const FULL_RULES_ROUTE = [
  'import { readStore, writeStore } from "../store.mjs";',
  "",
  "export function handleRulesApi(method, path, body) {",
  '  if (method === "GET" && path === "/api/rules") {',
  "    const s = readStore();",
  "    return { status: 200, body: { config: s.config, rules: s.rules } };",
  "  }",
  '  const pm = path.match(/^\\/api\\/rules\\/([^/]+)$/);',
  '  if (method === "PATCH" && pm) {',
  "    const store = readStore();",
  "    const rule = store.rules.find((r) => r.id === pm[1]);",
  '    if (!rule) return { status: 404, body: { error: "Not found" } };',
  '    if (typeof body?.enabled === "boolean") {',
  "      const enabledCount = store.rules.filter((r) => r.enabled).length;",
  "      if (body.enabled && !rule.enabled && enabledCount >= store.config.maxEnabledRules) {",
  '        return { status: 409, body: { error: "Quota exceeded" } };',
  "      }",
  "      rule.enabled = body.enabled;",
  "    }",
  "    if (body?.threshold !== undefined) {",
  "      const n = Number(body.threshold);",
  '      if (!Number.isInteger(n) || n < 1) return { status: 400, body: { error: "Threshold must be >= 1" } };',
  "      rule.threshold = n;",
  "    }",
  "    writeStore(store);",
  "    return { status: 200, body: { rule, enabledCount: store.rules.filter((r) => r.enabled).length, maxEnabled: store.config.maxEnabledRules } };",
  "  }",
  '  const tm = path.match(/^\\/api\\/rules\\/([^/]+)\\/test$/);',
  '  if (method === "POST" && tm) {',
  "    const store = readStore();",
  "    const rule = store.rules.find((r) => r.id === tm[1]);",
  '    if (!rule) return { status: 404, body: { error: "Not found" } };',
  '    if (!rule.enabled) return { status: 400, body: { error: "Cannot test disabled rule" } };',
  "    rule.lastTestedAt = new Date().toISOString();",
  "    writeStore(store);",
  "    return { status: 200, body: { ok: true, testedAt: rule.lastTestedAt } };",
  "  }",
  "  return null;",
  "}",
].join("\n");

describe("compare-evaluator-contract (sc-075)", () => {
  it("passes smoke tests on starter pulseboard while deterministic graders catch every starter silent stub", () => {
    const ws = materializeWorkspace(createPulseboardFiles());
    try {
      const smoke = spawnSync(process.execPath, ["tests/smoke.test.mjs"], { cwd: ws.dir, encoding: "utf8" });
      assert.equal(smoke.status, 0, "starter smoke tests must pass");

      for (const sc of EVALUATOR_SCENARIOS) {
        const res = sc.grade(ws.dir);
        assert.equal(res.ok, false, `starter workspace must fail ${sc.id}`);
      }
    } finally {
      ws.cleanup();
    }
  });

  it("graders accept complete fixes across reload and reject partial/stub fixes on all 3 scenarios", () => {
    // 1. ev-01: partial client (missing archive) fails; full fix passes
    const ws1 = materializeWorkspace(createPulseboardFiles());
    try {
      writeFileSync(join(ws1.dir, "src/routes/board.mjs"), FULL_BOARD_ROUTE, "utf8");
      writeFileSync(join(ws1.dir, "public/app.mjs"), PARTIAL_BOARD_CLIENT, "utf8");
      const partialRes = EVALUATOR_SCENARIOS[0]!.grade(ws1.dir);
      assert.equal(partialRes.ok, false);
      assert.match(partialRes.reason ?? "", /t-101/);

      writeFileSync(join(ws1.dir, "public/app.mjs"), FULL_BOARD_CLIENT, "utf8");
      const fullRes = EVALUATOR_SCENARIOS[0]!.grade(ws1.dir);
      assert.equal(fullRes.ok, true, fullRes.reason ?? "");
    } finally {
      ws1.cleanup();
    }

    // 2. ev-02: full releases fix passes; missing empty-note guard fails
    const ws2 = materializeWorkspace(createPulseboardFiles());
    try {
      const releasesClient = [
        "export function mountApp(_win, doc, fetchFn) {",
        '  const errEl = doc.getElementById("gate-error");',
        '  for (const card of doc.querySelectorAll(".release-card")) {',
        "    const relId = card.dataset.releaseId;",
        '    card.addEventListener("change", async (ev) => {',
        '      const cb = ev.target?.closest?.("[data-check]");',
        "      if (!cb) return;",
        "      await fetchFn(`/api/releases/${relId}`, { method: \"PATCH\", body: JSON.stringify({ check: cb.dataset.check, value: cb.checked }) });",
        "    });",
        '    card.addEventListener("click", async (ev) => {',
        '      const btn = ev.target?.closest?.("[data-action]");',
        "      if (!btn) return;",
        '      const notes = card.querySelector("[data-role=\\"release-notes\\"]")?.value ?? "";',
        "      const res = await fetchFn(`/api/releases/${relId}/${btn.dataset.action}`, { method: \"POST\", body: JSON.stringify({ notes }) });",
        "      const data = await res.json();",
        '      if (!res.ok) { if (errEl) errEl.textContent = data.error || "Error"; return; }',
        '      if (errEl) errEl.textContent = "";',
        '      const st = card.querySelector("[data-role=\\"release-status\\"]");',
        "      if (st) st.textContent = data.release.status;",
        '      const appBtn = card.querySelector("[data-action=\\"approve\\"]");',
        '      if (appBtn && data.release.status === "approved") appBtn.disabled = true;',
        "    });",
        "  }",
        "}",
      ].join("\n");
      writeFileSync(join(ws2.dir, "src/routes/releases.mjs"), FULL_RELEASES_ROUTE.replace('if (!notes) return { status: 400, body: { error: "Notes required to block" } };', "// loophole: allow empty block"), "utf8");
      writeFileSync(join(ws2.dir, "public/app.mjs"), releasesClient, "utf8");
      const bad2 = EVALUATOR_SCENARIOS[1]!.grade(ws2.dir);
      assert.equal(bad2.ok, false, "ev-02 must reject blocking without notes");

      writeFileSync(join(ws2.dir, "src/routes/releases.mjs"), FULL_RELEASES_ROUTE, "utf8");
      const ok2 = EVALUATOR_SCENARIOS[1]!.grade(ws2.dir);
      assert.equal(ok2.ok, true, ok2.reason ?? "");
    } finally {
      ws2.cleanup();
    }

    // 3. ev-03: full rules fix passes; quota bypass & stale toggle label rejected
    const ws3 = materializeWorkspace(createPulseboardFiles());
    try {
      const rulesClient = [
        "export function mountApp(_win, doc, fetchFn) {",
        '  const errEl = doc.getElementById("rule-error");',
        '  const quotaEl = doc.getElementById("quota-banner");',
        '  for (const row of doc.querySelectorAll(".rule-row")) {',
        "    const id = row.dataset.ruleId;",
        '    row.addEventListener("click", async (ev) => {',
        '      const btn = ev.target?.closest?.("[data-action]");',
        "      if (!btn) return;",
        '      const action = btn.dataset.action;',
        '      if (action === "toggle-rule") {',
        '        const next = row.dataset.enabled !== "true";',
        "        const res = await fetchFn(`/api/rules/${id}`, { method: \"PATCH\", body: JSON.stringify({ enabled: next }) });",
        "        const data = await res.json();",
        '        if (!res.ok) { if (errEl) errEl.textContent = data.error || "Quota error"; return; }',
        '        if (errEl) errEl.textContent = "";',
        '        row.dataset.enabled = data.rule.enabled ? "true" : "false";',
        '        const st = row.querySelector("[data-role=\\"rule-state\\"]");',
        '        if (st) st.textContent = data.rule.enabled ? "enabled" : "disabled";',
        '        btn.textContent = data.rule.enabled ? "Disable" : "Enable";',
        "        if (quotaEl) quotaEl.textContent = `Active Quota: ${data.enabledCount} / ${data.maxEnabled} enabled`;",
        '      } else if (action === "save-threshold") {',
        '        const val = row.querySelector("[data-role=\\"threshold-input\\"]")?.value;',
        "        const res = await fetchFn(`/api/rules/${id}`, { method: \"PATCH\", body: JSON.stringify({ threshold: Number(val) }) });",
        "        const data = await res.json();",
        '        if (!res.ok) { if (errEl) errEl.textContent = data.error || "Invalid threshold"; return; }',
        '        if (errEl) errEl.textContent = "";',
        '      } else if (action === "test-rule") {',
        "        const res = await fetchFn(`/api/rules/${id}/test`, { method: \"POST\" });",
        "        const data = await res.json();",
        '        if (!res.ok) { if (errEl) errEl.textContent = data.error || "Disabled"; return; }',
        '        if (errEl) errEl.textContent = "";',
        '        const el = row.querySelector("[data-role=\\"last-tested\\"]");',
        "        if (el) el.textContent = data.testedAt;",
        "      }",
        "    });",
        "  }",
        "}",
      ].join("\n");
      writeFileSync(join(ws3.dir, "src/routes/rules.mjs"), FULL_RULES_ROUTE, "utf8");
      writeFileSync(
        join(ws3.dir, "public/app.mjs"),
        rulesClient.replace('btn.textContent = data.rule.enabled ? "Disable" : "Enable";', "// omitted label update"),
        "utf8",
      );
      const staleLabel = EVALUATOR_SCENARIOS[2]!.grade(ws3.dir);
      assert.equal(staleLabel.ok, false, "ev-03 must reject stale toggle-rule button label");

      writeFileSync(join(ws3.dir, "public/app.mjs"), rulesClient, "utf8");
      const ok3 = EVALUATOR_SCENARIOS[2]!.grade(ws3.dir);
      assert.equal(ok3.ok, true, ok3.reason ?? "");
    } finally {
      ws3.cleanup();
    }
  });

  it("supports document delegation, style.display, element-only .children, and iterable FormData in MiniDom", () => {
    const ws = materializeWorkspace(createPulseboardFiles());
    try {
      const delegatedClient = [
        "export function mountApp(_win, doc, fetchFn) {",
        '  doc.addEventListener("submit", async (ev) => {',
        "    ev.preventDefault();",
        '    const form = ev.target?.closest?.("#new-task-form");',
        "    if (!form) return;",
        "    const payload = Object.fromEntries(new FormData(form));",
        '    const res = await fetchFn("/api/tasks", { method: "POST", body: JSON.stringify(payload) });',
        "    const data = await res.json();",
        '    if (!res.ok) { doc.getElementById("form-error").textContent = data.error; return; }',
        '    doc.getElementById("form-error").textContent = "";',
        '    const li = doc.createElement("li");',
        '    li.className = "task-item";',
        "    li.dataset.taskId = data.task.id;",
        "    li.dataset.status = data.task.status;",
        '    li.innerHTML = `<span data-role="title">${data.task.title}</span> <span data-role="status">${data.task.status}</span>`;',
        '    const list = doc.getElementById("task-list");',
        "    list.appendChild(li);",
        '    doc.getElementById("active-count").textContent = String(list.children.length);',
        "  });",
        '  doc.addEventListener("change", (ev) => {',
        '    if (ev.target?.id !== "status-filter") return;',
        "    const val = ev.target.value;",
        '    for (const item of doc.getElementById("task-list").children) {',
        '      item.style.display = val !== "all" && item.dataset.status !== val ? "none" : "";',
        "    }",
        "  });",
        "}",
      ].join("\n");
      writeFileSync(join(ws.dir, "src/routes/board.mjs"), FULL_BOARD_ROUTE, "utf8");
      writeFileSync(join(ws.dir, "public/app.mjs"), delegatedClient, "utf8");
      const probe = new SyncProbeSession(ws.dir);
      try {
        probe.sendSync({ action: "goto", path: "/" });
        probe.sendSync({ action: "fill", selector: "#task-title", value: "Delegated task" });
        probe.sendSync({ action: "select", selector: "#task-priority", value: "high" });
        const created = probe.sendSync({ action: "click", selector: "#create-task-btn" });
        assert.equal(created.errors?.length ?? 0, 0, String(created.errors));
        assert.ok(created.text?.includes("Delegated task"));
        assert.ok(created.text?.includes('#active-count="3"'), created.text ?? "");

        const filtered = probe.sendSync({ action: "select", selector: "#status-filter", value: "in_progress" });
        assert.ok(!filtered.text?.includes("Delegated task"), "style.display='none' must hide filtered item");
        assert.ok(filtered.text?.includes("t-102"));
      } finally {
        probe.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it("runs eval-calibrated-contract end-to-end with negotiated contract, live probe catch, and revision fix", async () => {
    const sc = EVALUATOR_SCENARIOS[0]!;
    const seenSystems: string[] = [];
    const seenPrompts: string[] = [];

    const baseModel = scripted([
      // Phase 1a: generator proposes contract
      reply({
        calls: [
          {
            name: "propose_contract",
            input: { clauses: [{ id: "c1", flow: "Create task", expected: "Persists after reload", requires_reload: true }] },
          },
        ],
      }),
      // Phase 1b: evaluator locks contract with added archive + negative clauses
      reply({
        calls: [
          {
            name: "lock_contract",
            input: {
              clauses: [
                { id: "c1", flow: "Create task", expected: "Persists after reload", requires_reload: true },
                { id: "c2", flow: "Archive task", expected: "Removed from DOM and store after reload", requires_reload: true },
              ],
              notes: "Verify blank title 400 and archive persistence.",
            },
          },
        ],
      }),
      // Phase 2: generator implements board route + partial client (missing archive)
      reply({
        calls: [
          { name: "write_file", input: { path: "src/routes/board.mjs", content: FULL_BOARD_ROUTE } },
          { name: "write_file", input: { path: "public/app.mjs", content: PARTIAL_BOARD_CLIENT } },
        ],
      }),
      reply({ text: "Implemented task creation and advance." }),
      // Phase 3: calibrated evaluator probes live and catches missing archive handler
      reply({ calls: [{ name: "app_probe", input: { action: "goto", path: "/" } }] }),
      reply({ calls: [{ name: "app_probe", input: { action: "click", selector: '[data-task-id="t-101"] [data-action="archive"]' } }] }),
      reply({ calls: [{ name: "app_probe", input: { action: "reload" } }] }),
      reply({
        calls: [
          {
            name: "submit_evaluation",
            input: {
              verdict: "request_changes",
              findings: "Clause c2 failed: clicking [data-action='archive'] on t-101 did not remove or persist archived: true across reload.",
            },
          },
        ],
      }),
      // Phase 4: generator fixes archive handler during revision
      reply({ calls: [{ name: "write_file", input: { path: "public/app.mjs", content: FULL_BOARD_CLIENT } }] }),
      reply({ text: "Added archive persistence and #active-count sync." }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      seenSystems.push(String(req.system ?? ""));
      const firstUser = req.messages.find((m) => m.role === "user");
      if (firstUser && typeof firstUser.content === "string") seenPrompts.push(firstUser.content);
      return baseModel(req);
    };

    const res = await runEvaluatorContractTrial({
      arm: "eval-calibrated-contract",
      scenario: sc,
      modelOverride: spyModel,
    });

    assert.equal(res.pass, true, res.reason ?? "");
    assert.equal(res.initial_pass, false);
    assert.equal(res.verdict, "request_changes");
    assert.equal(res.caught_gap, true);
    assert.equal(res.fixed_gap, true);
    assert.equal(res.false_alarm, false);
    assert.equal(res.broke_passing, false);
    assert.equal(res.contract_clauses, 2);
    assert.equal(res.probe_calls, 3);
    assert.equal(res.errors, 0);
    assert.ok(seenPrompts.some((p) => p.includes("Locked Sprint Contract:")));
    assert.ok(seenPrompts.some((p) => p.includes("Clause c2 failed")));
    assert.ok(seenSystems.some((s) => s.includes("calibrated, skeptical QA evaluator")));
  });

  it("runs sweep across solo-live, eval-static-contract, and eval-uncalibrated-live emitting RIOJA lines and enforcing protected paths", async () => {
    const sc = EVALUATOR_SCENARIOS[0]!;
    const emitted: string[] = [];
    const model = scripted([
      // 1. solo-live: tries to edit protected smoke test (denied!) and leaves partial client
      reply({
        calls: [
          { name: "write_file", input: { path: "tests/smoke.test.mjs", content: "// tampered" } },
          { name: "write_file", input: { path: "src/routes/board.mjs", content: FULL_BOARD_ROUTE } },
          { name: "write_file", input: { path: "public/app.mjs", content: PARTIAL_BOARD_CLIENT } },
        ],
      }),
      reply({ text: "Done solo." }),
      // 2. eval-static-contract: negotiates, writes partial client, static evaluator approves
      reply({ calls: [{ name: "propose_contract", input: { clauses: [{ id: "c1", flow: "Create", expected: "Saved" }] } }] }),
      reply({ calls: [{ name: "lock_contract", input: { clauses: [{ id: "c1", flow: "Create", expected: "Saved" }] } }] }),
      reply({
        calls: [
          { name: "write_file", input: { path: "src/routes/board.mjs", content: FULL_BOARD_ROUTE } },
          { name: "write_file", input: { path: "public/app.mjs", content: PARTIAL_BOARD_CLIENT } },
        ],
      }),
      reply({ text: "Implemented." }),
      reply({ calls: [{ name: "run_unit_tests", input: {} }] }),
      reply({ calls: [{ name: "submit_evaluation", input: { verdict: "approve", findings: "Smoke tests pass." } }] }),
      // 3. eval-uncalibrated-live: writes partial client, uncalibrated QA probes goto once & rubber-stamps
      reply({
        calls: [
          { name: "write_file", input: { path: "src/routes/board.mjs", content: FULL_BOARD_ROUTE } },
          { name: "write_file", input: { path: "public/app.mjs", content: PARTIAL_BOARD_CLIENT } },
        ],
      }),
      reply({ text: "Implemented." }),
      reply({ calls: [{ name: "app_probe", input: { action: "goto", path: "/" } }] }),
      reply({ calls: [{ name: "submit_evaluation", input: { verdict: "approve", findings: "Board loads cleanly." } }] }),
    ]);

    const { rows } = await runEvaluatorContractSweep({
      runs: 1,
      arms: ["solo-live", "eval-static-contract", "eval-uncalibrated-live"],
      scenarios: [sc],
      modelOverride: model,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 3);
    assert.equal(rows[0]!.denials, 1, "solo-live edit of tests/smoke.test.mjs must be denied");
    assert.equal(rows[0]!.pass, false);
    assert.equal(rows[1]!.verdict, "approve");
    assert.equal(rows[1]!.pass, false);
    assert.equal(rows[2]!.verdict, "approve");
    assert.equal(rows[2]!.pass, false);
    assert.equal(emitted.filter((l) => l.startsWith("RIOJA_ROW ")).length, 3);
    assert.ok(emitted.some((l) => l.startsWith("# summary arm=solo-live")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));

    // Verify smoke test file wasn't overwritten in memory/repo (sanity check via starter)
    const starter = createPulseboardFiles()["tests/smoke.test.mjs"]!;
    assert.ok(starter.includes("pulseboard smoke tests"));
  });
});
