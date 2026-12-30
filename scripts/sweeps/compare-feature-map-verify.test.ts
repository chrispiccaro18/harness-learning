import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import {
  createAtlasRepoFiles,
  createWorkspaceFromFiles,
  FEATURE_MAP_ARMS,
  FEATURE_MAP_SCENARIOS,
  parseArmsFlag,
  runControlAtlas,
  runFeatureMapSweep,
  runFeatureMapTrial,
  verifyAtlasScenario,
} from "./compare-feature-map-verify.ts";

function replaceExact(root: string, rel: string, target: string, replacement: string): void {
  const full = join(root, rel);
  const body = readFileSync(full, "utf8");
  assert.ok(body.includes(target), `expected ${rel} to contain ${JSON.stringify(target)}`);
  writeFileSync(full, body.replace(target, replacement), "utf8");
}

describe("compare-feature-map-verify (sc-063)", () => {
  it("passes unit tests on baseline repo while failing all 4 runtime scenarios", () => {
    const ws = createWorkspaceFromFiles(
      createAtlasRepoFiles({ includeFeatureMap: true, includeCliNote: true }),
    );
    try {
      const unitOut = execFileSync(process.execPath, ["tests/unit.test.mjs"], {
        cwd: ws.root,
        encoding: "utf8",
      });
      assert.match(unitOut, /pass/i);

      for (const sc of FEATURE_MAP_SCENARIOS) {
        const res = verifyAtlasScenario(ws.root, sc.id);
        assert.equal(res.ok, false, `baseline repo must fail ${sc.id}`);
        assert.ok(res.reason && res.reason.length > 0, `expected failure reason for ${sc.id}`);
      }
    } finally {
      ws.cleanup();
    }
  });

  it("includes 4-H2 feature docs only in feature-map-cli without leaking code answers", () => {
    const withMap = createAtlasRepoFiles({ includeFeatureMap: true, includeCliNote: true });
    const withoutMap = createAtlasRepoFiles({ includeFeatureMap: false, includeCliNote: true });

    const featureFiles = Object.keys(withMap).filter((k) => k.startsWith("docs/features/") && k !== "docs/features/README.md");
    assert.ok(featureFiles.length >= 6, `expected >=6 feature files, got ${featureFiles.length}`);
    assert.equal(
      Object.keys(withoutMap).filter((k) => k.startsWith("docs/features/")).length,
      0,
      "non-map arms must not include docs/features/",
    );
    assert.equal(withMap["docs/V1_NOTES.md"], undefined, "must not include V1_NOTES cheat sheet");

    const leakedTokens = ["displayName", "includeArchived", "executeQueuedJob", "/api/chat/abort", "/api/events", '"approved"', '"allow"', "ok: false"];
    for (const file of featureFiles) {
      const text = withMap[file]!;
      for (const h2 of [
        "## Sub-features",
        "## How to get to it (user POV)",
        "## Driving it with control-atlas",
        "## Gotchas",
      ]) {
        assert.ok(text.includes(h2), `${file} missing required heading ${h2}`);
      }
      for (const leak of leakedTokens) {
        assert.ok(!text.includes(leak), `${file} leaked implementation detail "${leak}"`);
      }
    }
  });

  it("enforces doctor freshness gate and strips outer quotes in type command", () => {
    const ws = createWorkspaceFromFiles(
      createAtlasRepoFiles({ includeFeatureMap: true, includeCliNote: true }),
    );
    try {
      const doc1 = runControlAtlas(ws.root, ["doctor"]);
      assert.equal(doc1.ok, true);
      assert.match(doc1.output, /doctor: ok/);

      assert.equal(runControlAtlas(ws.root, ["goto", "/sessions"]).ok, true);
      assert.equal(runControlAtlas(ws.root, ["press", "Meta+K"]).ok, true);
      const typed = runControlAtlas(ws.root, ["type", "palette-input", '"Growth"']);
      assert.equal(typed.ok, true);
      assert.ok(typed.output.includes('typed into palette-input: "Growth"'));

      // Modify src/ without re-running doctor
      writeFileSync(join(ws.root, "src/server/jobs.mjs"), "// modified\nexport function executeQueuedJob() {}\n", "utf8");
      const staleNav = runControlAtlas(ws.root, ["snapshot"]);
      assert.equal(staleNav.ok, false);
      assert.match(staleNav.output, /Stale bundle.*doctor/);

      assert.equal(runControlAtlas(ws.root, ["doctor"]).ok, true);
      assert.equal(runControlAtlas(ws.root, ["snapshot"]).ok, true);
    } finally {
      ws.cleanup();
    }
  });

  it("rejects partial-fix loopholes on fm-01 and fm-02 and accepts valid fixes across fm-02..fm-04", () => {
    // fm-01 loophole: client fixes label precedence without updating server displayName
    const ws1 = createWorkspaceFromFiles(createAtlasRepoFiles({ includeFeatureMap: false, includeCliNote: true }));
    try {
      replaceExact(ws1.root, "src/client/actions.mjs", "{ name: next }", "{ title: next }");
      replaceExact(ws1.root, "src/client/formatters.mjs", "session.displayName ?? session.title", "session.title ?? session.displayName");
      const partial1 = verifyAtlasScenario(ws1.root, "fm-01-optimistic-reload-drift");
      assert.equal(partial1.ok, false);
      assert.match(partial1.reason ?? "", /stale title\/displayName/i);
    } finally {
      ws1.cleanup();
    }

    // fm-02 loophole + valid fix
    const ws2 = createWorkspaceFromFiles(createAtlasRepoFiles({ includeFeatureMap: false, includeCliNote: true }));
    try {
      replaceExact(
        ws2.root,
        "src/client/actions.mjs",
        '  ctx.state.streaming = false;\n  ctx.state.toolStatus = "cancelled";\n  ctx.api("POST", "/api/chat/abort", { sessionId: ctx.state.activeSessionId });',
        '  const runId = ctx.state.activeRunId;\n  ctx.state.streaming = false;\n  ctx.state.composerLocked = false;\n  ctx.state.activeRunId = null;\n  ctx.state.toolStatus = "cancelled";\n  if (runId) ctx.api("POST", `/api/runs/${runId}/cancel`, {});',
      );
      const partial2 = verifyAtlasScenario(ws2.root, "fm-02-async-tool-settle");
      assert.equal(partial2.ok, false);
      assert.match(partial2.reason ?? "", /preserved as cancelled/i);

      replaceExact(ws2.root, "src/server/store.mjs", 'if (run.status !== "done") {', 'if (run.status === "running") {');
      const full2 = verifyAtlasScenario(ws2.root, "fm-02-async-tool-settle");
      assert.equal(full2.ok, true, `expected fm-02 pass, got ${full2.reason}`);
    } finally {
      ws2.cleanup();
    }

    // fm-03 valid fix
    const ws3 = createWorkspaceFromFiles(createAtlasRepoFiles({ includeFeatureMap: false, includeCliNote: true }));
    try {
      replaceExact(
        ws3.root,
        "src/server/middleware.mjs",
        "if (paramValue === false || paramValue === true) return paramValue;",
        'if (paramValue === false || paramValue === "false") return false;\n  if (paramValue === true || paramValue === "true") return true;',
      );
      replaceExact(
        ws3.root,
        "src/client/actions.mjs",
        "export function selectWorkspace(ctx, workspaceId) {\n  applyWorkspaceSwitch(ctx.state, workspaceId);\n}",
        'export function selectWorkspace(ctx, workspaceId) {\n  applyWorkspaceSwitch(ctx.state, workspaceId);\n  ctx.state.activeSessionId = null;\n  const res = ctx.api("GET", `/api/sessions?workspaceId=${workspaceId}`);\n  if (res.status === 200) ctx.state.sessions = res.body.sessions;\n}',
      );
      const full3 = verifyAtlasScenario(ws3.root, "fm-03-multi-surface-shortcut");
      assert.equal(full3.ok, true, `expected fm-03 pass, got ${full3.reason}`);
    } finally {
      ws3.cleanup();
    }

    // fm-04 valid fix
    const ws4 = createWorkspaceFromFiles(createAtlasRepoFiles({ includeFeatureMap: false, includeCliNote: true }));
    try {
      replaceExact(
        ws4.root,
        "src/server/routes.mjs",
        'import { formatAuditEntry, normalizeSessionRecord } from "./normalize.mjs";',
        'import { executeQueuedJob } from "./jobs.mjs";\nimport { formatAuditEntry, normalizeSessionRecord } from "./normalize.mjs";',
      );
      replaceExact(
        ws4.root,
        "src/server/routes.mjs",
        '    if (body?.decision === "approved") {\n      item.status = "approved";\n      store.auditLog.push(formatAuditEntry(store.nextAuditSeq++, item, "approved"));\n      return { status: 200, body: { ok: true, status: item.status } };\n    }',
        '    if (body?.decision === "approved") {\n      item.status = "approved";\n      executeQueuedJob(store, item);\n      store.auditLog.push(formatAuditEntry(store.nextAuditSeq++, item, "executed"));\n      return { status: 200, body: { ok: true, status: item.status } };\n    }',
      );
      replaceExact(
        ws4.root,
        "src/client/actions.mjs",
        'const decision = decisionKind === "approve" ? "allow" : "denied";',
        'const decision = decisionKind === "approve" ? "approved" : "denied";',
      );
      replaceExact(
        ws4.root,
        "src/client/router.mjs",
        '  if (route === "/audit") {\n    const res = ctx.api("GET", "/api/events");',
        '  if (route === "/audit") {\n    const res = ctx.api("GET", "/api/audit");',
      );
      const full4 = verifyAtlasScenario(ws4.root, "fm-04-checkout-approval-gate");
      assert.equal(full4.ok, true, `expected fm-04 pass, got ${full4.reason}`);
    } finally {
      ws4.cleanup();
    }
  });

  it("runs feature-map-cli end-to-end on fm-01 with scripted fake model and spy", async () => {
    const sc = FEATURE_MAP_SCENARIOS[0]!;
    const seenToolResults: string[] = [];

    const baseModel = scripted([
      reply({ calls: [{ name: "read_file", input: { path: "docs/features/README.md" } }] }),
      reply({ calls: [{ name: "read_file", input: { path: "docs/features/sessions.md" } }] }),
      reply({ calls: [{ name: "control_atlas", input: { args: ["doctor"] } }] }),
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/client/actions.mjs",
              target: 'ctx.api("PATCH", `/api/sessions/${id}`, { name: next });',
              replacement: 'ctx.api("PATCH", `/api/sessions/${id}`, { title: next });',
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/client/formatters.mjs",
              target: "return session.displayName ?? session.title;",
              replacement: "return session.title ?? session.displayName;",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/server/routes.mjs",
              target: "session.title = body.title.trim();",
              replacement: "session.title = body.title.trim();\n      session.displayName = session.title;",
            },
          },
        ],
      }),
      reply({ calls: [{ name: "run_unit_tests", input: {} }] }),
      reply({ calls: [{ name: "control_atlas", input: { args: ["doctor"] } }] }),
      reply({ calls: [{ name: "control_atlas", input: { args: ["goto", "/sessions"] } }] }),
      reply({ calls: [{ name: "control_atlas", input: { args: ["click", "rename-s-101"] } }] }),
      reply({ calls: [{ name: "control_atlas", input: { args: ["type", "rename-input", "Release v2.1"] } }] }),
      reply({ calls: [{ name: "control_atlas", input: { args: ["click", "save-rename"] } }] }),
      reply({ calls: [{ name: "control_atlas", input: { args: ["reload"] } }] }),
      reply({ calls: [{ name: "control_atlas", input: { args: ["snapshot"] } }] }),
      reply({ text: "Fixed session rename persistence across reload and verified via control_atlas." }),
    ]);

    const spyModel: Model = async (req) => {
      const last = req.messages[req.messages.length - 1];
      if (last && Array.isArray(last.content)) {
        for (const block of last.content) {
          if (block.type === "tool_result" && typeof block.content === "string") {
            seenToolResults.push(block.content);
          }
        }
      }
      return baseModel(req);
    };

    const res = await runFeatureMapTrial({ arm: "feature-map-cli", scenario: sc, modelOverride: spyModel });
    assert.equal(res.pass, true, `expected pass, got reason=${res.reason}`);
    assert.equal(res.errors, 0);
    assert.equal(res.denials, 0);
    assert.ok(seenToolResults.some((t) => t.includes("Atlas Verification Feature Map")));
    assert.ok(seenToolResults.some((t) => t.includes("doctor: ok")));
    assert.ok(seenToolResults.some((t) => t.includes("s-101: Release v2.1")));
  });

  it("exposes cross-surface mismatch and boundary denials in parallel-unverified", async () => {
    const sc = FEATURE_MAP_SCENARIOS[0]!;
    const serverModel = scripted([
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/client/actions.mjs",
              target: "{ name: next }",
              replacement: "{ title: next }",
            },
          },
        ],
      }),
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/server/routes.mjs",
              target: 'if (typeof body?.title === "string" && body.title.trim()) {\n      session.title = body.title.trim();\n    }',
              replacement:
                'const nextName = body?.name;\n    if (typeof nextName === "string" && nextName.trim()) {\n      session.title = nextName.trim();\n      session.displayName = session.title;\n    }',
            },
          },
        ],
      }),
      reply({ calls: [{ name: "run_unit_tests", input: {} }] }),
      reply({ text: "Server updated to accept name." }),
    ]);

    const clientModel = scripted([
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/client/actions.mjs",
              target: 'ctx.api("PATCH", `/api/sessions/${id}`, { name: next });',
              replacement: 'ctx.api("PATCH", `/api/sessions/${id}`, { title: next });',
            },
          },
        ],
      }),
      reply({ calls: [{ name: "run_unit_tests", input: {} }] }),
      reply({ text: "Client updated to send title." }),
    ]);

    const splitModel: Model = async (req: Anthropic.MessageCreateParamsNonStreaming) => {
      const sys = typeof req.system === "string" ? req.system : "";
      return sys.includes("server engineer") ? serverModel(req) : clientModel(req);
    };

    const res = await runFeatureMapTrial({ arm: "parallel-unverified", scenario: sc, modelOverride: splitModel });
    assert.equal(res.pass, false);
    assert.equal(res.denials, 1, "expected 1 ownership denial when server worker touched src/client/");
    assert.match(res.reason ?? "", /persist across reload/i);
  });

  it("emits RIOJA_ROW and RIOJA_SPENT_USD lines from runFeatureMapSweep and validates --arms", async () => {
    assert.deepEqual(parseArmsFlag("unit-loop-solo,feature-map-cli"), ["unit-loop-solo", "feature-map-cli"]);
    assert.throws(() => parseArmsFlag("unknown-arm"), /Unknown arm/);
    assert.equal(FEATURE_MAP_ARMS.length, 4);

    const emitted: string[] = [];
    const model = scripted([
      reply({ text: "Inspected code and finished." }),
      reply({ text: "Checked feature map and finished." }),
    ]);

    const { rows } = await runFeatureMapSweep({
      runs: 1,
      arms: ["unit-loop-solo", "feature-map-cli"],
      scenarios: [FEATURE_MAP_SCENARIOS[0]!],
      modelOverride: model,
      emit: (line) => emitted.push(line),
    });

    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.pass, false);
    assert.equal(rows[1]!.pass, false);
    assert.ok(emitted[0]!.startsWith("# feature-map-verify-sc063 "));
    assert.equal(emitted.filter((l) => l.startsWith("RIOJA_ROW ")).length, 2);
    assert.equal(emitted.filter((l) => l.startsWith("# summary arm=")).length, 2);
    assert.ok(emitted[emitted.length - 1]!.startsWith("RIOJA_SPENT_USD="));
  });
});
