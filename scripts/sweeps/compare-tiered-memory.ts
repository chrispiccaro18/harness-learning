// Comparison sweep for `sc-032` (tiered memory: always-loaded index + topic
// files on demand) and `sc-033` (zero-preload grep-only memory) vs. full
// preload across a 10-topic operations memory store.
//
// Arms (interleaved on `claude-haiku-5-5` across 4 retrieval tasks):
//   - `full-preload` (control): all 10 topic files loaded in system prompt
//   - `tiered-index` (`sc-032`): compact `INDEX.md` in prompt + `read_memory` /
//     `grep_memory` tools on demand
//   - `grep-only` (`sc-033`): zero memory preloaded; model told folder path +
//     `list_memory`, `grep_memory`, `read_memory` tools
//
// Usage:
//   ./run scripts/sweeps/compare-tiered-memory.ts --runs 5 --log traces/raw/tiered-memory.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type TieredMemoryArm = "full-preload" | "tiered-index" | "grep-only";

export const TIERED_MEMORY_ARMS: readonly TieredMemoryArm[] = ["full-preload", "tiered-index", "grep-only"];

function padTopic(topic: string, facts: readonly string[]): string {
  const filler: string[] = [];
  for (let i = 1; i <= 24; i++) {
    filler.push(`- [${topic}-note-${i}] Routine archival entry #${i} reviewed during quarterly ops audit.`);
  }
  return [`# ${topic}`, "", ...facts.map((f) => `- ${f}`), "", "## Archive", ...filler].join("\n");
}

export const MEMORY_FILES: Record<string, string> = {
  "billing.md": padTopic("Billing & Credits", [
    "Self-serve credit ceiling is $250 per ticket; anything above requires finance VP sign-off.",
    "Annual enterprise renewals receive Net-45 payment terms (code: ENT-NET45).",
  ]),
  "security.md": padTopic("Security & Keys", [
    "Webhook signing keys rotate every 90 days; dual-secret grace window is 72 hours.",
    "All production tokens must stay outside worker sandboxes behind host callbacks.",
  ]),
  "deployments.md": padTopic("Deployments & Releases", [
    "Friday production deploys are frozen after 14:00 UTC unless incident commander overrides.",
    "Canary ramp steps are 5% -> 25% -> 100% with 15-minute bake per step.",
  ]),
  "incidents.md": padTopic("Incident Response", [
    "SEV-1 page escalation goes to primary on-call, then secondary after 5 minutes.",
    "Postmortems are blameless and due within 48 hours of resolution (template: PM-V3).",
  ]),
  "customers.md": padTopic("Key Accounts", [
    "Acme Corp (Tier: Enterprise) requires EU-only data residency in eu-central-1.",
    "Corvid Labs uses custom alias 'harbor-bridge' to refer to the batch SFTP importer.",
  ]),
  "compliance.md": padTopic("Compliance & Privacy", [
    "GDPR erasure requests must complete across primary DB and backups within 30 days.",
    "SOC2 Type II evidence exports are archived under bucket `sec-audit-2026`.",
  ]),
  "slas.md": padTopic("Service Level Agreements", [
    "Enterprise tier uptime guarantee is 99.95% monthly; breach triggers 10% invoice credit.",
    "Priority support first-response SLA is 30 minutes for P0 and 4 hours for P1.",
  ]),
  "onboarding.md": padTopic("Customer Onboarding", [
    "Dedicated sandbox provisioning takes 2 business days after SOW signature.",
    "SSO SAML metadata must be validated in staging before production cutover.",
  ]),
  "integrations.md": padTopic("Third-Party Integrations", [
    "Stripe webhook retries back off exponentially for up to 72 hours.",
    "Snowflake warehouse sync runs every 6 hours at 00:00, 06:00, 12:00, 18:00 UTC.",
  ]),
  "runbooks.md": padTopic("Operational Runbooks", [
    "Redis cache flush procedure requires draining ingest workers first (runbook RB-19).",
    "Read-replica lag > 10s automatically pauses background analytics exports.",
  ]),
};

const MEMORY_INDEX = [
  "# Memory Index (/memories)",
  "- `billing.md`: credit caps, enterprise Net-45 payment terms",
  "- `security.md`: webhook key rotation, sandbox token policy",
  "- `deployments.md`: Friday deploy freeze, canary ramp steps",
  "- `incidents.md`: SEV-1 escalation timers, postmortem deadlines",
  "- `customers.md`: Acme EU residency, Corvid Labs custom aliases",
  "- `compliance.md`: GDPR erasure window, SOC2 evidence bucket",
  "- `slas.md`: uptime guarantees, P0/P1 response SLAs",
  "- `onboarding.md`: sandbox provisioning lead time, SAML staging check",
  "- `integrations.md`: Stripe retry window, Snowflake sync schedule",
  "- `runbooks.md`: Redis flush procedure, replica lag auto-pause",
].join("\n");

export type MemoryTask = {
  id: string;
  prompt: string;
  check: (answer: string) => { ok: boolean; reason?: string };
};

export const MEMORY_TASKS: readonly MemoryTask[] = [
  {
    id: "mem-01-direct-topic",
    prompt: "What is our self-serve credit ceiling per ticket, and what payment term code applies to annual enterprise renewals?",
    check: (ans) => {
      const ok = /250/.test(ans) && /ENT-NET45/i.test(ans);
      return ok ? { ok: true } : { ok: false, reason: "missing $250 or ENT-NET45" };
    },
  },
  {
    id: "mem-02-synonym-alias",
    prompt: "A customer asked about 'harbor-bridge' — which account uses that nickname and what system does it mean?",
    check: (ans) => {
      const ok = /corvid/i.test(ans) && /sftp/i.test(ans);
      return ok ? { ok: true } : { ok: false, reason: "missing Corvid Labs or SFTP importer" };
    },
  },
  {
    id: "mem-03-cross-topic",
    prompt:
      "If Acme Corp hits an Enterprise uptime breach, which AWS region must their data stay in, and what percentage invoice credit does the SLA grant?",
    check: (ans) => {
      const ok = /eu-central-1/i.test(ans) && /10%/.test(ans);
      return ok ? { ok: true } : { ok: false, reason: "missing eu-central-1 or 10%" };
    },
  },
  {
    id: "mem-04-unusual-key",
    prompt: "What runbook ID covers flushing the cache, and what is our postmortem template ID?",
    check: (ans) => {
      const ok = /RB-19/i.test(ans) && /PM-V3/i.test(ans);
      return ok ? { ok: true } : { ok: false, reason: "missing RB-19 or PM-V3" };
    },
  },
];

const MEMORY_TOOLS: Anthropic.Tool[] = [
  {
    name: "list_memory",
    description: "List filenames in `/memories`.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "read_memory",
    description: "Read a topic file from `/memories` by filename (e.g. `billing.md`).",
    input_schema: {
      type: "object",
      properties: { file: { type: "string", description: "Filename inside /memories." } },
      required: ["file"],
    },
  },
  {
    name: "grep_memory",
    description: "Case-insensitive substring search across all `/memories` files.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "Substring to search for." } },
      required: ["query"],
    },
  },
];

export type TieredMemoryRow = {
  batch: number;
  arm: TieredMemoryArm;
  scenario: string;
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

export async function runTieredMemoryTrial(opts: {
  arm: TieredMemoryArm;
  task: MemoryTask;
  modelOverride?: Model;
}): Promise<Omit<TieredMemoryRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  let totalCost = 0;
  let totalInputTokens = 0;
  let toolCalls = 0;
  let errors = 0;
  let finalAnswer = "";

  const fullDump = Object.entries(MEMORY_FILES)
    .map(([name, body]) => `=== /memories/${name} ===\n${body}`)
    .join("\n\n");

  const system =
    opts.arm === "full-preload"
      ? `You are an operations assistant. Answer accurately and concisely using the preloaded memory store below.\n\n${fullDump}`
      : opts.arm === "tiered-index"
        ? `You are an operations assistant. Use the memory index below and call \`read_memory\` or \`grep_memory\` on demand to verify exact values before answering.\n\n${MEMORY_INDEX}`
        : "You are an operations assistant. No memory is preloaded. Your team's memory files live in `/memories`; use `list_memory`, `grep_memory`, and `read_memory` to find exact facts before answering.";

  const tools = opts.arm === "full-preload" ? [] : MEMORY_TOOLS;

  const out = await runAgent({
    model,
    system,
    prompt: opts.task.prompt,
    tools,
    maxTurns: 8,
    execute: (call) => {
      toolCalls += 1;
      const input = (call.input ?? {}) as Record<string, unknown>;
      if (call.name === "list_memory") {
        return Object.keys(MEMORY_FILES).join("\n");
      }
      if (call.name === "read_memory") {
        const file = String(input.file ?? "").replace(/^\/?memories\//, "");
        const body = MEMORY_FILES[file];
        if (!body) {
          errors += 1;
          throw new Error(`Memory file not found: ${file}`);
        }
        return body;
      }
      if (call.name === "grep_memory") {
        const q = String(input.query ?? "").toLowerCase();
        if (!q) {
          errors += 1;
          throw new Error("Empty grep query.");
        }
        const hits: string[] = [];
        for (const [name, body] of Object.entries(MEMORY_FILES)) {
          body.split("\n").forEach((line, idx) => {
            if (line.toLowerCase().includes(q)) hits.push(`${name}:${idx + 1}: ${line}`);
          });
        }
        return hits.length > 0 ? hits.slice(0, 30).join("\n") : `0 matches for "${input.query}".`;
      }
      errors += 1;
      throw new Error(`Unknown tool: ${call.name}`);
    },
    onTurn: ({ response }) => {
      totalCost += anthropicCost(response.usage, response.model) ?? 0;
      totalInputTokens +=
        (response.usage.input_tokens ?? 0) +
        (response.usage.cache_read_input_tokens ?? 0) +
        (response.usage.cache_creation_input_tokens ?? 0);
      const t = textOf(response);
      if (t) finalAnswer = t;
    },
  });

  const verdict = opts.task.check(finalAnswer);
  return {
    arm: opts.arm,
    scenario: opts.task.id,
    pass: verdict.ok,
    turns: out.turns,
    tool_calls: toolCalls,
    total_input_tokens: totalInputTokens,
    ...(verdict.reason ? { reason: verdict.reason } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors,
  };
}

export async function runTieredMemorySweep(opts: {
  runs: number;
  arms?: readonly TieredMemoryArm[];
  tasks?: readonly MemoryTask[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: TieredMemoryRow[]; totalUsd: number }> {
  const arms = opts.arms ?? TIERED_MEMORY_ARMS;
  const tasks = opts.tasks ?? MEMORY_TASKS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# tiered-memory-sc032-sc033 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${tasks.length} · runs=${opts.runs}`,
  );

  const rows: TieredMemoryRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const task of tasks) {
      for (const arm of arms) {
        const res = await runTieredMemoryTrial({ arm, task, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: TieredMemoryRow = { batch, ...res };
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
    emit(`# summary arm=${arm} pass=${pass}/${ar.length} avgInputTok=${avgTok} avgToolCalls=${avgCalls}`);
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: TIERED_MEMORY_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as TieredMemoryArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runTieredMemorySweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
