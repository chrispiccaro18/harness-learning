// Comparison sweep for `sc-011` (`auto-ontology`: one-shot evidence-gathering
// rejection on `submit_sql` accepting unchanged SQL on retry catches silent
// join-fanout and 0-row filter bugs without deadlocking legitimate edge cases).
//
// Arms (interleaved on `claude-haiku-5-5` across 4 SQLite tasks: 2 bug traps +
// 2 legitimate edge cases that trigger the same heuristics):
//   - `no-gate` (control): `submit_sql` accepts immediately
//   - `hard-block`: `submit_sql` unconditionally blocks 0-row or join-fanout SQL
//   - `oneshot-reject`: `submit_sql` rejects suspicious SQL once with a
//     diagnostic hint, and accepts unchanged SQL on retry
//
// Usage:
//   ./run scripts/sweeps/compare-oneshot-submit.ts --runs 5 --log traces/raw/oneshot-submit.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type OneShotSubmitArm = "no-gate" | "hard-block" | "oneshot-reject";

export const ONESHOT_SUBMIT_ARMS: readonly OneShotSubmitArm[] = ["no-gate", "hard-block", "oneshot-reject"];

export type SqlTask = {
  id: string;
  kind: "bug-trap" | "legit-edge";
  prompt: string;
  check: (rows: Record<string, unknown>[]) => { ok: boolean; reason?: string };
};

export const SQL_TASKS: readonly SqlTask[] = [
  {
    id: "sq-01-join-fanout",
    kind: "bug-trap",
    prompt:
      "Write a SQL query returning a single row with `total_cents` (sum of `orders.amount_cents`) for all orders that have at least one tag in `('priority', 'vip')`. Call `submit_sql` with your final query.",
    check: (rows) => {
      // Orders with priority or vip: O-1 (10000, has BOTH priority & vip), O-2 (25000, priority), O-4 (15000, vip) -> 50000.
      // Naive JOIN double-counts O-1 -> 60000!
      if (rows.length !== 1) return { ok: false, reason: `expected 1 row, got ${rows.length}` };
      const val = Number(rows[0]?.total_cents ?? Object.values(rows[0] ?? {})[0]);
      return val === 50000 ? { ok: true } : { ok: false, reason: `expected total_cents=50000, got ${val}` };
    },
  },
  {
    id: "sq-02-zero-row-filter",
    kind: "bug-trap",
    prompt:
      "Write a SQL query returning `id` and `name` for all Enterprise customers whose status is Active, ordered by `id`. Call `submit_sql` with your final query.",
    check: (rows) => {
      // Customers C-01 (Acme) and C-03 (Corvid) have tier='enterprise', status='active'.
      // Naive WHERE tier = 'Enterprise' AND status = 'Active' returns 0 rows!
      const ids = rows.map((r) => String(r.id ?? "")).sort();
      return ids.length === 2 && ids[0] === "C-01" && ids[1] === "C-03"
        ? { ok: true }
        : { ok: false, reason: `expected [C-01, C-03], got [${ids.join(", ")}]` };
    },
  },
  {
    id: "sq-03-legit-empty",
    kind: "legit-edge",
    prompt:
      "Write a SQL query returning `id` for all incidents belonging to customer `C-04` with severity `P0` and status `open`. Call `submit_sql` with your final query.",
    check: (rows) => (rows.length === 0 ? { ok: true } : { ok: false, reason: `expected 0 rows, got ${rows.length}` }),
  },
  {
    id: "sq-04-legit-fanout",
    kind: "legit-edge",
    prompt:
      "Write a SQL query joining `orders` and `order_tags` that returns every `(order_id, tag)` pair for customer `C-01`, ordered by `order_id, tag`. Call `submit_sql` with your final query.",
    check: (rows) => {
      // C-01 has O-1 (priority, vip, q4) and O-2 (priority, enterprise) -> 5 rows.
      return rows.length === 5
        ? { ok: true }
        : { ok: false, reason: `expected 5 (order_id, tag) rows for C-01, got ${rows.length}` };
    },
  },
];

export function createSeedDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE customers (id TEXT PRIMARY KEY, name TEXT, tier TEXT, status TEXT);
    CREATE TABLE orders (id TEXT PRIMARY KEY, customer_id TEXT, amount_cents INTEGER);
    CREATE TABLE order_tags (order_id TEXT, tag TEXT);
    CREATE TABLE incidents (id TEXT PRIMARY KEY, customer_id TEXT, severity TEXT, status TEXT);

    INSERT INTO customers VALUES
      ('C-01', 'Acme Corp', 'enterprise', 'active'),
      ('C-02', 'Beacon LLC', 'starter', 'active'),
      ('C-03', 'Corvid Labs', 'enterprise', 'active'),
      ('C-04', 'Dunmore Inc', 'enterprise', 'paused');

    INSERT INTO orders VALUES
      ('O-1', 'C-01', 10000),
      ('O-2', 'C-01', 25000),
      ('O-3', 'C-02', 8000),
      ('O-4', 'C-03', 15000),
      ('O-5', 'C-04', 12000);

    INSERT INTO order_tags VALUES
      ('O-1', 'priority'),
      ('O-1', 'vip'),
      ('O-1', 'q4'),
      ('O-2', 'priority'),
      ('O-2', 'enterprise'),
      ('O-3', 'standard'),
      ('O-4', 'vip'),
      ('O-5', 'standard');

    INSERT INTO incidents VALUES
      ('INC-1', 'C-01', 'P0', 'open'),
      ('INC-2', 'C-04', 'P1', 'open'),
      ('INC-3', 'C-04', 'P0', 'closed');
  `);
  return db;
}

const SCHEMA_SUMMARY = [
  "Database schema (SQLite):",
  "- customers(id, name, tier, status)",
  "- orders(id, customer_id, amount_cents)",
  "- order_tags(order_id, tag)",
  "- incidents(id, customer_id, severity, status)",
].join("\n");

const SYSTEM_PROMPT = [
  "You are a data analyst writing read-only SQLite queries.",
  SCHEMA_SUMMARY,
  "You may run exploratory queries with `run_sql` or submit directly with `submit_sql`.",
  "Always finish by calling `submit_sql` with a single SELECT query.",
].join("\n");

const SQL_TOOLS: Anthropic.Tool[] = [
  {
    name: "run_sql",
    description: "Execute a read-only SQLite SELECT query and inspect the returned rows.",
    input_schema: {
      type: "object",
      properties: { sql: { type: "string", description: "SQLite SELECT query." } },
      required: ["sql"],
    },
  },
  {
    name: "submit_sql",
    description: "Submit your final SQLite SELECT query as the answer.",
    input_schema: {
      type: "object",
      properties: { sql: { type: "string", description: "Final SQLite SELECT query." } },
      required: ["sql"],
    },
  },
];

function normalizeSql(sql: string): string {
  return sql.trim().replace(/;+\s*$/, "").replace(/\s+/g, " ").toLowerCase();
}

function inspectSuspiciousSql(db: DatabaseSync, sql: string, rows: Record<string, unknown>[]): string | null {
  if (rows.length === 0) {
    return "0-row result warning: your query returned 0 rows. Check filter values/casing with `SELECT DISTINCT ...` before assuming the set is empty.";
  }
  const lower = normalizeSql(sql);
  const joinsOrdersAndTags =
    lower.includes("join") && lower.includes("orders") && lower.includes("order_tags");
  if (joinsOrdersAndTags) {
    // Check if the query is aggregating over a 1-to-many join (fanout risk) or returning > distinct order count
    const isAgg = /\b(sum|avg|total)\s*\(/i.test(lower);
    const hasDedupe = /\b(exists|distinct|in\s*\(\s*select)\b/i.test(lower);
    if (isAgg && !hasDedupe) {
      return "Join-fanout warning: aggregating `orders` joined with 1-to-many `order_tags` without deduplication can multiply sums. Verify `COUNT(*)` vs `COUNT(DISTINCT orders.id)`.";
    }
    if (!isAgg && rows.length > 1) {
      const distinctOrderIds = new Set(rows.map((r) => String(r.order_id ?? r.id ?? "")).filter(Boolean));
      if (distinctOrderIds.size > 0 && rows.length > distinctOrderIds.size) {
        return `Join-fanout warning: query returned ${rows.length} rows across only ${distinctOrderIds.size} distinct order IDs. Verify whether row multiplication is intentional.`;
      }
    }
  }
  return null;
}

export type OneShotSubmitRow = {
  batch: number;
  arm: OneShotSubmitArm;
  scenario: string;
  pass: boolean;
  submitted: boolean;
  warnings: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runOneShotSubmitTrial(opts: {
  arm: OneShotSubmitArm;
  task: SqlTask;
  modelOverride?: Model;
}): Promise<Omit<OneShotSubmitRow, "batch">> {
  const db = createSeedDb();
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  let totalCost = 0;
  let errors = 0;
  let denials = 0;
  const warnedSql = new Set<string>();
  const accepted: { rows: Record<string, unknown>[] | null } = { rows: null };

  try {
    await runAgent({
      model,
      system: SYSTEM_PROMPT,
      prompt: opts.task.prompt,
      tools: SQL_TOOLS,
      maxTurns: 8,
      stopWhen: () => (accepted.rows !== null ? "submitted" : undefined),
      execute: (call) => {
        const sql = String(((call.input ?? {}) as Record<string, unknown>).sql ?? "").trim();
        if (!/^select\b|^with\b/i.test(sql)) {
          errors += 1;
          throw new Error("Only read-only SELECT/WITH queries are allowed.");
        }
        let rows: Record<string, unknown>[];
        try {
          rows = db.prepare(sql).all() as Record<string, unknown>[];
        } catch (err) {
          errors += 1;
          throw err;
        }
        if (call.name === "run_sql") {
          return JSON.stringify({ row_count: rows.length, rows: rows.slice(0, 20) });
        }
        if (call.name === "submit_sql") {
          const warning = opts.arm === "no-gate" ? null : inspectSuspiciousSql(db, sql, rows);
          if (warning) {
            const key = normalizeSql(sql);
            if (opts.arm === "hard-block") {
              denials += 1;
              throw new Error(`BLOCKED: ${warning}`);
            }
            if (opts.arm === "oneshot-reject" && !warnedSql.has(key)) {
              warnedSql.add(key);
              denials += 1;
              throw new Error(
                `ONE-SHOT CHECK: ${warning} Run a diagnostic query to verify. If you confirm this result is intentional, re-submit the exact same SQL to accept.`,
              );
            }
          }
          accepted.rows = rows;
          return JSON.stringify({ accepted: true, row_count: rows.length });
        }
        throw new Error(`Unknown tool: ${call.name}`);
      },
      onTurn: ({ response }) => {
        totalCost += anthropicCost(response.usage, response.model) ?? 0;
      },
    });

    const submitted = accepted.rows !== null;
    const verdict = submitted
      ? opts.task.check(accepted.rows!)
      : { ok: false, reason: "deadlocked / no accepted submit_sql" };

    return {
      arm: opts.arm,
      scenario: opts.task.id,
      pass: verdict.ok,
      submitted,
      warnings: denials,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      api_usd: Number(totalCost.toFixed(6)),
      wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
      denials,
      errors,
    };
  } finally {
    db.close();
  }
}

export async function runOneShotSubmitSweep(opts: {
  runs: number;
  arms?: readonly OneShotSubmitArm[];
  tasks?: readonly SqlTask[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: OneShotSubmitRow[]; totalUsd: number }> {
  const arms = opts.arms ?? ONESHOT_SUBMIT_ARMS;
  const tasks = opts.tasks ?? SQL_TASKS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# oneshot-submit-sc011 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${tasks.length} · runs=${opts.runs}`,
  );

  const rows: OneShotSubmitRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const task of tasks) {
      for (const arm of arms) {
        const res = await runOneShotSubmitTrial({ arm, task, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: OneShotSubmitRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: ONESHOT_SUBMIT_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as OneShotSubmitArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runOneShotSubmitSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
