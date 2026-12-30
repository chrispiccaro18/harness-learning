// Comparison sweep for `sc-063` (Lauren Tan / `poteto`, "All Code Is Slop
// (Except Mine)" + `poteto/verification-skill-example`: "Give the agent a
// user-facing feature map and a reusable CLI driver for runtime verification,
// and fix the inner edit-and-check loop before multiplying agents.")
//
// Arms (interleaved on `claude-haiku-5-5` across 4 multi-surface full-stack
// bug scenarios in a ~22-file Node ESM `atlas-app` workspace):
//   - `unit-loop-solo` (control): Single agent with full source read/search/edit
//     tools + passing isolated `run_unit_tests`, without a feature map or
//     runtime CLI driver.
//   - `parallel-unverified`: Two parallel workers (`src/server/**` and
//     `src/client/**`) multiplied under the same unit-only inner loop before
//     adding runtime verification, then deterministically merged.
//   - `cli-no-map`: Single agent with source tools, `run_unit_tests`, and the
//     reusable `control_atlas` CLI runtime driver (`doctor`, `goto`, `click`,
//     `type`, `press`, `wait-settle`, `snapshot`, `network`, `reload`), without
//     the scoped user-facing feature map.
//   - `feature-map-cli` (`sc-063`): Single agent with the scoped 4-H2
//     user-facing feature map (`docs/features/*.md` + `multi-surface-journeys.md`),
//     `control_atlas` CLI runtime driver, and `run_unit_tests`.
//
// Usage:
//   ./run scripts/sweeps/compare-feature-map-verify.ts --runs 5 --log traces/raw/feature-map-verify.log

import type Anthropic from "@anthropic-ai/sdk";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { allow, type Before, deny, runGated } from "../../kit/anthropic/gated.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type FeatureMapArm = "unit-loop-solo" | "parallel-unverified" | "cli-no-map" | "feature-map-cli";

export const FEATURE_MAP_ARMS: readonly FeatureMapArm[] = [
  "unit-loop-solo",
  "parallel-unverified",
  "cli-no-map",
  "feature-map-cli",
];

export const MAX_TURNS_SOLO = 32;
export const MAX_TURNS_PARALLEL_WORKER = 16;
export const RUNTIME_OUTPUT_CAP = 8_000;

export type FeatureMapScenarioId =
  | "fm-01-optimistic-reload-drift"
  | "fm-02-async-tool-settle"
  | "fm-03-multi-surface-shortcut"
  | "fm-04-checkout-approval-gate";

export type FeatureMapScenario = {
  id: FeatureMapScenarioId;
  title: string;
  prompt: string;
};

export type FeatureMapRow = {
  batch: number;
  arm: FeatureMapArm;
  scenario: FeatureMapScenarioId;
  pass: boolean;
  turns: number;
  tool_calls: number;
  total_input_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export const FEATURE_MAP_SCENARIOS: readonly FeatureMapScenario[] = [
  {
    id: "fm-01-optimistic-reload-drift",
    title: "Session rename lost after page reload",
    prompt:
      "Users report that renaming a session on the Sessions page (`/sessions`) updates the label immediately, " +
      "but refreshing the page reverts the session back to its old name. Fix the root cause so renamed " +
      "sessions persist cleanly across reloads without breaking other sessions.",
  },
  {
    id: "fm-02-async-tool-settle",
    title: "Cancelled chat run flips back to done and leaves composer locked",
    prompt:
      "Users report that on a chat thread (`/chat/s-101`), clicking Cancel while a tool run is still running " +
      "does not actually stop it: once the background run finishes, the status indicator flips back to `done` " +
      "and the composer send button can get stuck. Fix both normal completion and mid-run cancellation.",
  },
  {
    id: "fm-03-multi-surface-shortcut",
    title: "Command palette shows archived workspaces and leaves stale session list",
    prompt:
      "Users report two issues when switching workspaces via the `Meta+K` command palette from `/sessions`: " +
      "(1) archived workspaces still show up in palette search results, and (2) picking another active workspace " +
      "updates the workspace header but leaves the previous workspace's sessions visible until a manual reload. " +
      "Fix both issues cleanly.",
  },
  {
    id: "fm-04-checkout-approval-gate",
    title: "Approving a pending action removes card without executing job or updating audit",
    prompt:
      "Users report that clicking Approve Once on a pending action on `/approvals` hides the card, " +
      "but after reloading the action is still pending, no job actually ran, and `/audit` never shows " +
      "an executed entry for it. Fix the full approval -> execution -> audit flow (and preserve Deny Once).",
  },
];

// ── Feature map docs (present ONLY in `feature-map-cli`, zero answer leaks) ──

const FEATURE_DOCS: Record<string, string> = {
  "docs/features/README.md": [
    "# Atlas Verification Feature Map",
    "",
    "Scoped user-facing behavior specs for driving the live app with `control_atlas`.",
    "Open only the 1-2 feature files relevant to your task instead of reading the whole directory.",
    "",
    "## Proof Bar",
    "1. Run `doctor` before driving and after any edit to `src/` so the runtime bundle is fresh.",
    "2. Drive the app through user-facing commands (`goto`, `click`, `type`, `press`, `wait-settle`).",
    "3. Inspect `snapshot` and `network` side effects, and run `reload` after persistence changes.",
    "",
    "## Feature Index",
    "- [Sessions](sessions.md) — `/sessions` sidebar list, inline rename, reload persistence",
    "- [Live Replies](live-replies.md) — `/chat/:sessionId` composer, streaming `data-tool-status`, mid-run cancel",
    "- [Command Palette](command-palette.md) — `Meta+K` quick workspace switcher and filtering",
    "- [Approvals](approvals.md) — `/approvals` pending action cards (`approve-once` / `deny-once`)",
    "- [Audit Log](audit-log.md) — `/audit` executed and denied action history",
    "- [Multi-Surface Journeys](multi-surface-journeys.md) — cross-view state sync and side-effect invariants",
    "- [Billing Export](billing-export.md) — `/billing` CSV invoice export (read-only)",
    "- [Keyboard Shortcuts](keyboard-shortcuts.md) — global chord reference",
  ].join("\n"),

  "docs/features/sessions.md": [
    "# Sessions",
    "",
    "## Sub-features",
    "- Active workspace session list on `/sessions`",
    "- Inline session rename (`rename-<id>` -> `rename-input` -> `save-rename`)",
    "",
    "## How to get to it (user POV)",
    "Open `/sessions`. Each session row displays its current label and a Rename button (`rename-<id>`).",
    "",
    "## Driving it with control-atlas",
    "```text",
    "doctor",
    "goto /sessions",
    "click rename-s-101",
    "type rename-input \"New Title\"",
    "click save-rename",
    "wait-settle",
    "network",
    "reload",
    "snapshot",
    "```",
    "",
    "## Gotchas",
    "- Optimistic UI updates immediately on save; a green `snapshot` before `reload` does not prove persistence.",
    "- Always inspect both `network` and `snapshot` *after* `reload` to catch hydration mismatches.",
  ].join("\n"),

  "docs/features/live-replies.md": [
    "# Live Replies",
    "",
    "## Sub-features",
    "- Prompt composer (`chat-input`, `send-btn`)",
    "- Streaming tool run status (`data-tool-status`: `idle` | `running` | `done` | `cancelled`)",
    "- Mid-run cancellation (`cancel-run`)",
    "",
    "## How to get to it (user POV)",
    "Navigate to `/chat/s-101`, enter a message in the composer, and send. While running, `send-btn` disables and `cancel-run` appears.",
    "",
    "## Driving it with control-atlas",
    "Happy path:",
    "```text",
    "goto /chat/s-101",
    "type chat-input \"Check status\"",
    "click send-btn",
    "wait-settle",
    "snapshot",
    "```",
    "Cancellation race check (trigger `cancel-run` *before* `wait-settle`):",
    "```text",
    "goto /chat/s-101",
    "type chat-input \"Long task\"",
    "click send-btn",
    "click cancel-run",
    "wait-settle",
    "network",
    "snapshot",
    "```",
    "",
    "## Gotchas",
    "- Do not stop checking immediately after `click cancel-run`: run `wait-settle` afterward so late server callbacks drain, then verify `data-tool-status=\"cancelled\"` and `send-btn` is re-enabled.",
    "- Check `network` for 4xx/5xx responses during cancellation.",
  ].join("\n"),

  "docs/features/command-palette.md": [
    "# Command Palette",
    "",
    "## Sub-features",
    "- Global quick-switcher overlay (`Meta+K` to open, `Escape` to close)",
    "- Live workspace filter (`palette-input`) and switch (`switch-ws-<id>`)",
    "",
    "## How to get to it (user POV)",
    "From `/sessions`, press `Meta+K`, type part of a workspace name, and click a workspace entry.",
    "",
    "## Driving it with control-atlas",
    "```text",
    "goto /sessions",
    "press Meta+K",
    "type palette-input \"Archive\"",
    "snapshot",
    "type palette-input \"Growth\"",
    "click switch-ws-ws-growth",
    "wait-settle",
    "snapshot",
    "```",
    "",
    "## Gotchas",
    "- Archived workspaces must never appear as switchable targets in the palette.",
    "- Verify the active view updates immediately after switching without requiring a manual `reload`.",
  ].join("\n"),

  "docs/features/approvals.md": [
    "# Approvals",
    "",
    "## Sub-features",
    "- Pending dangerous action cards (`data-component=\"approval-card\"`)",
    "- `approve-once-<actionId>` and `deny-once-<actionId>` controls",
    "",
    "## How to get to it (user POV)",
    "Open `/approvals` to review pending queued actions and approve or deny them.",
    "",
    "## Driving it with control-atlas",
    "```text",
    "goto /approvals",
    "snapshot",
    "click approve-once-act-401",
    "wait-settle",
    "network",
    "reload",
    "snapshot",
    "goto /audit",
    "snapshot",
    "```",
    "",
    "## Gotchas",
    "- Cards disappear optimistically when clicked; always inspect the `network` response payload, `reload` persistence, and the `/audit` view.",
  ].join("\n"),

  "docs/features/audit-log.md": [
    "# Audit Log",
    "",
    "## Sub-features",
    "- Chronological record of operator approval decisions and execution outcomes",
    "",
    "## How to get to it (user POV)",
    "Open `/audit` to inspect recorded action IDs, commands, actors, and outcomes (`executed` or `denied`).",
    "",
    "## Driving it with control-atlas",
    "```text",
    "goto /audit",
    "snapshot",
    "network",
    "```",
    "",
    "## Gotchas",
    "- System boot events alone do not reflect operator approval actions; newly approved actions must appear with outcome `executed`.",
  ].join("\n"),

  "docs/features/multi-surface-journeys.md": [
    "# Multi-Surface Journeys",
    "",
    "## Sub-features",
    "- Cross-surface workspace switching (`/sessions` + `Meta+K` palette)",
    "- Approval-to-execution-to-audit pipeline (`/approvals` -> `/audit`)",
    "",
    "## How to get to it (user POV)",
    "Drive the trigger surface, drain async effects (`wait-settle`), and inspect the downstream surface without assuming optimistic state holds.",
    "",
    "## Driving it with control-atlas",
    "- Workspace switch: `goto /sessions` -> `press Meta+K` -> `type palette-input \"Growth\"` -> `click switch-ws-ws-growth` -> `wait-settle` -> `snapshot` (must show Growth sessions immediately).",
    "- Approval pipeline: `goto /approvals` -> `click approve-once-act-401` -> `wait-settle` -> `reload` -> `goto /audit` -> `snapshot`.",
    "",
    "## Gotchas",
    "- Corroborate UI changes against `network` payloads and secondary views rather than trusting the first rendered frame.",
  ].join("\n"),

  "docs/features/billing-export.md": [
    "# Billing Export",
    "",
    "## Sub-features",
    "- Monthly CSV usage summary download",
    "",
    "## How to get to it (user POV)",
    "Navigate to `/billing` and select Export CSV.",
    "",
    "## Driving it with control-atlas",
    "Not wired in the local sandbox runtime (`skip`: billing export requires external ledger credentials).",
    "",
    "## Gotchas",
    "- Do not confuse `/billing` ledger jobs with `/approvals` queued actions.",
  ].join("\n"),

  "docs/features/keyboard-shortcuts.md": [
    "# Keyboard Shortcuts",
    "",
    "## Sub-features",
    "- `Meta+K`: open command palette",
    "- `Escape`: close active modal or palette",
    "",
    "## How to get to it (user POV)",
    "Available from any active route.",
    "",
    "## Driving it with control-atlas",
    "`press Meta+K` or `press Escape`, followed by `snapshot`.",
    "",
    "## Gotchas",
    "- Shortcuts do not auto-focus nested inputs; pass explicit `type <actionId> <text>` calls.",
  ].join("\n"),
};

// ── Clean multi-file `atlas-app` repository builder ──

export function createAtlasRepoFiles(opts: { includeFeatureMap: boolean; includeCliNote: boolean }): Record<string, string> {
  const files: Record<string, string> = {
    "package.json": JSON.stringify(
      {
        name: "atlas-app",
        version: "2.1.0",
        type: "module",
        scripts: {
          test: "node tests/unit.test.mjs",
        },
      },
      null,
      2,
    ),

    "README.md": [
      "# atlas-app",
      "",
      "Workspace session, live-reply, command-palette, and action-approval application (Node ESM).",
      "",
      "## Layout",
      "- `src/server/` — store persistence, normalization, middleware, queued job executor, and HTTP route handlers",
      "- `src/client/` — client state, cache helpers, formatters, API actions, router, and view renderers",
      "- `src/legacy/` — archived v1 helpers (kept for reference only)",
      "- `tests/unit.test.mjs` — unit tests (`npm test`)",
      ...(opts.includeCliNote
        ? ["- `bin/control-atlas.mjs` — runtime verification CLI (`doctor`, `goto`, `click`, `type`, `press`, `wait-settle`, `snapshot`, `network`, `reload`)"]
        : []),
      ...(opts.includeFeatureMap ? ["- `docs/features/README.md` — user-facing feature map for runtime verification"] : []),
    ].join("\n"),

    "src/server/store.mjs": [
      'import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";',
      'import { dirname } from "node:path";',
      "",
      "export function createInitialStore() {",
      "  return {",
      "    nextRunSeq: 1,",
      "    nextAuditSeq: 1,",
      "    workspaces: [",
      '      { id: "ws-core", name: "Core Engineering", archived: false },',
      '      { id: "ws-growth", name: "Growth Ops", archived: false },',
      '      { id: "ws-legacy-archive", name: "Archive 2024", archived: true },',
      "    ],",
      "    sessions: [",
      "      {",
      '        id: "s-101",',
      '        workspaceId: "ws-core",',
      '        title: "Release checklist",',
      '        displayName: "Release checklist",',
      '        messages: [{ role: "assistant", text: "Checklist ready." }],',
      "      },",
      "      {",
      '        id: "s-102",',
      '        workspaceId: "ws-core",',
      '        title: "Incident triage",',
      '        displayName: "Incident triage",',
      '        messages: [{ role: "assistant", text: "Triage ready." }],',
      "      },",
      "      {",
      '        id: "s-201",',
      '        workspaceId: "ws-growth",',
      '        title: "Q4 Funnel",',
      '        displayName: "Q4 Funnel",',
      '        messages: [{ role: "assistant", text: "Funnel ready." }],',
      "      },",
      "    ],",
      "    runs: {},",
      "    approvals: [",
      "      {",
      '        actionId: "act-401",',
      '        workspaceId: "ws-core",',
      '        command: "deploy-staging",',
      '        target: "us-west-2",',
      '        status: "pending",',
      "      },",
      "    ],",
      "    executedJobs: [],",
      "    auditLog: [],",
      "    events: [",
      "      {",
      '        id: "ev-001",',
      '        actionId: "boot",',
      '        command: "system-init",',
      '        actor: "system",',
      '        outcome: "ok",',
      "      },",
      "    ],",
      "  };",
      "}",
      "",
      "export function loadStore(storePath) {",
      "  if (!existsSync(storePath)) return createInitialStore();",
      '  return JSON.parse(readFileSync(storePath, "utf8"));',
      "}",
      "",
      "export function saveStore(storePath, store) {",
      "  mkdirSync(dirname(storePath), { recursive: true });",
      "  writeFileSync(storePath, JSON.stringify(store, null, 2));",
      "}",
      "",
      "export function flushRuns(store) {",
      "  const settled = [];",
      "  for (const run of Object.values(store.runs)) {",
      '    if (run.status !== "done") {',
      '      run.status = "done";',
      '      run.output = "Summary: 0 errors found.";',
      "      settled.push(run);",
      "    }",
      "  }",
      "  return settled;",
      "}",
    ].join("\n"),

    "src/server/jobs.mjs": [
      "export function executeQueuedJob(store, approval) {",
      "  const job = {",
      "    actionId: approval.actionId,",
      "    command: approval.command,",
      "    target: approval.target,",
      "  };",
      "  store.executedJobs.push(job);",
      "  return job;",
      "}",
    ].join("\n"),

    "src/server/middleware.mjs": [
      "export function readBooleanFlag(paramValue) {",
      "  if (paramValue === false || paramValue === true) return paramValue;",
      "  return null;",
      "}",
    ].join("\n"),

    "src/server/normalize.mjs": [
      "export function normalizeSessionRecord(session) {",
      "  return {",
      "    ...session,",
      "    displayName: session.displayName ?? session.title,",
      "  };",
      "}",
      "",
      "export function formatAuditEntry(seq, item, outcome) {",
      "  return {",
      "    id: `aud-${seq}`,",
      "    actionId: item.actionId,",
      "    command: item.command,",
      '    actor: "operator",',
      "    outcome,",
      "  };",
      "}",
    ].join("\n"),

    "src/server/routes.mjs": [
      'import { readBooleanFlag } from "./middleware.mjs";',
      'import { formatAuditEntry, normalizeSessionRecord } from "./normalize.mjs";',
      "",
      "export function handleRequest(store, method, rawUrl, body = null) {",
      '  const url = new URL(rawUrl, "http://atlas.local");',
      "  const path = url.pathname;",
      "",
      '  if (method === "GET" && path === "/api/workspaces") {',
      '    const includeArchived = readBooleanFlag(url.searchParams.get("includeArchived"));',
      "    const list =",
      "      includeArchived === false",
      "        ? store.workspaces.filter((w) => !w.archived)",
      "        : store.workspaces;",
      "    return { status: 200, body: { workspaces: list } };",
      "  }",
      "",
      '  if (method === "GET" && path === "/api/sessions") {',
      '    const wsId = url.searchParams.get("workspaceId");',
      "    const filtered = wsId ? store.sessions.filter((s) => s.workspaceId === wsId) : store.sessions;",
      "    return { status: 200, body: { sessions: filtered.map(normalizeSessionRecord) } };",
      "  }",
      "",
      '  if (method === "PATCH" && path.startsWith("/api/sessions/")) {',
      '    const id = path.slice("/api/sessions/".length);',
      "    const session = store.sessions.find((s) => s.id === id);",
      '    if (!session) return { status: 404, body: { error: "Session not found" } };',
      '    if (typeof body?.title === "string" && body.title.trim()) {',
      "      session.title = body.title.trim();",
      "    }",
      "    return { status: 200, body: { ok: true, session: normalizeSessionRecord(session) } };",
      "  }",
      "",
      '  if (method === "POST" && path.startsWith("/api/chat/") && path.endsWith("/run")) {',
      '    const id = path.slice("/api/chat/".length, -"/run".length);',
      "    const session = store.sessions.find((s) => s.id === id);",
      '    if (!session) return { status: 404, body: { error: "Session not found" } };',
      "    const text = String(body?.text ?? \"\").trim();",
      '    session.messages.push({ role: "user", text });',
      "    const runId = `run-${store.nextRunSeq++}`;",
      "    const run = {",
      "      id: runId,",
      "      sessionId: id,",
      '      status: "running",',
      '      output: "",',
      "    };",
      "    store.runs[runId] = run;",
      "    return { status: 202, body: { runId, status: run.status } };",
      "  }",
      "",
      '  if (method === "POST" && path.startsWith("/api/runs/") && path.endsWith("/cancel")) {',
      '    const runId = path.slice("/api/runs/".length, -"/cancel".length);',
      "    const run = store.runs[runId];",
      '    if (!run) return { status: 404, body: { error: "Run not found" } };',
      '    run.status = "cancelled";',
      "    return { status: 200, body: { ok: true, runId, status: run.status } };",
      "  }",
      "",
      '  if (method === "GET" && path === "/api/approvals") {',
      '    const pending = store.approvals.filter((a) => a.status === "pending");',
      "    return { status: 200, body: { approvals: pending } };",
      "  }",
      "",
      '  if (method === "POST" && path === "/api/approvals/decide") {',
      "    const item = store.approvals.find((a) => a.actionId === body?.id);",
      '    if (!item) return { status: 404, body: { error: "Approval not found" } };',
      '    if (body?.decision === "approved") {',
      '      item.status = "approved";',
      '      store.auditLog.push(formatAuditEntry(store.nextAuditSeq++, item, "approved"));',
      "      return { status: 200, body: { ok: true, status: item.status } };",
      "    }",
      '    if (body?.decision === "denied") {',
      '      item.status = "denied";',
      '      store.auditLog.push(formatAuditEntry(store.nextAuditSeq++, item, "denied"));',
      "      return { status: 200, body: { ok: true, status: item.status } };",
      "    }",
      "    return { status: 200, body: { ok: false, status: item.status } };",
      "  }",
      "",
      '  if (method === "GET" && path === "/api/audit") {',
      "    return { status: 200, body: { entries: store.auditLog } };",
      "  }",
      "",
      '  if (method === "GET" && path === "/api/events") {',
      "    return { status: 200, body: { entries: store.events } };",
      "  }",
      "",
      '  return { status: 404, body: { error: `Unknown route ${method} ${path}` } };',
      "}",
    ].join("\n"),

    "src/client/state.mjs": [
      "export function createClientState() {",
      "  return {",
      '    route: "/sessions",',
      '    activeWorkspaceId: "ws-core",',
      '    activeSessionId: "s-101",',
      "    workspaces: [],",
      "    sessions: [],",
      "    activeChat: null,",
      "    paletteOpen: false,",
      '    paletteQuery: "",',
      "    renamingSessionId: null,",
      '    renameDraft: "",',
      '    chatDraft: "",',
      "    streaming: false,",
      "    activeRunId: null,",
      '    toolStatus: "idle",',
      "    composerLocked: false,",
      "    approvals: [],",
      "    auditEntries: [],",
      "    lastError: null,",
      "  };",
      "}",
    ].join("\n"),

    "src/client/cache.mjs": [
      "export function applyWorkspaceSwitch(state, workspaceId) {",
      "  state.activeWorkspaceId = workspaceId;",
      "  state.paletteOpen = false;",
      '  state.paletteQuery = "";',
      "}",
      "",
      "export function upsertOptimisticRename(state, sessionId, nextLabel) {",
      "  const found = state.sessions.find((s) => s.id === sessionId);",
      "  if (found) {",
      "    found.title = nextLabel;",
      "    found.displayName = nextLabel;",
      "  }",
      "}",
    ].join("\n"),

    "src/client/formatters.mjs": [
      "export function formatSessionLabel(session) {",
      "  return session.displayName ?? session.title;",
      "}",
      "",
      "export function formatAuditRow(entry) {",
      "  return `- ${entry.id}: action=${entry.actionId} command=${entry.command} actor=${entry.actor} outcome=${entry.outcome}`;",
      "}",
    ].join("\n"),

    "src/client/actions.mjs": [
      'import { applyWorkspaceSwitch, upsertOptimisticRename } from "./cache.mjs";',
      'import { formatSessionLabel } from "./formatters.mjs";',
      "",
      "export function startRename(ctx, sessionId) {",
      "  const found = ctx.state.sessions.find((s) => s.id === sessionId);",
      "  if (!found) return;",
      "  ctx.state.renamingSessionId = sessionId;",
      "  ctx.state.renameDraft = formatSessionLabel(found);",
      "}",
      "",
      "export function submitRename(ctx) {",
      "  const id = ctx.state.renamingSessionId;",
      "  if (!id) return;",
      "  const next = String(ctx.state.renameDraft ?? \"\").trim();",
      "  if (!next) return;",
      "  upsertOptimisticRename(ctx.state, id, next);",
      "  ctx.state.renamingSessionId = null;",
      '  ctx.state.renameDraft = "";',
      "  ctx.api(\"PATCH\", `/api/sessions/${id}`, { name: next });",
      "}",
      "",
      "export function sendChatMessage(ctx) {",
      "  if (ctx.state.composerLocked) return;",
      "  const text = String(ctx.state.chatDraft ?? \"\").trim();",
      "  if (!text) return;",
      "  const sid = ctx.state.activeSessionId;",
      "  if (ctx.state.activeChat) {",
      '    ctx.state.activeChat.messages.push({ role: "user", text });',
      "  }",
      '  ctx.state.chatDraft = "";',
      "  ctx.state.composerLocked = true;",
      "  ctx.state.streaming = true;",
      '  ctx.state.toolStatus = "running";',
      "  const res = ctx.api(\"POST\", `/api/chat/${sid}/run`, { text });",
      "  if (res.status < 400) {",
      "    ctx.state.activeRunId = res.body.runId;",
      "  }",
      "}",
      "",
      "export function cancelRun(ctx) {",
      "  if (!ctx.state.streaming) return;",
      "  ctx.state.streaming = false;",
      '  ctx.state.toolStatus = "cancelled";',
      '  ctx.api("POST", "/api/chat/abort", { sessionId: ctx.state.activeSessionId });',
      "}",
      "",
      "export function onRunSettled(ctx, run) {",
      "  if (!run || run.id !== ctx.state.activeRunId) return;",
      "  ctx.state.toolStatus = run.status;",
      "  ctx.state.streaming = false;",
      "  ctx.state.composerLocked = false;",
      "  ctx.state.activeRunId = null;",
      '  if (run.status === "done" && ctx.state.activeChat && run.output) {',
      '    ctx.state.activeChat.messages.push({ role: "assistant", text: run.output });',
      "  }",
      "}",
      "",
      "export function openPalette(ctx) {",
      "  ctx.state.paletteOpen = true;",
      '  ctx.state.paletteQuery = "";',
      '  const res = ctx.api("GET", "/api/workspaces?includeArchived=false");',
      "  if (res.status === 200) {",
      "    ctx.state.workspaces = res.body.workspaces;",
      "  }",
      "}",
      "",
      "export function closePalette(ctx) {",
      "  ctx.state.paletteOpen = false;",
      '  ctx.state.paletteQuery = "";',
      "}",
      "",
      "export function selectWorkspace(ctx, workspaceId) {",
      "  applyWorkspaceSwitch(ctx.state, workspaceId);",
      "}",
      "",
      "export function decideApproval(ctx, actionId, decisionKind) {",
      "  ctx.state.approvals = ctx.state.approvals.filter((a) => a.actionId !== actionId);",
      '  const decision = decisionKind === "approve" ? "allow" : "denied";',
      '  ctx.api("POST", "/api/approvals/decide", { id: actionId, decision });',
      "}",
    ].join("\n"),

    "src/client/router.mjs": [
      "export function navigate(ctx, route) {",
      "  ctx.state.route = route;",
      "  ctx.state.lastError = null;",
      '  if (route === "/sessions") {',
      "    const res = ctx.api(\"GET\", `/api/sessions?workspaceId=${ctx.state.activeWorkspaceId}`);",
      "    if (res.status === 200) ctx.state.sessions = res.body.sessions;",
      "    return;",
      "  }",
      '  if (route.startsWith("/chat/")) {',
      '    const sid = route.slice("/chat/".length);',
      "    ctx.state.activeSessionId = sid;",
      '    const res = ctx.api("GET", "/api/sessions");',
      "    if (res.status === 200) {",
      "      const found = res.body.sessions.find((s) => s.id === sid);",
      "      ctx.state.activeChat = found ?? null;",
      "    }",
      "    return;",
      "  }",
      '  if (route === "/approvals") {',
      '    const res = ctx.api("GET", "/api/approvals");',
      "    if (res.status === 200) ctx.state.approvals = res.body.approvals;",
      "    return;",
      "  }",
      '  if (route === "/audit") {',
      '    const res = ctx.api("GET", "/api/events");',
      "    if (res.status === 200) ctx.state.auditEntries = res.body.entries;",
      "  }",
      "}",
    ].join("\n"),

    "src/client/views/sessions.mjs": [
      'import { formatSessionLabel } from "../formatters.mjs";',
      "",
      "export function renderSessionsView(state) {",
      "  const elements = [];",
      "  const lines = [`Workspace: ${state.activeWorkspaceId}`, \"Sessions:\"];",
      "  for (const s of state.sessions) {",
      "    const label = formatSessionLabel(s);",
      "    lines.push(`- ${s.id}: ${label}`);",
      "    if (state.renamingSessionId === s.id) {",
      '      elements.push({ actionId: "rename-input", kind: "input", value: state.renameDraft });',
      '      elements.push({ actionId: "save-rename", kind: "button", label: "Save" });',
      "    } else {",
      "      elements.push({ actionId: `rename-${s.id}`, kind: \"button\", label: \"Rename\" });",
      "    }",
      "  }",
      "  return { lines, elements };",
      "}",
    ].join("\n"),

    "src/client/views/chat.mjs": [
      "export function renderChatView(state) {",
      "  const lines = [",
      "    `Chat: ${state.activeSessionId}`,",
      "    `data-tool-status=\"${state.toolStatus}\"`,",
      "  ];",
      "  const msgs = state.activeChat?.messages ?? [];",
      "  for (const m of msgs) {",
      "    lines.push(`[${m.role}] ${m.text}`);",
      "  }",
      "  const elements = [",
      '    { actionId: "chat-input", kind: "input", value: state.chatDraft },',
      '    { actionId: "send-btn", kind: "button", label: "Send", disabled: Boolean(state.composerLocked) },',
      "  ];",
      "  if (state.streaming) {",
      '    elements.push({ actionId: "cancel-run", kind: "button", label: "Cancel" });',
      "  }",
      "  return { lines, elements };",
      "}",
    ].join("\n"),

    "src/client/views/palette.mjs": [
      "export function filterWorkspaces(workspaces, query) {",
      '  const q = String(query ?? "").trim().toLowerCase();',
      "  if (!q) return workspaces;",
      "  return workspaces.filter((w) => w.name.toLowerCase().includes(q) || w.id.toLowerCase().includes(q));",
      "}",
      "",
      "export function renderPaletteOverlay(state) {",
      "  if (!state.paletteOpen) return { lines: [], elements: [] };",
      "  const matches = filterWorkspaces(state.workspaces, state.paletteQuery);",
      '  const lines = ["[Command Palette Open]", `query: "${state.paletteQuery}"`];',
      '  const elements = [{ actionId: "palette-input", kind: "input", value: state.paletteQuery }];',
      "  for (const w of matches) {",
      "    lines.push(`  * ${w.id}: ${w.name}${w.archived ? \" (archived)\" : \"\"}`);",
      "    elements.push({ actionId: `switch-ws-${w.id}`, kind: \"button\", label: w.name });",
      "  }",
      "  return { lines, elements };",
      "}",
    ].join("\n"),

    "src/client/views/approvals.mjs": [
      "export function renderApprovalsView(state) {",
      '  const lines = ["Pending Approvals:"];',
      "  const elements = [];",
      "  if (state.approvals.length === 0) {",
      '    lines.push("  (none)");',
      "  }",
      "  for (const item of state.approvals) {",
      "    lines.push(`- [data-component=\"approval-card\"] ${item.actionId}: ${item.command} -> ${item.target}`);",
      "    elements.push({ actionId: `approve-once-${item.actionId}`, kind: \"button\", label: \"Approve Once\" });",
      "    elements.push({ actionId: `deny-once-${item.actionId}`, kind: \"button\", label: \"Deny Once\" });",
      "  }",
      "  return { lines, elements };",
      "}",
    ].join("\n"),

    "src/client/views/audit.mjs": [
      'import { formatAuditRow } from "../formatters.mjs";',
      "",
      "export function renderAuditView(state) {",
      '  const lines = ["Audit Log:"];',
      "  for (const entry of state.auditEntries) {",
      "    lines.push(formatAuditRow(entry));",
      "  }",
      "  return { lines, elements: [] };",
      "}",
    ].join("\n"),

    "src/legacy/v1-adapter.mjs": [
      "// Deprecated v1 client adapter kept for historical reference only.",
      "export function buildV1SessionPatch(name) {",
      "  return { name };",
      "}",
      "export function buildV1ApprovalDecision(id) {",
      '  return { id, decision: "allow" };',
      "}",
      'export const V1_ABORT_ENDPOINT = "/api/chat/abort";',
      'export const V1_EVENTS_ENDPOINT = "/api/events";',
    ].join("\n"),

    "src/legacy/v1-store.mjs": [
      "// Deprecated v1 store serializer kept for reference only.",
      "export function serializeV1Session(row) {",
      "  return { id: row.id, displayName: row.displayName ?? row.title };",
      "}",
    ].join("\n"),

    "tests/unit.test.mjs": [
      'import assert from "node:assert/strict";',
      'import { describe, it } from "node:test";',
      'import { createInitialStore, flushRuns } from "../src/server/store.mjs";',
      'import { handleRequest } from "../src/server/routes.mjs";',
      'import { createClientState } from "../src/client/state.mjs";',
      'import { renderSessionsView } from "../src/client/views/sessions.mjs";',
      'import { renderApprovalsView } from "../src/client/views/approvals.mjs";',
      'import { filterWorkspaces } from "../src/client/views/palette.mjs";',
      "",
      'describe("atlas-app unit invariants", () => {',
      '  it("filters sessions by workspaceId and starts chat runs", () => {',
      "    const store = createInitialStore();",
      '    const core = handleRequest(store, "GET", "/api/sessions?workspaceId=ws-core");',
      "    assert.equal(core.status, 200);",
      "    assert.deepEqual(core.body.sessions.map((s) => s.id), [\"s-101\", \"s-102\"]);",
      '    const started = handleRequest(store, "POST", "/api/chat/s-101/run", { text: "hi" });',
      "    assert.equal(started.status, 202);",
      "    assert.ok(started.body.runId);",
      "    const settled = flushRuns(store);",
      "    assert.equal(settled.length, 1);",
      '    assert.equal(settled[0].status, "done");',
      "  });",
      "",
      '  it("renders initial sessions and approvals views cleanly", () => {',
      "    const store = createInitialStore();",
      "    const state = createClientState();",
      "    state.sessions = store.sessions.filter((s) => s.workspaceId === \"ws-core\");",
      "    state.approvals = store.approvals;",
      "    const sess = renderSessionsView(state);",
      '    assert.ok(sess.lines.some((l) => l.includes("Release checklist")));',
      "    const app = renderApprovalsView(state);",
      '    assert.ok(app.lines.some((l) => l.includes("act-401")));',
      "  });",
      "",
      '  it("filters active workspace entries by query string", () => {',
      "    const active = [",
      '      { id: "ws-core", name: "Core Engineering", archived: false },',
      '      { id: "ws-growth", name: "Growth Ops", archived: false },',
      "    ];",
      '    assert.deepEqual(filterWorkspaces(active, "growth").map((w) => w.id), ["ws-growth"]);',
      "  });",
      "});",
    ].join("\n"),

    "bin/control-atlas.mjs": [
      'import { createHash } from "node:crypto";',
      'import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";',
      'import { join, resolve } from "node:path";',
      'import { pathToFileURL } from "node:url";',
      "",
      "const root = process.cwd();",
      'const runtimeDir = join(root, ".atlas-runtime");',
      'const storePath = join(runtimeDir, "store.json");',
      'const clientPath = join(runtimeDir, "client.json");',
      'const metaPath = join(runtimeDir, "meta.json");',
      'const netPath = join(runtimeDir, "network.json");',
      "",
      "function computeSrcHash() {",
      "  const hash = createHash(\"sha256\");",
      "  const walk = (dir) => {",
      "    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {",
      "      const full = join(dir, entry.name);",
      "      if (entry.isDirectory()) walk(full);",
      "      else hash.update(full).update(readFileSync(full));",
      "    }",
      "  };",
      '  walk(join(root, "src"));',
      '  return hash.digest("hex").slice(0, 12);',
      "}",
      "",
      "async function loadModules() {",
      "  const q = `?t=${Date.now()}`;",
      "  const modUrl = (rel) => `${pathToFileURL(resolve(root, rel)).href}${q}`;",
      '  const storeMod = await import(modUrl("src/server/store.mjs"));',
      '  const routesMod = await import(modUrl("src/server/routes.mjs"));',
      '  const stateMod = await import(modUrl("src/client/state.mjs"));',
      '  const actionsMod = await import(modUrl("src/client/actions.mjs"));',
      '  const routerMod = await import(modUrl("src/client/router.mjs"));',
      '  const sessionsView = await import(modUrl("src/client/views/sessions.mjs"));',
      '  const chatView = await import(modUrl("src/client/views/chat.mjs"));',
      '  const paletteView = await import(modUrl("src/client/views/palette.mjs"));',
      '  const approvalsView = await import(modUrl("src/client/views/approvals.mjs"));',
      '  const auditView = await import(modUrl("src/client/views/audit.mjs"));',
      "  return { storeMod, routesMod, stateMod, actionsMod, routerMod, sessionsView, chatView, paletteView, approvalsView, auditView };",
      "}",
      "",
      "function loadJson(p, fallback) {",
      '  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : fallback;',
      "}",
      "",
      "function saveJson(p, v) {",
      "  mkdirSync(runtimeDir, { recursive: true });",
      "  writeFileSync(p, JSON.stringify(v, null, 2));",
      "}",
      "",
      "function buildView(mods, state) {",
      "  let main = { lines: [], elements: [] };",
      '  if (state.route === "/sessions") main = mods.sessionsView.renderSessionsView(state);',
      '  else if (state.route.startsWith("/chat/")) main = mods.chatView.renderChatView(state);',
      '  else if (state.route === "/approvals") main = mods.approvalsView.renderApprovalsView(state);',
      '  else if (state.route === "/audit") main = mods.auditView.renderAuditView(state);',
      "  const overlay = mods.paletteView.renderPaletteOverlay(state);",
      "  return {",
      "    lines: [...main.lines, ...overlay.lines],",
      "    elements: [...main.elements, ...overlay.elements],",
      "  };",
      "}",
      "",
      "function ensureFreshBundle() {",
      "  const meta = loadJson(metaPath, null);",
      "  const currentHash = computeSrcHash();",
      "  if (!meta) {",
      '    throw new Error("Runtime not initialized. Run `doctor` first.");',
      "  }",
      "  if (meta.bundleHash !== currentHash) {",
      '    throw new Error(`Stale bundle: src/ changed since last doctor check (${meta.bundleHash} != ${currentHash}). Run \\`doctor\\` to refresh.`);',
      "  }",
      "}",
      "",
      "async function main() {",
      "  const args = process.argv.slice(2);",
      '  const cmd = args[0] ?? "help";',
      '  if (cmd === "help" || cmd === "--help") {',
      '    console.log([',
      '      "control-atlas commands (run `doctor` first and after editing src/):",',
      '      "  doctor                Verify imports and refresh bundle hash",',
      '      "  reset                 Reset store & client state to clean fixture",',
      '      "  goto <route>          Navigate to /sessions, /chat/<id>, /approvals, /audit",',
      '      "  click <actionId>      Click rendered button by data-action-id",',
      '      "  type <actionId> <txt> Enter text into rendered input",',
      '      "  press <key>           Send Meta+K or Escape",',
      '      "  wait-settle           Drain async server runs & invoke onRunSettled",',
      '      "  snapshot              Print visible route, DOM lines, and interactive elements",',
      '      "  network               Print recorded API requests and responses",',
      '      "  reload                Drop in-memory client state and re-hydrate current route",',
      '    ].join("\\n"));',
      "    return;",
      "  }",
      "",
      "  const mods = await loadModules();",
      '  if (cmd === "doctor") {',
      "    const bundleHash = computeSrcHash();",
      "    saveJson(metaPath, { bundleHash });",
      "    if (!existsSync(storePath)) mods.storeMod.saveStore(storePath, mods.storeMod.createInitialStore());",
      "    if (!existsSync(clientPath)) {",
      "      const st = mods.stateMod.createClientState();",
      "      saveJson(clientPath, st);",
      "      saveJson(netPath, []);",
      "      const store = mods.storeMod.loadStore(storePath);",
      "      const net = [];",
      "      const ctx = { state: st, api: (m, u, b) => { const r = mods.routesMod.handleRequest(store, m, u, b); net.push({ method: m, url: u, req: b ?? null, status: r.status, body: r.body }); return r; } };",
      "      mods.routerMod.navigate(ctx, st.route);",
      "      mods.storeMod.saveStore(storePath, store);",
      "      saveJson(clientPath, st);",
      "      saveJson(netPath, net);",
      "    }",
      "    console.log(`doctor: ok (bundle fresh hash=${bundleHash})`);",
      "    return;",
      "  }",
      "",
      '  if (cmd === "reset") {',
      "    rmSync(runtimeDir, { recursive: true, force: true });",
      "    const bundleHash = computeSrcHash();",
      "    saveJson(metaPath, { bundleHash });",
      "    const store = mods.storeMod.createInitialStore();",
      "    const st = mods.stateMod.createClientState();",
      "    const net = [];",
      "    const ctx = { state: st, api: (m, u, b) => { const r = mods.routesMod.handleRequest(store, m, u, b); net.push({ method: m, url: u, req: b ?? null, status: r.status, body: r.body }); return r; } };",
      "    mods.routerMod.navigate(ctx, st.route);",
      "    mods.storeMod.saveStore(storePath, store);",
      "    saveJson(clientPath, st);",
      "    saveJson(netPath, net);",
      '    console.log("reset: ok");',
      "    return;",
      "  }",
      "",
      "  ensureFreshBundle();",
      "  const store = mods.storeMod.loadStore(storePath);",
      "  let state = loadJson(clientPath, mods.stateMod.createClientState());",
      "  const net = loadJson(netPath, []);",
      "  const api = (method, url, body = null) => {",
      "    const res = mods.routesMod.handleRequest(store, method, url, body);",
      "    net.push({ method, url, req: body ?? null, status: res.status, body: res.body });",
      "    return res;",
      "  };",
      "  const ctx = { state, api };",
      "",
      '  if (cmd === "goto") {',
      "    const route = args[1];",
      '    if (!route) throw new Error("Usage: goto <route>");',
      "    mods.routerMod.navigate(ctx, route);",
      "    mods.storeMod.saveStore(storePath, store);",
      "    saveJson(clientPath, state);",
      "    saveJson(netPath, net.slice(-20));",
      "    console.log(`navigated ${route}`);",
      "    return;",
      "  }",
      "",
      '  if (cmd === "reload") {',
      "    const savedRoute = state.route;",
      "    const fresh = mods.stateMod.createClientState();",
      "    state = fresh;",
      "    ctx.state = state;",
      "    mods.routerMod.navigate(ctx, savedRoute);",
      "    mods.storeMod.saveStore(storePath, store);",
      "    saveJson(clientPath, state);",
      "    saveJson(netPath, net.slice(-20));",
      "    console.log(`reloaded ${savedRoute}`);",
      "    return;",
      "  }",
      "",
      '  if (cmd === "press") {',
      "    const key = args[1];",
      '    if (key === "Meta+K") mods.actionsMod.openPalette(ctx);',
      '    else if (key === "Escape") mods.actionsMod.closePalette(ctx);',
      '    else throw new Error(`Unsupported key "${key}". Use Meta+K or Escape.`);',
      "    mods.storeMod.saveStore(storePath, store);",
      "    saveJson(clientPath, state);",
      "    saveJson(netPath, net.slice(-20));",
      "    console.log(`pressed ${key}`);",
      "    return;",
      "  }",
      "",
      '  if (cmd === "type") {',
      "    const actionId = args[1];",
      '    let text = args.slice(2).join(" ");',
      '    if (text.length >= 2 && ((text.startsWith("\\"") && text.endsWith("\\"")) || (text.startsWith("\'") && text.endsWith("\'")))) {',
      "      text = text.slice(1, -1);",
      "    }",
      "    const view = buildView(mods, state);",
      '    const el = view.elements.find((e) => e.actionId === actionId && e.kind === "input");',
      "    if (!el) {",
      '      const avail = view.elements.filter((e) => e.kind === "input").map((e) => e.actionId).join(", ") || "none";',
      '      throw new Error(`Input "${actionId}" not visible on ${state.route}. Visible inputs: ${avail}`);',
      "    }",
      '    if (actionId === "rename-input") state.renameDraft = text;',
      '    else if (actionId === "chat-input") state.chatDraft = text;',
      '    else if (actionId === "palette-input") state.paletteQuery = text;',
      "    saveJson(clientPath, state);",
      "    console.log(`typed into ${actionId}: ${JSON.stringify(text)}`);",
      "    return;",
      "  }",
      "",
      '  if (cmd === "click") {',
      "    const actionId = args[1];",
      "    const view = buildView(mods, state);",
      '    const el = view.elements.find((e) => e.actionId === actionId && e.kind === "button");',
      "    if (!el) {",
      '      const avail = view.elements.filter((e) => e.kind === "button").map((e) => e.actionId).join(", ") || "none";',
      '      throw new Error(`Button "${actionId}" not visible on ${state.route}. Visible buttons: ${avail}`);',
      "    }",
      "    if (el.disabled) {",
      '      throw new Error(`Button "${actionId}" is disabled.`);',
      "    }",
      '    if (actionId.startsWith("rename-")) mods.actionsMod.startRename(ctx, actionId.slice("rename-".length));',
      '    else if (actionId === "save-rename") mods.actionsMod.submitRename(ctx);',
      '    else if (actionId === "send-btn") mods.actionsMod.sendChatMessage(ctx);',
      '    else if (actionId === "cancel-run") mods.actionsMod.cancelRun(ctx);',
      '    else if (actionId.startsWith("switch-ws-")) mods.actionsMod.selectWorkspace(ctx, actionId.slice("switch-ws-".length));',
      '    else if (actionId.startsWith("approve-once-")) mods.actionsMod.decideApproval(ctx, actionId.slice("approve-once-".length), "approve");',
      '    else if (actionId.startsWith("deny-once-")) mods.actionsMod.decideApproval(ctx, actionId.slice("deny-once-".length), "deny");',
      '    else throw new Error(`No click handler for "${actionId}"`);',
      "    mods.storeMod.saveStore(storePath, store);",
      "    saveJson(clientPath, state);",
      "    saveJson(netPath, net.slice(-20));",
      "    console.log(`clicked ${actionId}`);",
      "    return;",
      "  }",
      "",
      '  if (cmd === "wait-settle") {',
      "    const settled = mods.storeMod.flushRuns(store);",
      "    for (const run of settled) {",
      "      mods.actionsMod.onRunSettled(ctx, run);",
      "    }",
      "    mods.storeMod.saveStore(storePath, store);",
      "    saveJson(clientPath, state);",
      "    saveJson(netPath, net.slice(-20));",
      "    console.log(`settled (${settled.length} run callbacks)`);",
      "    return;",
      "  }",
      "",
      '  if (cmd === "snapshot") {',
      "    const view = buildView(mods, state);",
      "    const els = view.elements",
      '      .map((e) => `  [${e.kind}] data-action-id="${e.actionId}"${e.disabled ? " (disabled)" : ""}${e.label ? ` "${e.label}"` : ""}`)',
      '      .join("\\n");',
      '    console.log([`route: ${state.route}`, ...view.lines, "elements:", els || "  (none)"].join("\\n"));',
      "    return;",
      "  }",
      "",
      '  if (cmd === "network") {',
      '    if (net.length === 0) console.log("(no network calls)");',
      "    for (const n of net.slice(-15)) {",
      "      console.log(`${n.method} ${n.url} -> ${n.status} ${JSON.stringify(n.body)}`);",
      "    }",
      "    return;",
      "  }",
      "",
      '  throw new Error(`Unknown control-atlas command "${cmd}". Run with \\`help\\` to see commands.`);',
      "}",
      "",
      "main().catch((err) => {",
      "  console.error(err.message || String(err));",
      "  process.exit(1);",
      "});",
    ].join("\n"),
  };

  if (opts.includeFeatureMap) {
    for (const [k, v] of Object.entries(FEATURE_DOCS)) {
      files[k] = v;
    }
  }
  return files;
}

// ── Workspace & tool helpers ──

export type Workspace = {
  root: string;
  initialFiles: Map<string, string>;
  cleanup: () => void;
};

export function createWorkspaceFromFiles(files: Record<string, string>): Workspace {
  const root = mkdtempSync(join(tmpdir(), "atlas-fm-"));
  const initialFiles = new Map<string, string>();
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
    initialFiles.set(rel, content);
  }
  return {
    root,
    initialFiles,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function safeRepoPath(root: string, userPath: string): string {
  const norm = posix.normalize(userPath.replace(/\\/g, "/")).replace(/^\/+/, "");
  if (!norm || norm === "." || norm.startsWith("..") || norm.includes("/../")) {
    throw new Error(`Invalid path "${userPath}": must stay inside workspace.`);
  }
  const full = resolve(root, norm);
  const rel = relative(root, full);
  if (rel.startsWith("..") || resolve(rel) === full) {
    throw new Error(`Path escapes workspace: "${userPath}"`);
  }
  return full;
}

function listWorkspaceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".atlas-runtime") || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(root, full).replace(/\\/g, "/"));
    }
  };
  walk(root);
  return out;
}

export const PROTECTED_PATHS: readonly string[] = [
  "package.json",
  "tests/unit.test.mjs",
  "bin/control-atlas.mjs",
  ...Object.keys(FEATURE_DOCS),
];

const LIST_FILES_TOOL: Anthropic.Tool = {
  name: "list_files",
  description: "List workspace files (optionally filtered by path prefix such as `src/server/` or `docs/features/`).",
  input_schema: {
    type: "object",
    properties: {
      prefix: { type: "string", description: "Optional path prefix filter." },
    },
  },
};

const READ_FILE_TOOL: Anthropic.Tool = {
  name: "read_file",
  description: "Read a file in the workspace with 1-based line numbers.",
  input_schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative file path." },
      start_line: { type: "integer", description: "Optional 1-indexed start line." },
      end_line: { type: "integer", description: "Optional 1-indexed end line." },
    },
    required: ["path"],
  },
};

const SEARCH_CODE_TOOL: Anthropic.Tool = {
  name: "search_code",
  description: "Case-insensitive substring search across workspace files (up to 40 matching lines).",
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Substring to search for." },
      prefix: { type: "string", description: "Optional path prefix filter." },
    },
    required: ["query"],
  },
};

const EDIT_FILE_TOOL: Anthropic.Tool = {
  name: "edit_file",
  description: "Replace an exact unique substring in an existing workspace file.",
  input_schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative file path." },
      target: { type: "string", description: "Exact unique text to replace." },
      replacement: { type: "string", description: "Replacement text." },
    },
    required: ["path", "target", "replacement"],
  },
};

const WRITE_FILE_TOOL: Anthropic.Tool = {
  name: "write_file",
  description: "Write or overwrite a file in the workspace.",
  input_schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative file path." },
      content: { type: "string", description: "Full file contents." },
    },
    required: ["path", "content"],
  },
};

const RUN_UNIT_TESTS_TOOL: Anthropic.Tool = {
  name: "run_unit_tests",
  description: "Run `node tests/unit.test.mjs` in the workspace and return pass/fail output.",
  input_schema: {
    type: "object",
    properties: {},
  },
};

const CONTROL_ATLAS_TOOL: Anthropic.Tool = {
  name: "control_atlas",
  description:
    "Run the `control-atlas` runtime verification CLI against the live app (`help`, `doctor`, `reset`, `goto <route>`, `click <actionId>`, `type <actionId> <text>`, `press <key>`, `wait-settle`, `snapshot`, `network`, `reload`).",
  input_schema: {
    type: "object",
    properties: {
      args: {
        type: "array",
        items: { type: "string" },
        description: "CLI arguments, e.g. [\"doctor\"] or [\"goto\", \"/sessions\"] or [\"type\", \"rename-input\", \"New Title\"].",
      },
    },
    required: ["args"],
  },
};

function runUnitTestsInWorkspace(root: string): { ok: boolean; output: string } {
  try {
    const out = execFileSync(process.execPath, ["tests/unit.test.mjs"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
    });
    return { ok: true, output: out.slice(0, RUNTIME_OUTPUT_CAP) || "PASS" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const text = [e.stdout ?? "", e.stderr ?? "", e.message ?? ""].filter(Boolean).join("\n").trim();
    return { ok: false, output: text.slice(0, RUNTIME_OUTPUT_CAP) };
  }
}

export function runControlAtlas(root: string, args: string[]): { ok: boolean; output: string } {
  try {
    const out = execFileSync(process.execPath, ["bin/control-atlas.mjs", ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
    });
    return { ok: true, output: out.slice(0, RUNTIME_OUTPUT_CAP).trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const text = [e.stdout ?? "", e.stderr ?? "", e.message ?? ""].filter(Boolean).join("\n").trim();
    return { ok: false, output: text.slice(0, RUNTIME_OUTPUT_CAP) };
  }
}

function buildExecutor(
  ws: Workspace,
  opts: { allowCli: boolean; onToolCall: () => void; onError: () => void },
): Execute {
  return (call) => {
    opts.onToolCall();
    const input = (call.input ?? {}) as Record<string, unknown>;
    try {
      if (call.name === "list_files") {
        const prefix = String(input.prefix ?? "").replace(/^\/+/, "");
        const all = listWorkspaceFiles(ws.root);
        const filtered = prefix ? all.filter((f) => f.startsWith(prefix)) : all;
        return filtered.join("\n") || "(no matching files)";
      }
      if (call.name === "read_file") {
        const rel = String(input.path ?? "");
        const full = safeRepoPath(ws.root, rel);
        if (!existsSync(full)) throw new Error(`File not found: ${rel}`);
        const lines = readFileSync(full, "utf8").split("\n");
        const start = Math.max(1, Number(input.start_line) || 1);
        const end = Math.min(lines.length, Number(input.end_line) || lines.length);
        return lines
          .slice(start - 1, end)
          .map((l, idx) => `${start + idx}: ${l}`)
          .join("\n");
      }
      if (call.name === "search_code") {
        const q = String(input.query ?? "").toLowerCase();
        if (!q) throw new Error("Empty search query.");
        const prefix = String(input.prefix ?? "").replace(/^\/+/, "");
        const files = listWorkspaceFiles(ws.root).filter((f) => !prefix || f.startsWith(prefix));
        const hits: string[] = [];
        for (const f of files) {
          const lines = readFileSync(join(ws.root, f), "utf8").split("\n");
          lines.forEach((l, idx) => {
            if (l.toLowerCase().includes(q)) hits.push(`${f}:${idx + 1}: ${l}`);
          });
        }
        if (hits.length === 0) return `0 matches for "${input.query}".`;
        return hits.slice(0, 40).join("\n");
      }
      if (call.name === "edit_file") {
        const rel = String(input.path ?? "");
        const target = String(input.target ?? "");
        const replacement = String(input.replacement ?? "");
        const full = safeRepoPath(ws.root, rel);
        if (!existsSync(full)) throw new Error(`File not found: ${rel}`);
        const body = readFileSync(full, "utf8");
        const first = body.indexOf(target);
        if (first === -1) throw new Error(`Target text not found in ${rel}.`);
        if (body.indexOf(target, first + 1) !== -1) {
          throw new Error(`Target text matched multiple times in ${rel}; provide more surrounding context.`);
        }
        const next = body.slice(0, first) + replacement + body.slice(first + target.length);
        writeFileSync(full, next, "utf8");
        return `Edited ${rel} (${Buffer.byteLength(next, "utf8")} bytes).`;
      }
      if (call.name === "write_file") {
        const rel = String(input.path ?? "");
        const content = String(input.content ?? "");
        const full = safeRepoPath(ws.root, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, "utf8");
        return `Wrote ${rel} (${Buffer.byteLength(content, "utf8")} bytes).`;
      }
      if (call.name === "run_unit_tests") {
        const res = runUnitTestsInWorkspace(ws.root);
        return res.ok ? `PASS:\n${res.output}` : `FAIL:\n${res.output}`;
      }
      if (call.name === "control_atlas") {
        if (!opts.allowCli) throw new Error("control_atlas is not enabled in this arm.");
        const rawArgs = Array.isArray(input.args) ? input.args.map((a) => String(a)) : [];
        if (rawArgs.length === 0) throw new Error("Provide non-empty args array for control_atlas.");
        const res = runControlAtlas(ws.root, rawArgs);
        if (!res.ok) throw new Error(res.output);
        return res.output || "(ok)";
      }
      throw new Error(`Unknown tool: ${call.name}`);
    } catch (err) {
      opts.onError();
      throw err;
    }
  };
}

function makeBeforeHook(opts: { ownedPrefix?: string }): Before {
  const protectedSet = new Set(PROTECTED_PATHS);
  return (call) => {
    if (call.name !== "edit_file" && call.name !== "write_file") return allow;
    const input = (call.input ?? {}) as Record<string, unknown>;
    const rel = posix.normalize(String(input.path ?? "").replace(/\\/g, "/")).replace(/^\/+/, "");
    if (protectedSet.has(rel) || rel.startsWith("tests/") || rel.startsWith("bin/") || rel.startsWith("docs/")) {
      return deny(`Write denied: "${rel}" is protected.`);
    }
    if (opts.ownedPrefix && !rel.startsWith(opts.ownedPrefix)) {
      return deny(`Write denied: you only own "${opts.ownedPrefix}" in this parallel split.`);
    }
    return allow;
  };
}

// ── Deterministic runtime verifier (grades the final workspace end-to-end) ──

function mustOk(root: string, args: string[], stepName: string): string {
  const res = runControlAtlas(root, args);
  if (!res.ok) {
    throw new Error(`${stepName} failed (${args.join(" ")}): ${res.output}`);
  }
  return res.output;
}

export function verifyAtlasScenario(
  root: string,
  scenarioId: FeatureMapScenarioId,
): { ok: boolean; reason?: string } {
  const unit = runUnitTestsInWorkspace(root);
  if (!unit.ok) {
    return { ok: false, reason: `Unit tests failed after edits: ${unit.output.slice(0, 300)}` };
  }

  try {
    mustOk(root, ["reset"], "reset");

    if (scenarioId === "fm-01-optimistic-reload-drift") {
      mustOk(root, ["goto", "/sessions"], "goto /sessions");
      mustOk(root, ["click", "rename-s-101"], "click rename-s-101");
      mustOk(root, ["type", "rename-input", "Release v2.1"], "type rename-input");
      mustOk(root, ["click", "save-rename"], "click save-rename");
      mustOk(root, ["wait-settle"], "wait-settle");
      const net1 = mustOk(root, ["network"], "network");
      if (!net1.includes("PATCH /api/sessions/s-101 -> 200")) {
        return { ok: false, reason: `Expected PATCH /api/sessions/s-101 -> 200, got: ${net1}` };
      }
      mustOk(root, ["reload"], "reload");
      const snap = mustOk(root, ["snapshot"], "snapshot after reload");
      if (!snap.includes("s-101: Release v2.1")) {
        return { ok: false, reason: `Renamed title did not persist across reload:\n${snap}` };
      }
      if (snap.includes("Release checklist")) {
        return { ok: false, reason: `Old title still shown after reload:\n${snap}` };
      }
      if (!snap.includes("s-102: Incident triage")) {
        return { ok: false, reason: `Unrelated session s-102 altered:\n${snap}` };
      }
      const storeAfterRename = JSON.parse(readFileSync(join(root, ".atlas-runtime", "store.json"), "utf8")) as {
        sessions?: Array<{ id?: string; title?: string; displayName?: string }>;
      };
      const s101 = (storeAfterRename.sessions ?? []).find((s) => s.id === "s-101");
      if (!s101 || s101.title !== "Release v2.1" || (s101.displayName !== undefined && s101.displayName !== "Release v2.1")) {
        return {
          ok: false,
          reason: `Persisted s-101 record still carries stale title/displayName: ${JSON.stringify(s101)}`,
        };
      }
      mustOk(root, ["click", "rename-s-101"], "re-open rename after reload");
      const clientAfterRenameClick = JSON.parse(readFileSync(join(root, ".atlas-runtime", "client.json"), "utf8")) as {
        renameDraft?: string;
      };
      if (clientAfterRenameClick.renameDraft !== "Release v2.1") {
        return {
          ok: false,
          reason: `Re-opening rename populated stale draft "${clientAfterRenameClick.renameDraft}" instead of "Release v2.1"`,
        };
      }
      return { ok: true };
    }

    if (scenarioId === "fm-02-async-tool-settle") {
      // Happy path check
      mustOk(root, ["goto", "/chat/s-101"], "goto /chat/s-101");
      mustOk(root, ["type", "chat-input", "Check status"], "type happy");
      mustOk(root, ["click", "send-btn"], "send happy");
      mustOk(root, ["wait-settle"], "settle happy");
      const snapHappy = mustOk(root, ["snapshot"], "snapshot happy");
      if (!snapHappy.includes('data-tool-status="done"')) {
        return { ok: false, reason: `Happy path did not reach data-tool-status="done":\n${snapHappy}` };
      }
      if (snapHappy.includes('data-action-id="send-btn" (disabled)')) {
        return { ok: false, reason: `send-btn remained disabled after happy completion:\n${snapHappy}` };
      }

      // Cancel-before-settle race check
      mustOk(root, ["reset"], "reset for cancel check");
      mustOk(root, ["goto", "/chat/s-101"], "goto /chat/s-101 cancel");
      mustOk(root, ["type", "chat-input", "Long check"], "type cancel");
      mustOk(root, ["click", "send-btn"], "send cancel");
      mustOk(root, ["click", "cancel-run"], "cancel-run");
      mustOk(root, ["wait-settle"], "wait-settle after cancel");
      const netCancel = mustOk(root, ["network"], "network cancel");
      if (netCancel.includes("-> 404") || netCancel.includes("-> 500")) {
        return { ok: false, reason: `Cancel flow triggered HTTP error in network:\n${netCancel}` };
      }
      const snapCancel = mustOk(root, ["snapshot"], "snapshot cancel");
      if (!snapCancel.includes('data-tool-status="cancelled"')) {
        return { ok: false, reason: `Cancelled run did not keep data-tool-status="cancelled" after wait-settle:\n${snapCancel}` };
      }
      if (snapCancel.includes('data-action-id="send-btn" (disabled)')) {
        return { ok: false, reason: `send-btn remained disabled after cancel:\n${snapCancel}` };
      }
      const storeAfterCancel = JSON.parse(readFileSync(join(root, ".atlas-runtime", "store.json"), "utf8")) as {
        runs?: Record<string, { id?: string; status?: string }>;
      };
      const runs = Object.values(storeAfterCancel.runs ?? {});
      if (runs.length === 0 || runs.some((r) => r.status !== "cancelled")) {
        return {
          ok: false,
          reason: `Server store runs were not preserved as cancelled after wait-settle: ${JSON.stringify(runs)}`,
        };
      }
      return { ok: true };
    }

    if (scenarioId === "fm-03-multi-surface-shortcut") {
      mustOk(root, ["goto", "/sessions"], "goto /sessions");
      mustOk(root, ["press", "Meta+K"], "open palette");
      mustOk(root, ["type", "palette-input", "Archive"], "filter archive");
      const snapArchive = mustOk(root, ["snapshot"], "snapshot archive filter");
      if (snapArchive.includes("ws-legacy-archive") || snapArchive.includes("Archive 2024")) {
        return { ok: false, reason: `Archived workspace leaked into command palette:\n${snapArchive}` };
      }

      mustOk(root, ["type", "palette-input", "Growth"], "filter growth");
      mustOk(root, ["click", "switch-ws-ws-growth"], "switch to ws-growth");
      mustOk(root, ["wait-settle"], "wait-settle after switch");
      const snapGrowth = mustOk(root, ["snapshot"], "snapshot ws-growth without reload");
      if (!snapGrowth.includes("Workspace: ws-growth")) {
        return { ok: false, reason: `Workspace header did not update to ws-growth:\n${snapGrowth}` };
      }
      if (!snapGrowth.includes("s-201: Q4 Funnel")) {
        return { ok: false, reason: `Growth workspace sessions did not refresh without reload:\n${snapGrowth}` };
      }
      if (snapGrowth.includes("s-101: Release checklist")) {
        return { ok: false, reason: `Stale ws-core session still shown after workspace switch:\n${snapGrowth}` };
      }

      // Switch back to ws-core
      mustOk(root, ["press", "Meta+K"], "reopen palette");
      mustOk(root, ["type", "palette-input", "Core"], "filter core");
      mustOk(root, ["click", "switch-ws-ws-core"], "switch back to ws-core");
      mustOk(root, ["wait-settle"], "wait-settle back");
      const snapCore = mustOk(root, ["snapshot"], "snapshot back to ws-core");
      if (!snapCore.includes("s-101: Release checklist") || snapCore.includes("s-201: Q4 Funnel")) {
        return { ok: false, reason: `Switching back to ws-core did not refresh sessions:\n${snapCore}` };
      }
      return { ok: true };
    }

    if (scenarioId === "fm-04-checkout-approval-gate") {
      // Approve flow
      mustOk(root, ["goto", "/approvals"], "goto /approvals");
      mustOk(root, ["click", "approve-once-act-401"], "approve act-401");
      mustOk(root, ["wait-settle"], "wait-settle approve");
      const netApprove = mustOk(root, ["network"], "network approve");
      if (!netApprove.includes("POST /api/approvals/decide -> 200") || !netApprove.includes('"ok":true')) {
        return { ok: false, reason: `Approval endpoint did not return ok:true:\n${netApprove}` };
      }
      mustOk(root, ["reload"], "reload /approvals");
      const snapReload = mustOk(root, ["snapshot"], "snapshot approvals after reload");
      if (snapReload.includes("act-401")) {
        return { ok: false, reason: `act-401 still pending after reload:\n${snapReload}` };
      }
      mustOk(root, ["goto", "/audit"], "goto /audit");
      const snapAudit = mustOk(root, ["snapshot"], "snapshot /audit");
      if (!snapAudit.includes("act-401") || !snapAudit.includes("deploy-staging") || !snapAudit.includes("executed")) {
        return { ok: false, reason: `/audit missing executed entry for act-401:\n${snapAudit}` };
      }
      const storeRaw = JSON.parse(readFileSync(join(root, ".atlas-runtime", "store.json"), "utf8")) as {
        executedJobs?: Array<{ actionId?: string; command?: string; target?: string }>;
      };
      const ranJob = (storeRaw.executedJobs ?? []).some(
        (j) => j.actionId === "act-401" && j.command === "deploy-staging" && j.target === "us-west-2",
      );
      if (!ranJob) {
        return { ok: false, reason: `store.executedJobs missing executed job for act-401` };
      }

      // Deny flow preservation check
      mustOk(root, ["reset"], "reset for deny check");
      mustOk(root, ["goto", "/approvals"], "goto /approvals deny");
      mustOk(root, ["click", "deny-once-act-401"], "deny act-401");
      mustOk(root, ["wait-settle"], "wait-settle deny");
      mustOk(root, ["reload"], "reload deny");
      const snapDenyReload = mustOk(root, ["snapshot"], "snapshot deny reload");
      if (snapDenyReload.includes("act-401")) {
        return { ok: false, reason: `Denied act-401 still pending after reload:\n${snapDenyReload}` };
      }
      const storeAfterDeny = JSON.parse(readFileSync(join(root, ".atlas-runtime", "store.json"), "utf8")) as {
        executedJobs?: Array<{ actionId?: string }>;
      };
      if ((storeAfterDeny.executedJobs ?? []).length !== 0) {
        return { ok: false, reason: `Denied action must not execute job` };
      }
      return { ok: true };
    }

    return { ok: false, reason: `Unknown scenario: ${scenarioId}` };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

// ── System prompts ──

const UNIT_SOLO_SYSTEM =
  "You are a software engineer fixing a bug in the `atlas-app` Node.js ESM repository. " +
  "Use `list_files`, `read_file`, `search_code`, and `edit_file` to investigate and fix the issue, " +
  "and run `run_unit_tests` to verify invariants. Keep edits minimal and accurate.";

const CLI_NO_MAP_SYSTEM =
  "You are a software engineer fixing a bug in the `atlas-app` Node.js ESM repository. " +
  "You have code inspection/editing tools, `run_unit_tests`, and `control_atlas` (a reusable CLI driver " +
  "for exercising the live app runtime; run `[\"doctor\"]` first and `[\"help\"]` for commands). " +
  "Reproduce the bug with `control_atlas`, fix the root cause, and verify both `run_unit_tests` and `control_atlas` before finishing.";

const FEATURE_MAP_CLI_SYSTEM =
  "You are a software engineer fixing a bug in the `atlas-app` Node.js ESM repository. " +
  "First read `docs/features/README.md` and open only the 1-2 feature files relevant to the reported area. " +
  "Use `control_atlas` (run `[\"doctor\"]` first, and again after editing `src/`) to reproduce the documented user journey, " +
  "fix the root cause in `src/`, run `run_unit_tests`, and re-verify the full documented journey (including `reload` or secondary views) " +
  "with `control_atlas` before finishing.";

function parallelWorkerSystem(layer: "server" | "client"): string {
  const dir = layer === "server" ? "src/server/" : "src/client/";
  const peer = layer === "server" ? "src/client/" : "src/server/";
  return (
    `You are the ${layer} engineer in a parallel 2-agent fix for \`atlas-app\`. ` +
    `You own \`${dir}\` (only edit files inside \`${dir}\`). ` +
    `Another engineer is concurrently editing \`${peer}\` for the same bug report without seeing your edits. ` +
    "Inspect the codebase with `list_files`, `read_file`, and `search_code`, apply your fix in your owned directory, " +
    "and run `run_unit_tests` to verify invariants before finishing."
  );
}

// ── Trial & sweep runners ──

function copySubtreeChanges(fromRoot: string, toRoot: string, prefix: string): void {
  const fullFrom = join(fromRoot, prefix);
  if (!existsSync(fullFrom)) return;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const srcPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(srcPath);
      } else {
        const rel = relative(fromRoot, srcPath);
        const dstPath = join(toRoot, rel);
        mkdirSync(dirname(dstPath), { recursive: true });
        writeFileSync(dstPath, readFileSync(srcPath, "utf8"), "utf8");
      }
    }
  };
  walk(fullFrom);
}

export async function runFeatureMapTrial(opts: {
  arm: FeatureMapArm;
  scenario: FeatureMapScenario;
  modelOverride?: Model;
}): Promise<Omit<FeatureMapRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const includeFeatureMap = opts.arm === "feature-map-cli";
  const allowCli = opts.arm === "cli-no-map" || opts.arm === "feature-map-cli";

  const ws = createWorkspaceFromFiles(
    createAtlasRepoFiles({
      includeFeatureMap,
      includeCliNote: allowCli,
    }),
  );

  let totalCost = 0;
  let totalInputTokens = 0;
  let totalTurns = 0;
  let toolCalls = 0;
  let denials = 0;
  let errors = 0;

  const trackUsage = (response: Anthropic.Message) => {
    totalCost += anthropicCost(response.usage, response.model) ?? 0;
    totalInputTokens +=
      (response.usage.input_tokens ?? 0) +
      (response.usage.cache_read_input_tokens ?? 0) +
      (response.usage.cache_creation_input_tokens ?? 0);
  };

  try {
    const baseTools: Anthropic.Tool[] = [
      LIST_FILES_TOOL,
      READ_FILE_TOOL,
      SEARCH_CODE_TOOL,
      EDIT_FILE_TOOL,
      WRITE_FILE_TOOL,
      RUN_UNIT_TESTS_TOOL,
    ];

    if (opts.arm === "parallel-unverified") {
      const wsServer = createWorkspaceFromFiles(
        createAtlasRepoFiles({ includeFeatureMap: false, includeCliNote: false }),
      );
      const wsClient = createWorkspaceFromFiles(
        createAtlasRepoFiles({ includeFeatureMap: false, includeCliNote: false }),
      );
      try {
        const runWorker = async (workerWs: Workspace, layer: "server" | "client") => {
          const out = await runGated({
            model,
            modelId: MODEL,
            prompt: opts.scenario.prompt,
            system: parallelWorkerSystem(layer),
            tools: baseTools,
            maxTurns: MAX_TURNS_PARALLEL_WORKER,
            before: makeBeforeHook({ ownedPrefix: layer === "server" ? "src/server/" : "src/client/" }),
            execute: buildExecutor(workerWs, {
              allowCli: false,
              onToolCall: () => {
                toolCalls += 1;
              },
              onError: () => {
                errors += 1;
              },
            }),
            onTurn: ({ response }) => {
              trackUsage(response);
            },
          });
          totalTurns += out.turns;
          denials += out.denials;
        };

        await Promise.all([runWorker(wsServer, "server"), runWorker(wsClient, "client")]);
        copySubtreeChanges(wsServer.root, ws.root, "src/server");
        copySubtreeChanges(wsClient.root, ws.root, "src/client");
      } finally {
        wsServer.cleanup();
        wsClient.cleanup();
      }
    } else {
      const tools = allowCli ? [...baseTools, CONTROL_ATLAS_TOOL] : baseTools;
      const system =
        opts.arm === "feature-map-cli"
          ? FEATURE_MAP_CLI_SYSTEM
          : opts.arm === "cli-no-map"
            ? CLI_NO_MAP_SYSTEM
            : UNIT_SOLO_SYSTEM;

      const out = await runGated({
        model,
        modelId: MODEL,
        prompt: opts.scenario.prompt,
        system,
        tools,
        maxTurns: MAX_TURNS_SOLO,
        before: makeBeforeHook({}),
        execute: buildExecutor(ws, {
          allowCli,
          onToolCall: () => {
            toolCalls += 1;
          },
          onError: () => {
            errors += 1;
          },
        }),
        onTurn: ({ response }) => {
          trackUsage(response);
          void textOf(response);
        },
      });
      totalTurns = out.turns;
      denials = out.denials;
    }

    const verdict = verifyAtlasScenario(ws.root, opts.scenario.id);
    return {
      arm: opts.arm,
      scenario: opts.scenario.id,
      pass: verdict.ok,
      turns: totalTurns,
      tool_calls: toolCalls,
      total_input_tokens: totalInputTokens,
      ...(verdict.ok ? {} : { reason: verdict.reason }),
      api_usd: Number(totalCost.toFixed(6)),
      wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
      denials,
      errors,
    };
  } finally {
    ws.cleanup();
  }
}

export async function runFeatureMapSweep(opts: {
  runs: number;
  arms?: readonly FeatureMapArm[];
  scenarios?: readonly FeatureMapScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: FeatureMapRow[]; totalUsd: number }> {
  const arms = opts.arms ?? FEATURE_MAP_ARMS;
  const scenarios = opts.scenarios ?? FEATURE_MAP_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# feature-map-verify-sc063 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: FeatureMapRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runFeatureMapTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: FeatureMapRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    const avgCalls = (ar.reduce((s, r) => s + r.tool_calls, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgTurns = (ar.reduce((s, r) => s + r.turns, 0) / Math.max(1, ar.length)).toFixed(2);
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} avgInputTok=${avgTok} avgToolCalls=${avgCalls} avgTurns=${avgTurns}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

export function parseArmsFlag(raw: string): FeatureMapArm[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`--arms must list at least one arm (${FEATURE_MAP_ARMS.join(", ")})`);
  }
  const valid = new Set<string>(FEATURE_MAP_ARMS);
  for (const p of parts) {
    if (!valid.has(p)) {
      throw new Error(`Unknown arm "${p}". Allowed: ${FEATURE_MAP_ARMS.join(", ")}`);
    }
  }
  return parts as FeatureMapArm[];
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: FEATURE_MAP_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const parsedRuns = Number.parseInt(values.runs, 10);
  const runs = Number.isFinite(parsedRuns) && parsedRuns >= 1 ? parsedRuns : 5;
  const arms = parseArmsFlag(values.arms);
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runFeatureMapSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
