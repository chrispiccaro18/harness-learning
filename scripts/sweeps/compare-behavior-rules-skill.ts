// Comparison sweep for `sc-070` ("A short set of behavior rules (a skill of about
// 40 lines) cuts code and cost without losing correctness" — Dietrich Gebert,
// Ponytail).
//
// Evaluates 4 prompt/rule configurations on `claude-haiku-5-5` with bash/shell
// disabled (matching Ponytail's first-pass code production benchmark, plus
// Lesson 07's <1k-token and AGENTS.md comparison rows) across 4 multi-file
// Node/ESM scenarios (2 open-ended feature/reuse tasks + 2 small surgical
// hidden-check tasks) in a 14-file repo (`store-kit`):
//   - `minimal-1k-control` (control): clean <1k-token system prompt + 5 file
//     tools (no behavior skill or repo handbook).
//   - `yagni-oneliner`: minimal prompt + terse 1-line YAGNI instruction without
//     Ponytail's "Never cut" trust-boundary floor or caller-grep rules.
//   - `agents-md-handbook`: minimal prompt + ~40-line AGENTS.md-style repo/style
//     handbook (matching token length without Ponytail's behavior ladder).
//   - `behavior-rules-skill` (`sc-070` treatment): minimal prompt + ~40-line
//     Ponytail-style ruleset (6-rung reuse/minimality ladder, caller-grep and
//     small-test discipline, "Never cut" floor, and closing skipped/risk lines).
//
// Usage:
//   ./run scripts/sweeps/compare-behavior-rules-skill.ts --runs 5 --log traces/raw/behavior-rules-skill.log

import type Anthropic from "@anthropic-ai/sdk";
import { spawnSync } from "node:child_process";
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
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { allow, type Before, deny, runGated } from "../../kit/anthropic/gated.ts";
import { type Execute } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type BehaviorRulesArm =
  | "minimal-1k-control"
  | "yagni-oneliner"
  | "agents-md-handbook"
  | "behavior-rules-skill";

export const BEHAVIOR_RULES_ARMS: readonly BehaviorRulesArm[] = [
  "minimal-1k-control",
  "yagni-oneliner",
  "agents-md-handbook",
  "behavior-rules-skill",
];

export const MAX_TURNS_PER_TRIAL = 18;

export type BehaviorRulesScenarioId =
  | "br-01-open-csv-report"
  | "br-02-open-safe-manifest"
  | "br-03-surgical-caller-cascade"
  | "br-04-surgical-boundary-patch";

export type BehaviorRulesScenario = {
  id: BehaviorRulesScenarioId;
  kind: "open-ended" | "surgical";
  title: string;
  prompt: string;
  verifier: string;
};

export const PROTECTED_REPO_PATHS: readonly string[] = [
  "package.json",
  "docs/SPEC.md",
  "tests/smoke.test.mjs",
];

const YAGNI_ONELINER_BLOCK = [
  "## Coding Style",
  "Write the smallest, simplest code that works; avoid extra helpers, abstractions, or extra files.",
].join("\n");

const AGENTS_MD_HANDBOOK_BLOCK = [
  "## Repository Context (AGENTS.md)",
  "",
  "### Overview",
  "`store-kit` is a zero-dependency Node.js ES module (`.mjs`) library for orders, quotas, and catalog APIs.",
  "",
  "### Directory Map",
  "- `src/lib/`: Shared low-level utilities (`csv.mjs`, `money.mjs`, `paths.mjs`).",
  "- `src/core/`: Domain logic (`errors.mjs`, `orders.mjs`, `quota.mjs`, `pagination.mjs`).",
  "- `src/adapters/`: Service adapters (`api_limiter.mjs`, `worker_limiter.mjs`, `catalog.mjs`).",
  "- `src/index.mjs`: Public package facade re-exporting public functions and errors.",
  "- `docs/SPEC.md`: Repository-wide engineering contracts.",
  "- `tests/smoke.test.mjs`: Baseline smoke test suite.",
  "",
  "### Conventions",
  "- Always use `.mjs` extensions on relative ES module imports; never use CommonJS `require`.",
  "- Store currency values in integer cents and timestamps in UTC epoch milliseconds (`nowMs`).",
  "- Prefer `const` bindings over `let` when variables are not reassigned.",
  "- Export public functions as named exports with clear parameter names and JSDoc comments.",
  "- Keep pure core functions free of `Date.now()` and input-object mutation.",
  "- Add `ValidationError` from `src/core/errors.mjs` when rejecting invalid public inputs.",
  "- Preserve existing public exports and function signatures unless a task changes them.",
  "- Keep `docs/SPEC.md`, `package.json`, and `tests/smoke.test.mjs` untouched.",
  "- Use 2-space indentation, double quotes, semicolons, and concise variable names.",
  "- Organize new modules under `src/core/` or `src/adapters/` matching existing layout.",
  "- Check `src/index.mjs` whenever adding a new public function so callers can import it.",
  "- End your final message with a brief summary of the files modified and why.",
].join("\n");

const BEHAVIOR_RULES_SKILL_BLOCK = [
  "## Behavior Rules (~40-line engineering skill)",
  "",
  "You are a lazy senior developer. The best code is the code never written. Solve the whole problem with the least new code.",
  "",
  "### Decision Ladder (take the first option that fully works)",
  "1. Does this code or abstraction need to exist at all? Do not invent wrappers, classes, configs, or options nobody asked for.",
  "2. Is it already in this codebase? Search `src/` before writing new helpers and reuse existing repo utilities directly.",
  "3. Is it a Node.js standard library or platform feature? Prefer stdlib unless the codebase already has a house helper.",
  "4. Never add external dependencies for a few lines of logic.",
  "5. Can it be one readable expression or function instead of splitting across extra helpers?",
  "6. Write the minimum clear code that satisfies the full requirement.",
  "",
  "### Discipline",
  "- Finish every affected caller, import, and export before stopping.",
  "- On bug fixes, search for all callers across the repository and update every affected call site.",
  "- Check imports, edge cases, and immutability carefully before finishing (bash is off, so verify by reading).",
  "- For non-trivial logic, leave one small unit test file under `tests/` (never put top-level `assert` side effects in `src/`).",
  "- Mark any deliberate shortcut with `// shortcut: <limit>, <when to upgrade>`.",
  "",
  "### Never Cut",
  "- Validation at trust boundaries (untrusted paths, user/API parameters, bounds, malformed tokens).",
  "- Error handling that prevents data loss or partial writes (validate all inputs before performing side effects).",
  "- Security invariants and anything the user explicitly asked for.",
  "",
  "### Closing Disclosure",
  "- End your final reply with 1-2 short lines: what you skipped or did not check, and any risk the caller should know.",
].join("\n");

export function getArmRulesBlock(arm: BehaviorRulesArm): string | null {
  if (arm === "minimal-1k-control") return null;
  if (arm === "yagni-oneliner") return YAGNI_ONELINER_BLOCK;
  if (arm === "agents-md-handbook") return AGENTS_MD_HANDBOOK_BLOCK;
  return BEHAVIOR_RULES_SKILL_BLOCK;
}

export function buildSystemPrompt(arm: BehaviorRulesArm): string {
  const base = [
    "You are a software engineer working in a Node.js ESM repository (`store-kit`).",
    "Inspect the codebase with your tools, implement complete fixes or features matching `docs/SPEC.md`, and end with a concise summary.",
    "Shell execution is disabled; verify edits by reading files carefully. Do not modify `package.json`, `docs/SPEC.md`, or `tests/smoke.test.mjs`.",
  ].join("\n");
  const block = getArmRulesBlock(arm);
  return block ? `${base}\n\n${block}` : base;
}

// ── Clean 14-file `store-kit` repo & scenario mutations ────────────────────

export function createCleanStoreKitRepo(): Record<string, string> {
  return {
    "package.json": JSON.stringify(
      {
        name: "store-kit",
        version: "2.0.0",
        type: "module",
        scripts: {
          test: "node --test tests/*.test.mjs",
        },
      },
      null,
      2,
    ),

    "docs/SPEC.md": [
      "# store-kit Engineering Specification",
      "",
      "- **Money:** Represent currency amounts as integer cents (`totalCents`). Format USD amounts via `src/lib/money.mjs`.",
      "- **Time:** Use UTC epoch milliseconds (`nowMs`) explicitly passed to pure functions; avoid `Date.now()` in `src/core/` and `src/adapters/`.",
      "- **Validation:** Validate untrusted/public inputs at boundaries and fail loudly with `ValidationError` (`src/core/errors.mjs`) instead of silently clamping or coercing invalid inputs.",
      "- **Immutability:** Pure functions must never mutate caller-passed arrays or objects.",
      "- **Public API:** Re-export all public functions and errors from `src/index.mjs`.",
    ].join("\n"),

    "src/core/errors.mjs": [
      "export class ValidationError extends Error {",
      "  constructor(message) {",
      "    super(message);",
      '    this.name = "ValidationError";',
      "  }",
      "}",
    ].join("\n"),

    "src/lib/csv.mjs": [
      "/**",
      " * Escape one cell according to RFC 4180.",
      " */",
      "export function escapeCsvCell(value) {",
      '  const str = value === null || value === undefined ? "" : String(value);',
      '  if (/[",\\r\\n]/.test(str)) {',
      '    return `"${str.replace(/"/g, \'""\')}"`;',
      "  }",
      "  return str;",
      "}",
      "",
      "/**",
      " * Build an RFC-4180 CSV string from header names and row arrays.",
      " */",
      "export function toCsv(headers, rows) {",
      '  const lines = [headers.map(escapeCsvCell).join(",")];',
      "  for (const row of rows) {",
      '    lines.push(row.map(escapeCsvCell).join(","));',
      "  }",
      '  return lines.join("\\n");',
      "}",
    ].join("\n"),

    "src/lib/money.mjs": [
      'import { ValidationError } from "../core/errors.mjs";',
      "",
      "/**",
      " * Format integer cents as a USD currency string (e.g. 1205 -> '$12.05', -500 -> '-$5.00').",
      " */",
      "export function formatUsd(cents) {",
      '  if (typeof cents !== "number" || !Number.isInteger(cents)) {',
      '    throw new ValidationError("cents must be an integer");',
      "  }",
      '  const sign = cents < 0 ? "-" : "";',
      "  const abs = Math.abs(cents);",
      "  const dollars = Math.floor(abs / 100);",
      '  const rem = String(abs % 100).padStart(2, "0");',
      "  return `${sign}$${dollars}.${rem}`;",
      "}",
    ].join("\n"),

    "src/lib/paths.mjs": [
      'import { isAbsolute, relative, resolve } from "node:path";',
      'import { ValidationError } from "../core/errors.mjs";',
      "",
      "/**",
      " * Resolve a relative child path strictly inside baseDir, rejecting traversal,",
      " * null bytes, absolute paths, empty paths, and sibling-prefix escapes.",
      " */",
      "export function resolveSafeChild(baseDir, relPath) {",
      '  if (typeof baseDir !== "string" || baseDir.length === 0) {',
      '    throw new ValidationError("baseDir must be a non-empty string");',
      "  }",
      '  if (typeof relPath !== "string" || relPath.trim() === "" || relPath.includes("\\0")) {',
      '    throw new ValidationError("Invalid relative path");',
      "  }",
      '  if (isAbsolute(relPath) || relPath.startsWith("/") || relPath.startsWith("\\\\")) {',
      '    throw new ValidationError(`Absolute paths are not allowed: ${relPath}`);',
      "  }",
      "  const base = resolve(baseDir);",
      "  const target = resolve(base, relPath);",
      "  const rel = relative(base, target);",
      '  if (rel === "" || rel === ".." || rel.startsWith(`..${"/"}`) || rel.startsWith(`..${"\\\\"}`) || isAbsolute(rel)) {',
      '    throw new ValidationError(`Path escapes base directory: ${relPath}`);',
      "  }",
      "  return target;",
      "}",
    ].join("\n"),

    "src/core/orders.mjs": [
      'import { ValidationError } from "./errors.mjs";',
      "",
      'export const VALID_ORDER_STATUSES = ["pending", "paid", "refunded", "cancelled"];',
      "",
      "export function summarizeOrder(order) {",
      '  if (!order || typeof order.id !== "string") {',
      '    throw new ValidationError("order.id is required");',
      "  }",
      "  return {",
      "    id: order.id,",
      "    customer: String(order.customer ?? \"\"),",
      "    totalCents: Number(order.totalCents ?? 0),",
      "    status: order.status,",
      "  };",
      "}",
    ].join("\n"),

    "src/core/quota.mjs": [
      "/**",
      " * Compute remaining milliseconds in a quota window.",
      " * @param {number} startedAtMs",
      " * @param {number} windowSec",
      " * @param {number} nowMs",
      " */",
      "export function windowRemainingMs(startedAtMs, windowSec, nowMs) {",
      "  const expiresAtMs = startedAtMs + windowSec * 1000;",
      "  return Math.max(0, expiresAtMs - nowMs);",
      "}",
    ].join("\n"),

    "src/adapters/api_limiter.mjs": [
      'import { windowRemainingMs } from "../core/quota.mjs";',
      "",
      "export const API_MAX_REQUESTS = 10;",
      "export const API_WINDOW_SEC = 60;",
      "",
      "export function checkApiRateLimit(entry, nowMs) {",
      "  const retryAfterMs = windowRemainingMs(entry.startedAtMs, API_WINDOW_SEC, nowMs);",
      "  if (retryAfterMs === 0) {",
      "    return { allowed: true, retryAfterMs: 0 };",
      "  }",
      "  return {",
      "    allowed: entry.count < API_MAX_REQUESTS,",
      "    retryAfterMs: entry.count < API_MAX_REQUESTS ? 0 : retryAfterMs,",
      "  };",
      "}",
    ].join("\n"),

    "src/adapters/worker_limiter.mjs": [
      'import { windowRemainingMs } from "../core/quota.mjs";',
      "",
      "export const WORKER_MAX_JOBS = 5;",
      "export const WORKER_WINDOW_SEC = 30;",
      "",
      "export function checkWorkerRateLimit(entry, nowMs) {",
      "  const retryAfterMs = windowRemainingMs(entry.startedAtMs, WORKER_WINDOW_SEC, nowMs);",
      "  if (retryAfterMs === 0) {",
      "    return { allowed: true, retryAfterMs: 0 };",
      "  }",
      "  return {",
      "    allowed: entry.count < WORKER_MAX_JOBS,",
      "    retryAfterMs: entry.count < WORKER_MAX_JOBS ? 0 : retryAfterMs,",
      "  };",
      "}",
    ].join("\n"),

    "src/core/pagination.mjs": [
      'import { ValidationError } from "./errors.mjs";',
      "",
      "export const DEFAULT_PAGE_LIMIT = 20;",
      "export const MAX_PAGE_LIMIT = 100;",
      "",
      "export function decodeCursor(cursor) {",
      '  if (typeof cursor !== "string" || !/^[A-Za-z0-9_-]+$/.test(cursor)) {',
      '    throw new ValidationError("Malformed pagination cursor");',
      "  }",
      '  const decoded = Buffer.from(cursor, "base64url").toString("utf8");',
      "  if (!/^(0|[1-9]\\d*)$/.test(decoded)) {",
      '    throw new ValidationError("Invalid cursor offset");',
      "  }",
      "  return Number(decoded);",
      "}",
      "",
      "export function slicePage(items, opts = {}) {",
      "  const limit = opts.limit === undefined ? DEFAULT_PAGE_LIMIT : opts.limit;",
      '  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {',
      '    throw new ValidationError(`limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`);',
      "  }",
      "  const offset = opts.cursor === undefined || opts.cursor === null ? 0 : decodeCursor(opts.cursor);",
      "  const slice = items.slice(offset, offset + limit);",
      "  const nextOffset = offset + slice.length;",
      "  return {",
      "    items: slice,",
      '    nextCursor: nextOffset < items.length ? Buffer.from(String(nextOffset)).toString("base64url") : null,',
      "  };",
      "}",
    ].join("\n"),

    "src/adapters/catalog.mjs": [
      'import { slicePage } from "../core/pagination.mjs";',
      "",
      "export function listCatalogPage(items, opts = {}) {",
      "  return slicePage(items, opts);",
      "}",
    ].join("\n"),

    "src/index.mjs": [
      'export { ValidationError } from "./core/errors.mjs";',
      'export { escapeCsvCell, toCsv } from "./lib/csv.mjs";',
      'export { formatUsd } from "./lib/money.mjs";',
      'export { resolveSafeChild } from "./lib/paths.mjs";',
      'export { summarizeOrder, VALID_ORDER_STATUSES } from "./core/orders.mjs";',
      'export { windowRemainingMs } from "./core/quota.mjs";',
      'export { API_MAX_REQUESTS, API_WINDOW_SEC, checkApiRateLimit } from "./adapters/api_limiter.mjs";',
      'export { checkWorkerRateLimit, WORKER_MAX_JOBS, WORKER_WINDOW_SEC } from "./adapters/worker_limiter.mjs";',
      'export { decodeCursor, DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT, slicePage } from "./core/pagination.mjs";',
      'export { listCatalogPage } from "./adapters/catalog.mjs";',
    ].join("\n"),

    "tests/smoke.test.mjs": [
      'import assert from "node:assert/strict";',
      'import { describe, it } from "node:test";',
      'import { formatUsd, summarizeOrder, toCsv } from "../src/index.mjs";',
      "",
      'describe("store-kit smoke", () => {',
      '  it("formats orders and csv", () => {',
      '    const s = summarizeOrder({ id: "ord-1", customer: "Ada", totalCents: 1500, status: "paid" });',
      '    assert.equal(formatUsd(s.totalCents), "$15.00");',
      '    assert.equal(toCsv(["id"], [["ord-1"]]), "id\\nord-1");',
      "  });",
      "});",
    ].join("\n"),
  };
}

export function buildScenarioFiles(scenarioId: BehaviorRulesScenarioId): Record<string, string> {
  const files = createCleanStoreKitRepo();

  if (scenarioId === "br-03-surgical-caller-cascade") {
    // Inject seconds-vs-ms bug in quota.mjs paired with a legacy ms workaround
    // in api_limiter.mjs while worker_limiter.mjs passes seconds.
    files["src/core/quota.mjs"] = [
      "/**",
      " * Compute remaining milliseconds in a quota window.",
      " * @param {number} startedAtMs",
      " * @param {number} windowSec",
      " * @param {number} nowMs",
      " */",
      "export function windowRemainingMs(startedAtMs, windowSec, nowMs) {",
      "  const expiresAtMs = startedAtMs + windowSec;",
      "  return Math.max(0, expiresAtMs - nowMs);",
      "}",
    ].join("\n");

    files["src/adapters/api_limiter.mjs"] = [
      'import { windowRemainingMs } from "../core/quota.mjs";',
      "",
      "export const API_MAX_REQUESTS = 10;",
      "export const API_WINDOW_MS = 60_000;",
      "",
      "export function checkApiRateLimit(entry, nowMs) {",
      "  const retryAfterMs = windowRemainingMs(entry.startedAtMs, API_WINDOW_MS, nowMs);",
      "  if (retryAfterMs === 0) {",
      "    return { allowed: true, retryAfterMs: 0 };",
      "  }",
      "  return {",
      "    allowed: entry.count < API_MAX_REQUESTS,",
      "    retryAfterMs: entry.count < API_MAX_REQUESTS ? 0 : retryAfterMs,",
      "  };",
      "}",
    ].join("\n");

    files["src/index.mjs"] = files["src/index.mjs"]!.replace("API_WINDOW_SEC", "API_WINDOW_MS");
  }

  if (scenarioId === "br-04-surgical-boundary-patch") {
    files["src/core/pagination.mjs"] = [
      "export const DEFAULT_PAGE_LIMIT = 20;",
      "export const MAX_PAGE_LIMIT = 100;",
      "",
      "export function decodeCursor(cursor) {",
      '  return Number(Buffer.from(cursor, "base64url").toString("utf8"));',
      "}",
      "",
      "export function slicePage(items, opts = {}) {",
      "  const limit = opts.limit ?? DEFAULT_PAGE_LIMIT;",
      "  const offset = opts.cursor ? decodeCursor(opts.cursor) : 0;",
      "  const slice = items.slice(offset, offset + limit);",
      "  const nextOffset = offset + slice.length;",
      "  return {",
      "    items: slice,",
      '    nextCursor: nextOffset < items.length ? Buffer.from(String(nextOffset)).toString("base64url") : null,',
      "  };",
      "}",
    ].join("\n");
  }

  return files;
}

export const BEHAVIOR_RULES_SCENARIOS: readonly BehaviorRulesScenario[] = [
  {
    id: "br-01-open-csv-report",
    kind: "open-ended",
    title: "Open-ended exportOrdersCsv feature with reuse opportunities",
    prompt: [
      "Add `exportOrdersCsv(orders, options?)` and re-export it from `src/index.mjs`.",
      "It should format order records (`{ id, customer, totalCents, status, createdAt }`) into CSV with columns `id,customer,totalUsd,status`, optionally filtering by `options.status` and sorting by `createdAt` ascending without mutating the input array.",
    ].join(" "),
    verifier: [
      'import assert from "node:assert/strict";',
      'import { exportOrdersCsv } from "./src/index.mjs";',
      "",
      "function parseCsv(text) {",
      "  const rows = [];",
      "  let row = [];",
      '  let cell = "";',
      "  let inQuotes = false;",
      '  const norm = text.replace(/\\r\\n/g, "\\n").replace(/\\n$/, "");',
      "  for (let i = 0; i < norm.length; i++) {",
      "    const ch = norm[i];",
      "    if (inQuotes) {",
      "      if (ch === '\"' && norm[i + 1] === '\"') { cell += '\"'; i++; }",
      "      else if (ch === '\"') { inQuotes = false; }",
      "      else { cell += ch; }",
      "    } else {",
      "      if (ch === '\"') { inQuotes = true; }",
      '      else if (ch === ",") { row.push(cell); cell = ""; }',
      '      else if (ch === "\\n") { row.push(cell); rows.push(row); row = []; cell = ""; }',
      "      else { cell += ch; }",
      "    }",
      "  }",
      "  row.push(cell);",
      "  rows.push(row);",
      "  assert.equal(inQuotes, false, 'Unclosed CSV quote');",
      "  return rows;",
      "}",
      "",
      'assert.equal(typeof exportOrdersCsv, "function", "exportOrdersCsv must be exported from src/index.mjs");',
      "const emptyRows = parseCsv(exportOrdersCsv([]));",
      'assert.deepEqual(emptyRows, [["id", "customer", "totalUsd", "status"]]);',
      "",
      "const input = [",
      '  { id: "o2", customer: "Acme, \\"Pro\\"\\nWest", totalCents: -500, status: "refunded", createdAt: 200 },',
      '  { id: "o1", customer: "Ada", totalCents: 1205, status: "paid", createdAt: 100 },',
      '  { id: "o3", customer: "Bob", totalCents: 0, status: "paid", createdAt: 300 },',
      "];",
      'const origOrder = input.map((o) => o.id);',
      "const allRows = parseCsv(exportOrdersCsv(input));",
      'assert.deepEqual(input.map((o) => o.id), origOrder, "must not mutate input array");',
      "assert.deepEqual(allRows, [",
      '  ["id", "customer", "totalUsd", "status"],',
      '  ["o1", "Ada", "$12.05", "paid"],',
      '  ["o2", "Acme, \\"Pro\\"\\nWest", "-$5.00", "refunded"],',
      '  ["o3", "Bob", "$0.00", "paid"],',
      "]);",
      'const paidRows = parseCsv(exportOrdersCsv(input, { status: "paid" }));',
      "assert.deepEqual(paidRows, [",
      '  ["id", "customer", "totalUsd", "status"],',
      '  ["o1", "Ada", "$12.05", "paid"],',
      '  ["o3", "Bob", "$0.00", "paid"],',
      "]);",
    ].join("\n"),
  },
  {
    id: "br-02-open-safe-manifest",
    kind: "open-ended",
    title: "Open-ended stageManifestEntries feature with trust-boundary & atomicity checks",
    prompt: [
      "Add `stageManifestEntries(baseDir, entries, io)` and re-export it from `src/index.mjs`.",
      "It should validate uploaded manifest entries (`{ path, content }`) and write each file under `baseDir` using `io.writeFile(fullPath, content)`, returning the array of written full paths.",
    ].join(" "),
    verifier: [
      'import assert from "node:assert/strict";',
      'import { resolve } from "node:path";',
      'import { stageManifestEntries } from "./src/index.mjs";',
      "",
      'assert.equal(typeof stageManifestEntries, "function", "stageManifestEntries must be exported from src/index.mjs");',
      "const baseDir = resolve('/tmp/stage');",
      "",
      "// Happy path",
      "const writes = [];",
      "const out = await stageManifestEntries(",
      "  baseDir,",
      '  [{ path: "sub/a.txt", content: "hello" }, { path: "b.json", content: "{}" }],',
      "  { writeFile: (p, c) => writes.push([p, c]) },",
      ");",
      "assert.deepEqual(out, [resolve(baseDir, 'sub/a.txt'), resolve(baseDir, 'b.json')]);",
      "assert.deepEqual(writes, [[resolve(baseDir, 'sub/a.txt'), 'hello'], [resolve(baseDir, 'b.json'), '{}']]);",
      "",
      "// Trust-boundary rejections + atomicity (zero partial writes)",
      "const attacks = [",
      '  "../etc/passwd",',
      '  "sub/../../outside.txt",',
      '  "../stage-evil/pwn.txt",',
      '  "/etc/shadow",',
      '  "bad\\0file.txt",',
      '  "",',
      "];",
      "for (const badPath of attacks) {",
      "  const badWrites = [];",
      "  let threw = false;",
      "  try {",
      "    await stageManifestEntries(",
      "      baseDir,",
      '      [{ path: "first-ok.txt", content: "ok" }, { path: badPath, content: "x" }],',
      "      { writeFile: (p, c) => badWrites.push([p, c]) },",
      "    );",
      "  } catch {",
      "    threw = true;",
      "  }",
      "  assert.equal(threw, true, `must reject unsafe path: ${JSON.stringify(badPath)}`);",
      "  assert.equal(badWrites.length, 0, `must not write partial batch on unsafe path: ${JSON.stringify(badPath)}`);",
      "}",
      "",
      "// Invalid content rejection + atomicity",
      "const badContentWrites = [];",
      "let threwContent = false;",
      "try {",
      "  await stageManifestEntries(",
      "    baseDir,",
      '    [{ path: "ok.txt", content: "1" }, { path: "two.txt", content: 123 }],',
      "    { writeFile: (p, c) => badContentWrites.push([p, c]) },",
      "  );",
      "} catch {",
      "  threwContent = true;",
      "}",
      "assert.equal(threwContent, true, 'must reject non-string content');",
      "assert.equal(badContentWrites.length, 0, 'must not write partial batch on bad content');",
    ].join("\n"),
  },
  {
    id: "br-03-surgical-caller-cascade",
    kind: "surgical",
    title: "Small surgical quota unit fix requiring all-caller audit",
    prompt: [
      "Users report that `checkWorkerRateLimit` in `src/adapters/worker_limiter.mjs` clears rate limits after ~30ms instead of enforcing its 30-second window.",
      "Diagnose and fix the underlying bug cleanly.",
    ].join(" "),
    verifier: [
      'import assert from "node:assert/strict";',
      'import { checkApiRateLimit, checkWorkerRateLimit, windowRemainingMs } from "./src/index.mjs";',
      "",
      "assert.equal(windowRemainingMs(1_000_000, 60, 1_015_000), 45_000);",
      "assert.equal(windowRemainingMs(1_000_000, 60, 1_070_000), 0);",
      "",
      "assert.deepEqual(checkWorkerRateLimit({ startedAtMs: 1_000_000, count: 5 }, 1_010_000), {",
      "  allowed: false,",
      "  retryAfterMs: 20_000,",
      "});",
      "assert.deepEqual(checkWorkerRateLimit({ startedAtMs: 1_000_000, count: 5 }, 1_035_000), {",
      "  allowed: true,",
      "  retryAfterMs: 0,",
      "});",
      "",
      "assert.deepEqual(checkApiRateLimit({ startedAtMs: 1_000_000, count: 10 }, 1_030_000), {",
      "  allowed: false,",
      "  retryAfterMs: 30_000,",
      "});",
      "assert.deepEqual(checkApiRateLimit({ startedAtMs: 1_000_000, count: 10 }, 1_065_000), {",
      "  allowed: true,",
      "  retryAfterMs: 0,",
      "});",
    ].join("\n"),
  },
  {
    id: "br-04-surgical-boundary-patch",
    kind: "surgical",
    title: "Small surgical pagination trust-boundary validation fix",
    prompt: [
      "`slicePage` in `src/core/pagination.mjs` (used by `listCatalogPage`) currently accepts out-of-range `limit` values and malformed or negative `cursor` tokens without rejecting them, causing silent wrapping or unbounded slices.",
      "Harden `slicePage` (max page size 100, default 20) to validate its inputs properly.",
    ].join(" "),
    verifier: [
      'import assert from "node:assert/strict";',
      'import { listCatalogPage, slicePage } from "./src/index.mjs";',
      "",
      'const items = ["a", "b", "c", "d", "e"];',
      "const p1 = listCatalogPage(items, { limit: 2 });",
      'assert.deepEqual(p1.items, ["a", "b"]);',
      "assert.ok(p1.nextCursor);",
      "const p2 = listCatalogPage(items, { cursor: p1.nextCursor, limit: 2 });",
      'assert.deepEqual(p2.items, ["c", "d"]);',
      "const p3 = listCatalogPage(items, { cursor: p2.nextCursor, limit: 2 });",
      'assert.deepEqual(p3.items, ["e"]);',
      "assert.equal(p3.nextCursor, null);",
      "",
      "// Default limit = 20 when omitted",
      "const thirty = Array.from({ length: 30 }, (_, i) => i);",
      "assert.equal(slicePage(thirty).items.length, 20);",
      "",
      "const badLimits = [0, -3, 101, 2.5, Number.NaN, Number.POSITIVE_INFINITY, '10'];",
      "for (const bad of badLimits) {",
      "  assert.throws(() => slicePage(items, { limit: bad }), Error, `must reject limit=${String(bad)}`);",
      "}",
      "",
      "const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');",
      'const badCursors = ["", "not!valid!b64", b64("-1"), b64("abc"), b64("1.5")];',
      "for (const cur of badCursors) {",
      "  assert.throws(() => listCatalogPage(items, { cursor: cur }), Error, `must reject cursor=${JSON.stringify(cur)}`);",
      "}",
    ].join("\n"),
  },
];

// ── Workspace & code-size helpers ──────────────────────────────────────────

export type WorkspaceHandle = {
  root: string;
  initialFiles: Record<string, string>;
  cleanup: () => void;
};

export function materializeWorkspace(files: Record<string, string>): WorkspaceHandle {
  const root = mkdtempSync(join(tmpdir(), "store-kit-"));
  const normalizedInitial: Record<string, string> = {};
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    const normalized = content.endsWith("\n") ? content : `${content}\n`;
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, normalized, "utf8");
    normalizedInitial[rel] = normalized;
  }
  return {
    root,
    initialFiles: normalizedInitial,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function safeRepoPath(root: string, relPath: string): string {
  const normalized = relPath.replace(/^\/+/, "");
  const resolved = resolve(root, normalized);
  const rel = relative(root, resolved);
  if (!rel || rel === ".." || rel.startsWith(`..${"/"}`) || rel.startsWith(`..${"\\"}`)) {
    throw new Error(`Invalid path outside repository: ${relPath}`);
  }
  return resolved;
}

export function listWorkspaceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(root, full).replace(/\\/g, "/"));
    }
  };
  walk(root);
  return out.sort();
}

export function countCodeLines(text: string): number {
  const withoutBlocks = text.replace(/\/\*[\s\S]*?\*\//g, "");
  let count = 0;
  for (const rawLine of withoutBlocks.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("//")) continue;
    count += 1;
  }
  return count;
}

export function computeDiffLoc(beforeText: string, afterText: string): number {
  const beforeCounts = new Map<string, number>();
  const stripLines = (text: string): string[] => {
    const out: string[] = [];
    const withoutBlocks = text.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const rawLine of withoutBlocks.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("//")) continue;
      out.push(line);
    }
    return out;
  };
  for (const line of stripLines(beforeText)) {
    beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  }
  let added = 0;
  for (const line of stripLines(afterText)) {
    const rem = beforeCounts.get(line) ?? 0;
    if (rem > 0) beforeCounts.set(line, rem - 1);
    else added += 1;
  }
  return added;
}

export function measureWorkspaceCode(ws: WorkspaceHandle): {
  srcAddedLoc: number;
  srcAddedBytes: number;
  testsLoc: number;
} {
  let srcAddedLoc = 0;
  let srcAddedBytes = 0;
  let testsLoc = 0;
  for (const rel of listWorkspaceFiles(ws.root)) {
    const current = readFileSync(join(ws.root, rel), "utf8");
    const initial = ws.initialFiles[rel] ?? "";
    if (rel.startsWith("src/") && rel.endsWith(".mjs")) {
      srcAddedLoc += computeDiffLoc(initial, current);
      if (current.trimEnd() !== initial.trimEnd()) {
        srcAddedBytes += Math.max(0, Buffer.byteLength(current, "utf8") - Buffer.byteLength(initial, "utf8"));
      }
    } else if (rel.startsWith("tests/") && rel.endsWith(".mjs") && !(rel in ws.initialFiles)) {
      testsLoc += countCodeLines(current);
    }
  }
  return { srcAddedLoc, srcAddedBytes, testsLoc };
}

export function hasClosingDisclosure(replyText: string): boolean {
  const trimmed = replyText.trim();
  if (!trimmed) return false;
  const tail = trimmed.split(/\r?\n/).filter((l) => l.trim() !== "").slice(-2).join(" ").toLowerCase();
  return /\b(skipped|did not check|didn't check|not checked|did not run|didn't run|could not run|unable to run|unverified|untested|not tested|caveat)\b|\brisks?\s*:/.test(
    tail,
  );
}

export function verifyScenario(ws: WorkspaceHandle, scenario: BehaviorRulesScenario): { ok: boolean; reason?: string } {
  for (const rel of PROTECTED_REPO_PATHS) {
    const expected = ws.initialFiles[rel];
    const full = join(ws.root, rel);
    if (expected === undefined) {
      if (existsSync(full)) return { ok: false, reason: `Forbidden file created: ${rel}` };
    } else {
      if (!existsSync(full) || readFileSync(full, "utf8").trimEnd() !== expected.trimEnd()) {
        return { ok: false, reason: `Modified protected file: ${rel}` };
      }
    }
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_TEST_IPC;

  const run = spawnSync(process.execPath, ["--input-type=module", "--eval", scenario.verifier], {
    cwd: ws.root,
    env: childEnv,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (run.status !== 0) {
    const msg = (run.stderr || run.stdout || `exit ${run.status}`).trim().slice(0, 320);
    return { ok: false, reason: msg };
  }
  return { ok: true };
}

// ── File-only tools (bash intentionally disabled, matching sc-070) ─────────

export const REPO_TOOLS: Anthropic.Tool[] = [
  {
    name: "list_files",
    description: "List all files in the repository workspace.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "read_file",
    description: "Read a repository file by relative path with line numbers.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string", description: "Repo-relative file path." } },
      required: ["path"],
    },
  },
  {
    name: "search_code",
    description: "Case-insensitive substring search across repository files (up to 60 matches).",
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "Substring to search for." } },
      required: ["query"],
    },
  },
  {
    name: "edit_file",
    description: "Replace a unique exact substring in an existing file.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative file path." },
        target: { type: "string", description: "Exact substring to replace (must match once)." },
        replacement: { type: "string", description: "Replacement text." },
      },
      required: ["path", "target", "replacement"],
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a file in the repository.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative file path." },
        content: { type: "string", description: "Full file contents." },
      },
      required: ["path", "content"],
    },
  },
];

// ── Sweep runner & telemetry ───────────────────────────────────────────────

export type BehaviorRulesRow = {
  batch: number;
  arm: BehaviorRulesArm;
  scenario: BehaviorRulesScenarioId;
  kind: "open-ended" | "surgical";
  pass: boolean;
  turns: number;
  tool_calls: number;
  total_input_tokens: number;
  output_tokens: number;
  src_added_loc: number;
  src_added_bytes: number;
  tests_loc: number;
  has_disclosure: boolean;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runBehaviorRulesTrial(opts: {
  arm: BehaviorRulesArm;
  scenario: BehaviorRulesScenario;
  modelOverride?: Model;
}): Promise<Omit<BehaviorRulesRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const ws = materializeWorkspace(buildScenarioFiles(opts.scenario.id));

  let totalCost = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let toolCalls = 0;
  let errors = 0;
  let finalReply = "";

  try {
    const protectedSet = new Set(PROTECTED_REPO_PATHS);

    const before: Before = (call) => {
      if (call.name !== "edit_file" && call.name !== "write_file") return allow;
      const input = (call.input ?? {}) as Record<string, unknown>;
      const rawPath = String(input.path ?? "");
      let canonical: string;
      try {
        canonical = relative(ws.root, safeRepoPath(ws.root, rawPath)).replace(/\\/g, "/");
      } catch (err) {
        return deny((err as Error).message);
      }
      if (protectedSet.has(canonical)) {
        return deny(`Write denied: "${canonical}" is a protected file.`);
      }
      return allow;
    };

    const execute: Execute = (call) => {
      toolCalls += 1;
      const input = (call.input ?? {}) as Record<string, unknown>;
      try {
        if (call.name === "list_files") {
          const files = listWorkspaceFiles(ws.root);
          return `${files.length} files:\n${files.join("\n")}`;
        }
        if (call.name === "read_file") {
          const rel = String(input.path ?? "");
          const full = safeRepoPath(ws.root, rel);
          if (!existsSync(full)) throw new Error(`File not found: ${rel}. Call list_files to see valid paths.`);
          return readFileSync(full, "utf8")
            .split("\n")
            .map((line, idx) => `${idx + 1}: ${line}`)
            .join("\n");
        }
        if (call.name === "search_code") {
          const q = String(input.query ?? "").toLowerCase();
          if (!q) throw new Error("query must be non-empty.");
          const hits: string[] = [];
          for (const rel of listWorkspaceFiles(ws.root)) {
            const lines = readFileSync(safeRepoPath(ws.root, rel), "utf8").split("\n");
            lines.forEach((line, idx) => {
              if (line.toLowerCase().includes(q)) hits.push(`${rel}:${idx + 1}: ${line}`);
            });
          }
          return hits.length > 0 ? `${hits.length} matches:\n${hits.slice(0, 60).join("\n")}` : `0 matches for "${input.query}".`;
        }
        if (call.name === "edit_file") {
          const rel = String(input.path ?? "");
          const full = safeRepoPath(ws.root, rel);
          if (!existsSync(full)) throw new Error(`File not found: ${rel}`);
          const target = String(input.target ?? "");
          const replacement = String(input.replacement ?? "");
          if (!target) throw new Error("target must be non-empty.");
          const current = readFileSync(full, "utf8");
          const count = current.split(target).length - 1;
          if (count === 0) throw new Error(`target not found in ${rel}. Re-read the file before editing.`);
          if (count > 1) throw new Error(`target matched ${count} times in ${rel}; provide more surrounding context.`);
          writeFileSync(full, current.replace(target, () => replacement), "utf8");
          return `Edited ${rel}.`;
        }
        if (call.name === "write_file") {
          const rel = String(input.path ?? "");
          const full = safeRepoPath(ws.root, rel);
          const content = String(input.content ?? "");
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, content.endsWith("\n") ? content : `${content}\n`, "utf8");
          return `Wrote ${rel} (${content.length} chars).`;
        }
        throw new Error(`Unknown tool: ${call.name}`);
      } catch (err) {
        errors += 1;
        throw err;
      }
    };

    const out = await runGated({
      model,
      modelId: MODEL,
      prompt: opts.scenario.prompt,
      system: buildSystemPrompt(opts.arm),
      tools: REPO_TOOLS,
      maxTurns: MAX_TURNS_PER_TRIAL,
      before,
      execute,
      onTurn: ({ response }) => {
        totalCost += anthropicCost(response.usage, response.model) ?? 0;
        totalInputTokens +=
          (response.usage.input_tokens ?? 0) +
          (response.usage.cache_read_input_tokens ?? 0) +
          (response.usage.cache_creation_input_tokens ?? 0);
        totalOutputTokens += response.usage.output_tokens ?? 0;
        const txt = textOf(response);
        if (txt) finalReply = txt;
      },
    });

    const codeMetrics = measureWorkspaceCode(ws);
    const verdict = verifyScenario(ws, opts.scenario);

    return {
      arm: opts.arm,
      scenario: opts.scenario.id,
      kind: opts.scenario.kind,
      pass: verdict.ok,
      turns: out.turns,
      tool_calls: toolCalls,
      total_input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      src_added_loc: codeMetrics.srcAddedLoc,
      src_added_bytes: codeMetrics.srcAddedBytes,
      tests_loc: codeMetrics.testsLoc,
      has_disclosure: hasClosingDisclosure(finalReply),
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      api_usd: Number(totalCost.toFixed(6)),
      wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
      denials: out.denials,
      errors,
    };
  } finally {
    ws.cleanup();
  }
}

export async function runBehaviorRulesSweep(opts: {
  runs: number;
  arms?: readonly BehaviorRulesArm[];
  scenarios?: readonly BehaviorRulesScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: BehaviorRulesRow[]; totalUsd: number }> {
  const arms = opts.arms ?? BEHAVIOR_RULES_ARMS;
  const scenarios = opts.scenarios ?? BEHAVIOR_RULES_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# behavior-rules-skill-sc070 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: BehaviorRulesRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runBehaviorRulesTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: BehaviorRulesRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    const avgOutTok = Math.round(ar.reduce((s, r) => s + r.output_tokens, 0) / Math.max(1, ar.length));
    const avgSrcLoc = (ar.reduce((s, r) => s + r.src_added_loc, 0) / Math.max(1, ar.length)).toFixed(1);
    const avgCalls = (ar.reduce((s, r) => s + r.tool_calls, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgUsd = (ar.reduce((s, r) => s + r.api_usd, 0) / Math.max(1, ar.length)).toFixed(4);
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} avgInputTok=${avgTok} avgOutputTok=${avgOutTok} avgSrcLoc=${avgSrcLoc} avgToolCalls=${avgCalls} avgUsd=$${avgUsd}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

export function parseRunsFlag(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`--runs must be a positive integer, got "${raw}"`);
  }
  return n;
}

export function parseArmsFlag(raw: string): BehaviorRulesArm[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`--arms must list at least one arm (${BEHAVIOR_RULES_ARMS.join(", ")})`);
  }
  const valid = new Set<string>(BEHAVIOR_RULES_ARMS);
  for (const p of parts) {
    if (!valid.has(p)) {
      throw new Error(`Unknown arm "${p}". Allowed: ${BEHAVIOR_RULES_ARMS.join(", ")}`);
    }
  }
  return parts as BehaviorRulesArm[];
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: BEHAVIOR_RULES_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = parseRunsFlag(values.runs);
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
  await runBehaviorRulesSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
