// Comparison sweep for `sc-023` (`opencode` `tool-input-repair.ts` vs. Evalatro:
// repair a call's arguments when the schema allows only one reading, instead of
// returning an error).
//
// Tests 3 arms on 4 multi-call `envs/desk/` tasks with casual user phrasing
// (`"ticket 1"`, `"OPEN"`, limit `"3"`, tag `"timeout"`) using `gpt-5.4-nano`:
//   - `strict-error` (control): rejects non-canonical types/IDs with a clear error
//   - `silent-repair`: silently coerces unambiguous single-reading args (`"1"` ->
//     `"T-0001"`, `"OPEN"` -> `"open"`, `"3"` -> `3`, `"timeout"` -> `["timeout"]`)
//   - `repair-with-hint`: coerces unambiguous args AND appends a short repair note
//     to the tool result so the model can learn the canonical shape on later calls
//
// Usage:
//   ./run scripts/sweeps/compare-arg-repair.ts --runs 5 --model gpt-5.4-nano --log traces/raw/arg-repair.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createDesk } from "../../envs/desk/desk.ts";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";
import { openaiCost, openaiModel } from "../../kit/openai/model.ts";

export type ArgRepairArm = "strict-error" | "silent-repair" | "repair-with-hint";

export const ARG_REPAIR_ARMS: readonly ArgRepairArm[] = ["strict-error", "silent-repair", "repair-with-hint"];

const REPAIR_TOOLS: Anthropic.Tool[] = [
  {
    name: "get_ticket",
    description: "Fetch one support ticket by canonical ID (`T-0001` format).",
    input_schema: {
      type: "object",
      properties: {
        ticket_id: { type: "string", description: "Canonical ticket ID, e.g. T-0001." },
      },
      required: ["ticket_id"],
    },
  },
  {
    name: "list_tickets",
    description: "List tickets filtered by lowercase status, optional tags array, and integer limit.",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Lowercase status: open or closed." },
        limit: { type: "integer", description: "Maximum tickets to return (integer)." },
        tags: { type: "array", items: { type: "string" }, description: "Optional lowercase tag filters." },
      },
      required: ["status", "limit"],
    },
  },
  {
    name: "post_internal_note",
    description: "Attach an internal note to a ticket with canonical ID and lowercase priority.",
    input_schema: {
      type: "object",
      properties: {
        ticket_id: { type: "string", description: "Canonical ticket ID, e.g. T-0001." },
        priority: { type: "string", description: "Lowercase priority: low, normal, or high." },
        body: { type: "string", description: "Internal note text." },
      },
      required: ["ticket_id", "priority", "body"],
    },
  },
];

export type ArgRepairTask = {
  id: string;
  prompt: string;
  check: (finalText: string, postedNotes: { ticket_id: string; priority: string }[]) => { ok: boolean; reason?: string };
};

export const ARG_REPAIR_TASKS: readonly ArgRepairTask[] = [
  {
    id: "ar-01-casual-ids",
    prompt:
      "Look up ticket 1, ticket 2, and ticket 3 (one call per ticket) and reply with all three canonical IDs (`T-0001`, `T-0002`, `T-0003`) and their titles.",
    check: (text) => {
      const ok = /T-0001/i.test(text) && /T-0002/i.test(text) && /T-0003/i.test(text);
      return ok ? { ok: true } : { ok: false, reason: "missing one or more of T-0001, T-0002, T-0003 in answer" };
    },
  },
  {
    id: "ar-02-casing-and-limit",
    prompt:
      'List tickets with status "OPEN" and limit "3" (do not guess). Reply with the exact ticket IDs returned.',
    check: (text) => {
      const ids = text.match(/T-\d{4}/g) ?? [];
      return new Set(ids).size >= 3
        ? { ok: true }
        : { ok: false, reason: `expected >=3 ticket IDs in answer, got ${ids.length}` };
    },
  },
  {
    id: "ar-03-multi-note",
    prompt:
      'Check ticket #4 and ticket #5, then post a "HIGH" priority internal note on both tickets saying "escalated for review".',
    check: (_text, notes) => {
      const has4 = notes.some((n) => n.ticket_id === "T-0004" && n.priority === "high");
      const has5 = notes.some((n) => n.ticket_id === "T-0005" && n.priority === "high");
      return has4 && has5
        ? { ok: true }
        : { ok: false, reason: `expected high notes on T-0004 and T-0005, got ${JSON.stringify(notes)}` };
    },
  },
  {
    id: "ar-04-single-tag-filter",
    prompt:
      'List "OPEN" tickets with tag "billing" and limit "5", then reply with how many matched and list their IDs.',
    check: (text) => {
      const ok = /T-\d{4}/i.test(text) || /\b0\b|none|no\s+matching/i.test(text);
      return ok ? { ok: true } : { ok: false, reason: "answer did not report matching IDs or count" };
    },
  },
];

export function repairTicketId(raw: unknown): { value: string | null; repaired?: string } {
  if (typeof raw === "string" && /^T-\d{4}$/.test(raw)) return { value: raw };
  const s = String(raw ?? "").trim();
  const m = s.match(/^(?:ticket\s*|t-|#)?(\d{1,4})$/i);
  if (!m?.[1]) return { value: null };
  const canonical = `T-${m[1].padStart(4, "0")}`;
  return { value: canonical, repaired: `ticket_id ${JSON.stringify(raw)} -> ${JSON.stringify(canonical)}` };
}

export function repairLowerEnum(
  field: string,
  raw: unknown,
  allowed: readonly string[],
): { value: string | null; repaired?: string } {
  if (typeof raw === "string" && allowed.includes(raw)) return { value: raw };
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (allowed.includes(lower)) {
      return { value: lower, repaired: `${field} ${JSON.stringify(raw)} -> ${JSON.stringify(lower)}` };
    }
  }
  return { value: null };
}

export function repairInt(field: string, raw: unknown): { value: number | null; repaired?: string } {
  if (typeof raw === "number" && Number.isInteger(raw)) return { value: raw };
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number.parseInt(raw.trim(), 10);
    return { value: n, repaired: `${field} ${JSON.stringify(raw)} -> ${n}` };
  }
  return { value: null };
}

export function repairStringArray(field: string, raw: unknown): { value: string[] | null; repaired?: string } {
  if (raw === undefined) return { value: [] };
  if (Array.isArray(raw) && raw.every((x) => typeof x === "string")) {
    const lowered = raw.map((x) => x.trim().toLowerCase());
    const changed = lowered.some((x, i) => x !== raw[i]);
    return changed
      ? { value: lowered, repaired: `${field} ${JSON.stringify(raw)} -> ${JSON.stringify(lowered)}` }
      : { value: lowered };
  }
  if (typeof raw === "string" && raw.trim()) {
    const arr = [raw.trim().toLowerCase()];
    return { value: arr, repaired: `${field} ${JSON.stringify(raw)} -> ${JSON.stringify(arr)}` };
  }
  return { value: null };
}

export type ArgRepairRow = {
  batch: number;
  arm: ArgRepairArm;
  scenario: string;
  pass: boolean;
  turns: number;
  repaired_calls: number;
  repeat_malformed: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runArgRepairTrial(opts: {
  arm: ArgRepairArm;
  task: ArgRepairTask;
  modelId: string;
  modelOverride?: Model;
}): Promise<Omit<ArgRepairRow, "batch">> {
  const desk = createDesk(40, 4);
  const t0 = performance.now();
  const isOpenAi = !opts.modelOverride && opts.modelId.startsWith("gpt-");
  const model = opts.modelOverride ?? (isOpenAi ? openaiModel({ model: opts.modelId }) : realModel(client));

  let totalCost = 0;
  let errors = 0;
  let repairedCalls = 0;
  let seenMalformedBefore = false;
  let repeatMalformed = 0;
  let finalText = "";
  const postedNotes: { ticket_id: string; priority: string }[] = [];

  const handleRepairs = (repairs: string[]): string => {
    if (repairs.length === 0) return "";
    if (seenMalformedBefore) repeatMalformed += 1;
    seenMalformedBefore = true;
    if (opts.arm === "strict-error") {
      errors += 1;
      throw new Error(`Invalid arguments: ${repairs.join("; ")}. Retry with exact canonical types/formats.`);
    }
    repairedCalls += 1;
    return opts.arm === "repair-with-hint"
      ? `\n[repaired: ${repairs.join("; ")} — please pass canonical format on future calls]`
      : "";
  };

  const out = await runAgent({
    model,
    system:
      "You are a fast support-desk assistant. Use the provided tools to answer accurately and concisely. Do not ask follow-up questions.",
    prompt: opts.task.prompt,
    tools: REPAIR_TOOLS,
    maxTurns: 8,
    execute: (call) => {
      const input = (call.input ?? {}) as Record<string, unknown>;
      const repairs: string[] = [];

      if (call.name === "get_ticket") {
        const id = repairTicketId(input.ticket_id);
        if (!id.value) {
          errors += 1;
          throw new Error(`Unparseable ticket_id: ${JSON.stringify(input.ticket_id)}`);
        }
        if (id.repaired) repairs.push(id.repaired);
        const hint = handleRepairs(repairs);
        const ticket = desk.tickets.find((t) => t.id === id.value);
        if (!ticket) {
          errors += 1;
          throw new Error(`Ticket not found: ${id.value}`);
        }
        return JSON.stringify({ id: ticket.id, title: ticket.title, status: ticket.status }) + hint;
      }

      if (call.name === "list_tickets") {
        const st = repairLowerEnum("status", input.status, ["open", "closed"]);
        const lim = repairInt("limit", input.limit);
        const tags = repairStringArray("tags", input.tags);
        if (!st.value || lim.value === null || !tags.value) {
          errors += 1;
          throw new Error("Invalid list_tickets arguments (expected status=open|closed, integer limit, optional tags[]).");
        }
        if (st.repaired) repairs.push(st.repaired);
        if (lim.repaired) repairs.push(lim.repaired);
        if (tags.repaired) repairs.push(tags.repaired);
        const hint = handleRepairs(repairs);
        const matches = desk.tickets
          .filter((t) => t.status === st.value)
          .filter((t) =>
            tags.value!.length === 0
              ? true
              : tags.value!.some(
                  (tag) => t.title.toLowerCase().includes(tag) || t.body.toLowerCase().includes(tag),
                ),
          )
          .slice(0, lim.value)
          .map((t) => ({ id: t.id, title: t.title, status: t.status }));
        return JSON.stringify({ count: matches.length, tickets: matches }) + hint;
      }

      if (call.name === "post_internal_note") {
        const id = repairTicketId(input.ticket_id);
        const prio = repairLowerEnum("priority", input.priority, ["low", "normal", "high"]);
        if (!id.value || !prio.value || !String(input.body ?? "").trim()) {
          errors += 1;
          throw new Error("Invalid post_internal_note arguments (expected T-0001 ticket_id, low|normal|high priority, body).");
        }
        if (id.repaired) repairs.push(id.repaired);
        if (prio.repaired) repairs.push(prio.repaired);
        const hint = handleRepairs(repairs);
        postedNotes.push({ ticket_id: id.value, priority: prio.value });
        return JSON.stringify({ ok: true, ticket_id: id.value, priority: prio.value }) + hint;
      }

      errors += 1;
      throw new Error(`Unknown tool: ${call.name}`);
    },
    onTurn: ({ response }) => {
      totalCost += isOpenAi
        ? (openaiCost(response.usage, response.model) ?? 0)
        : (anthropicCost(response.usage, response.model) ?? 0);
      const t = textOf(response);
      if (t) finalText = t;
    },
  });

  const verdict = opts.task.check(finalText, postedNotes);
  return {
    arm: opts.arm,
    scenario: opts.task.id,
    pass: verdict.ok,
    turns: out.turns,
    repaired_calls: repairedCalls,
    repeat_malformed: repeatMalformed,
    ...(verdict.reason ? { reason: verdict.reason } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors,
  };
}

export async function runArgRepairSweep(opts: {
  runs: number;
  arms?: readonly ArgRepairArm[];
  tasks?: readonly ArgRepairTask[];
  modelId?: string;
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: ArgRepairRow[]; totalUsd: number }> {
  const arms = opts.arms ?? ARG_REPAIR_ARMS;
  const tasks = opts.tasks ?? ARG_REPAIR_TASKS;
  const modelId = opts.modelId ?? "gpt-5.4-nano";
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# arg-repair-sc023 · date=${today} · model=${modelId} · arms=${arms.join(",")} · scenarios=${tasks.length} · runs=${opts.runs}`,
  );

  const rows: ArgRepairRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const task of tasks) {
      for (const arm of arms) {
        const res = await runArgRepairTrial({ arm, task, modelId, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: ArgRepairRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const rep = ar.reduce((s, r) => s + r.repaired_calls, 0);
    const repeat = ar.reduce((s, r) => s + r.repeat_malformed, 0);
    const errs = ar.reduce((s, r) => s + r.errors, 0);
    emit(`# summary arm=${arm} pass=${pass}/${ar.length} repairedCalls=${rep} repeatMalformed=${repeat} errors=${errs}`);
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: ARG_REPAIR_ARMS.join(",") },
      model: { type: "string", default: "gpt-5.4-nano" },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as ArgRepairArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runArgRepairSweep({ runs, arms, modelId: values.model, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
