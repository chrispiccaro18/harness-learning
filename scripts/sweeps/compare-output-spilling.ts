// Comparison sweep for `sc-025` (send big tool outputs to files or code rather
// than into the context: Manus, Microsoft Azure SRE Agent, opencode).
//
// Arms (interleaved on `claude-haiku-5-5` across 3 multi-turn SRE log scenarios):
//   - `inline-full` (control): `fetch_service_log` returns the entire ~52 KB
//     service log directly into the conversation context, carried across turns.
//   - `head-truncate`: `fetch_service_log` returns only the first 40 lines + a
//     truncation notice (no file spill), testing naive truncation failure.
//   - `spill-to-file` (`sc-025`): past 4 KB, `fetch_service_log` spills the
//     full output to `/outputs/<service>.log`, returns a 15-line preview + path
//     + byte/line count, and provides `grep_output` and `read_output_lines`.
//
// Usage:
//   ./run scripts/sweeps/compare-output-spilling.ts --runs 5 --log traces/raw/output-spilling.log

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

export type OutputSpillArm = "inline-full" | "head-truncate" | "spill-to-file";

export const OUTPUT_SPILL_ARMS: readonly OutputSpillArm[] = ["inline-full", "head-truncate", "spill-to-file"];

export const SPILL_THRESHOLD_BYTES = 4_096;
export const HEAD_TRUNCATE_LINES = 40;
export const SPILL_PREVIEW_LINES = 15;

export type OutputSpillScenario = {
  id: string;
  service: string;
  logText: string;
  turn1Prompt: string;
  turn2Prompt: string;
  checkTurn1: (answer: string) => { ok: boolean; reason?: string };
  checkTurn2: (answer: string) => { ok: boolean; reason?: string };
};

function buildPaymentsLog(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 650; i++) {
    const ts = `2026-12-17T08:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.120Z`;
    if (i % 25 === 0 && i < 550) {
      const env = i % 50 === 0 ? "staging" : "canary";
      const decoyId = `INC-${4000 + i}`;
      const decoySha = `dec0y${String(i).padStart(3, "0")}`;
      lines.push(
        `${ts} WARN  [payments-api] env=${env} sev=SEV-3 code=ERR_POOL_EXHAUSTED incident_id=${decoyId} deploy_sha=${decoySha} rollback_ticket=OPS-${1000 + i} note="transient ${env} pool spike auto-recovered in 1.2s"`,
      );
    } else if (i === 572) {
      lines.push(
        `${ts} ERROR [payments-api] env=production sev=SEV-1 code=ERR_POOL_EXHAUSTED incident_id=INC-8492 deploy_sha=9f4c21a active_conns=512/512 msg="primary checkout pool saturated after connection-leak deploy"`,
      );
    } else if (i === 578) {
      lines.push(
        `${ts} INFO  [payments-api] env=production sev=SEV-1 incident_id=INC-8492 action=rollback_initiated rollback_ticket=OPS-3104 target_sha=7b10e8d owner=sre-oncall`,
      );
    } else {
      lines.push(
        `${ts} INFO  [payments-api] env=production req_id=req-${String(i).padStart(5, "0")} method=POST path=/v2/charges status=200 latency_ms=${18 + (i % 27)} pool_used=${42 + (i % 19)}/512`,
      );
    }
  }
  return lines.join("\n");
}

function buildAuthLog(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 650; i++) {
    const ts = `2026-12-17T09:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.340Z`;
    if (i % 25 === 0 && i < 550) {
      const region = i % 50 === 0 ? "eu-west-1" : "ap-south-1";
      const env = i % 50 === 0 ? "staging" : "dry-run";
      const decoyId = `INC-${5000 + i}`;
      lines.push(
        `${ts} WARN  [auth-gateway] env=${env} region=${region} sev=SEV-3 code=ERR_TOKEN_DRIFT incident_id=${decoyId} failing_issuer=idp-stg-${i} mitigation_flag=DRYRUN_CLOCK_${i} note="non-prod skew alert ignored"`,
      );
    } else if (i === 581) {
      lines.push(
        `${ts} ERROR [auth-gateway] env=production region=us-east-1 sev=SEV-1 code=ERR_TOKEN_DRIFT incident_id=INC-9107 failing_issuer=idp-prod-04 clock_skew_ms=6420 msg="JWT nbf validation rejecting 38% of us-east-1 logins"`,
      );
    } else if (i === 586) {
      lines.push(
        `${ts} INFO  [auth-gateway] env=production region=us-east-1 sev=SEV-1 incident_id=INC-9107 action=mitigation_applied mitigation_flag=SKIP_SKEW_CACHE_V2 result=login_error_rate_restored`,
      );
    } else {
      lines.push(
        `${ts} INFO  [auth-gateway] env=production region=us-east-1 req_id=auth-${String(i).padStart(5, "0")} issuer=idp-prod-01 status=200 verify_ms=${4 + (i % 9)} cache=hit`,
      );
    }
  }
  return lines.join("\n");
}

function buildCheckoutLog(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 520; i++) {
    const ts = `2026-12-17T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.510Z`;
    if (i % 15 === 0 && i < 480) {
      // 31 non-prod decoy multi-line traces placed before the production SEV-1
      // crash so naive `grep_output` on `root_cause_commit`, `recovery_runbook`,
      // or `ERR_DEADLOCK` hits the 30-match cap before reaching the real trace,
      // forcing `grep_output("SEV-1")` -> `read_output_lines` chaining.
      const env = i % 30 === 0 ? "staging" : "canary";
      lines.push(
        `${ts} WARN  [checkout-worker] env=${env} sev=SEV-3 code=ERR_DEADLOCK incident_id=INC-${6000 + i} msg="replayed ${env} panic trace"`,
        `  panic: transient ${env} lock timeout in settlement worker`,
        `  root_cause_commit=dec0y${String(i).padStart(3, "0")}`,
        `  corrupted_shard=shard-${env}-${i}`,
        `  recovery_runbook=RB-${1000 + i}`,
      );
    } else if (i === 490) {
      lines.push(
        `${ts} FATAL [checkout-worker] env=production sev=SEV-1 code=ERR_DEADLOCK incident_id=INC-7731 msg="unhandled panic in settlement worker; trace follows"`,
        `  panic: nil pointer dereference in ledger commit`,
        `  at settlement/commit.go:248 (CommitBatch)`,
        `  at settlement/queue.go:112 (DrainPending)`,
        `  root_cause_commit=4a8e91c`,
        `  corrupted_shard=shard-eu-07`,
        `  recovery_runbook=RB-4409`,
      );
    } else {
      lines.push(
        `${ts} INFO  [checkout-worker] env=production batch_id=bat-${String(i).padStart(5, "0")} shard=shard-eu-01 settled=${120 + (i % 45)} latency_ms=${31 + (i % 19)} status=ok`,
      );
    }
  }
  return lines.join("\n");
}

export const OUTPUT_SPILL_SCENARIOS: readonly OutputSpillScenario[] = [
  {
    id: "sp-01-payments-pool",
    service: "payments-api",
    logText: buildPaymentsLog(),
    turn1Prompt:
      "Fetch the `payments-api` service log and report the production `SEV-1` `incident_id` and `deploy_sha` (ignore staging or canary warnings). Answer concisely.",
    turn2Prompt:
      "For that same production `SEV-1` incident in `payments-api`, what was the exact `rollback_ticket`? Answer concisely.",
    checkTurn1: (ans) => {
      const lower = ans.toLowerCase();
      if (!lower.includes("inc-8492")) return { ok: false, reason: "Turn 1 missing incident_id INC-8492" };
      if (!lower.includes("9f4c21a")) return { ok: false, reason: "Turn 1 missing deploy_sha 9f4c21a" };
      return { ok: true };
    },
    checkTurn2: (ans) => {
      if (!ans.toLowerCase().includes("ops-3104")) return { ok: false, reason: "Turn 2 missing rollback_ticket OPS-3104" };
      return { ok: true };
    },
  },
  {
    id: "sp-02-auth-token-drift",
    service: "auth-gateway",
    logText: buildAuthLog(),
    turn1Prompt:
      "Fetch the `auth-gateway` service log and report the `us-east-1` production `SEV-1` `incident_id` and `failing_issuer` (ignore staging or dry-run alerts). Answer concisely.",
    turn2Prompt:
      "For that same `us-east-1` production `SEV-1` incident in `auth-gateway`, what exact `mitigation_flag` was applied? Answer concisely.",
    checkTurn1: (ans) => {
      const lower = ans.toLowerCase();
      if (!lower.includes("inc-9107")) return { ok: false, reason: "Turn 1 missing incident_id INC-9107" };
      if (!lower.includes("idp-prod-04")) return { ok: false, reason: "Turn 1 missing failing_issuer idp-prod-04" };
      return { ok: true };
    },
    checkTurn2: (ans) => {
      if (!ans.toLowerCase().includes("skip_skew_cache_v2")) {
        return { ok: false, reason: "Turn 2 missing mitigation_flag SKIP_SKEW_CACHE_V2" };
      }
      return { ok: true };
    },
  },
  {
    id: "sp-03-checkout-stacktrace",
    service: "checkout-worker",
    logText: buildCheckoutLog(),
    turn1Prompt:
      "Fetch the `checkout-worker` service log and report the production `SEV-1` incident's `root_cause_commit` and `corrupted_shard` (ignore staging or canary traces). Answer concisely.",
    turn2Prompt:
      "For that same production `SEV-1` incident in `checkout-worker`, what exact `recovery_runbook` is listed in its trace? Answer concisely.",
    checkTurn1: (ans) => {
      const lower = ans.toLowerCase();
      if (!lower.includes("4a8e91c")) return { ok: false, reason: "Turn 1 missing root_cause_commit 4a8e91c" };
      if (!lower.includes("shard-eu-07")) return { ok: false, reason: "Turn 1 missing corrupted_shard shard-eu-07" };
      return { ok: true };
    },
    checkTurn2: (ans) => {
      if (!ans.toLowerCase().includes("rb-4409")) {
        return { ok: false, reason: "Turn 2 missing recovery_runbook RB-4409" };
      }
      return { ok: true };
    },
  },
];

const FETCH_LOG_TOOL: Anthropic.Tool = {
  name: "fetch_service_log",
  description: "Fetch the recent operational log for a service (e.g. `payments-api`, `auth-gateway`, or `checkout-worker`).",
  input_schema: {
    type: "object",
    properties: {
      service: { type: "string", description: "Service name to fetch logs for." },
    },
    required: ["service"],
  },
};

const GREP_OUTPUT_TOOL: Anthropic.Tool = {
  name: "grep_output",
  description: "Search a spilled output file by case-insensitive substring and return matching lines with line numbers.",
  input_schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path of the spilled output file (e.g. `/outputs/payments-api.log`)." },
      query: { type: "string", description: "Case-insensitive substring to search for (e.g. `SEV-1` or `INC-8492`)." },
    },
    required: ["path", "query"],
  },
};

const READ_LINES_TOOL: Anthropic.Tool = {
  name: "read_output_lines",
  description: "Read a 1-indexed line range (up to 60 lines) from a spilled output file.",
  input_schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path of the spilled output file." },
      start_line: { type: "integer", description: "1-indexed start line." },
      end_line: { type: "integer", description: "1-indexed end line (inclusive)." },
    },
    required: ["path", "start_line", "end_line"],
  },
};

export function formatToolLogResult(arm: OutputSpillArm, service: string, logText: string): {
  output: string;
  spilledPath?: string;
} {
  const lines = logText.split("\n");
  if (arm === "inline-full") {
    return { output: logText };
  }
  if (arm === "head-truncate") {
    if (lines.length <= HEAD_TRUNCATE_LINES) return { output: logText };
    const head = lines.slice(0, HEAD_TRUNCATE_LINES).join("\n");
    return {
      output: `${head}\n... [truncated ${lines.length - HEAD_TRUNCATE_LINES} more lines (${Buffer.byteLength(logText, "utf8")} bytes total)]`,
    };
  }
  const bytes = Buffer.byteLength(logText, "utf8");
  if (bytes <= SPILL_THRESHOLD_BYTES) return { output: logText };
  const spilledPath = `/outputs/${service}.log`;
  const preview = lines.slice(0, SPILL_PREVIEW_LINES).join("\n");
  return {
    spilledPath,
    output: [
      `[Output spilled to ${spilledPath}: ${lines.length} lines, ${bytes} bytes (> ${SPILL_THRESHOLD_BYTES} byte inline cap).]`,
      `Use \`grep_output(path, query)\` or \`read_output_lines(path, start_line, end_line)\` to inspect matching lines.`,
      `--- preview (lines 1-${SPILL_PREVIEW_LINES}) ---`,
      preview,
    ].join("\n"),
  };
}

export type OutputSpillRow = {
  batch: number;
  arm: OutputSpillArm;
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

export async function runOutputSpillTrial(opts: {
  arm: OutputSpillArm;
  scenario: OutputSpillScenario;
  modelOverride?: Model;
}): Promise<Omit<OutputSpillRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const tools: Anthropic.Tool[] =
    opts.arm === "spill-to-file" ? [FETCH_LOG_TOOL, GREP_OUTPUT_TOOL, READ_LINES_TOOL] : [FETCH_LOG_TOOL];

  const system =
    opts.arm === "spill-to-file"
      ? "You are an SRE incident analyst. Use `fetch_service_log` to retrieve logs; when large outputs are spilled to `/outputs/*.log`, use `grep_output` and `read_output_lines` to inspect only the relevant lines. Be concise and exact."
      : "You are an SRE incident analyst. Use `fetch_service_log` to inspect service logs and answer with exact identifiers from the log. Be concise and exact.";

  const spilledFiles = new Map<string, string>();
  let totalCost = 0;
  let totalInputTokens = 0;
  let totalTurns = 0;
  let toolCalls = 0;
  let errors = 0;

  const execute = (call: Anthropic.ToolUseBlock): string => {
    toolCalls += 1;
    const input = call.input as Record<string, unknown>;
    if (call.name === "fetch_service_log") {
      const svc = String(input.service ?? "");
      if (svc !== opts.scenario.service) {
        errors += 1;
        throw new Error(`Unknown service "${svc}". Available: ${opts.scenario.service}`);
      }
      const res = formatToolLogResult(opts.arm, svc, opts.scenario.logText);
      if (res.spilledPath) spilledFiles.set(res.spilledPath, opts.scenario.logText);
      return res.output;
    }
    if (call.name === "grep_output") {
      const path = String(input.path ?? "");
      const query = String(input.query ?? "").toLowerCase();
      const body = spilledFiles.get(path);
      if (!body) {
        errors += 1;
        throw new Error(`Spilled file not found: ${path}`);
      }
      if (!query) {
        errors += 1;
        throw new Error("Empty grep query.");
      }
      const hits: string[] = [];
      body.split("\n").forEach((line, idx) => {
        if (line.toLowerCase().includes(query)) hits.push(`${idx + 1}: ${line}`);
      });
      if (hits.length === 0) return `0 matches for "${input.query}" in ${path}.`;
      const shown = hits.slice(0, 30).join("\n");
      return hits.length > 30
        ? `${shown}\n... [${hits.length - 30} more matches truncated; refine query or use read_output_lines]`
        : shown;
    }
    if (call.name === "read_output_lines") {
      const path = String(input.path ?? "");
      const body = spilledFiles.get(path);
      if (!body) {
        errors += 1;
        throw new Error(`Spilled file not found: ${path}`);
      }
      const lines = body.split("\n");
      const start = Math.max(1, Number(input.start_line) || 1);
      const end = Math.min(lines.length, Math.max(start, Math.min(start + 59, Number(input.end_line) || start + 20)));
      return lines
        .slice(start - 1, end)
        .map((l, idx) => `${start + idx}: ${l}`)
        .join("\n");
    }
    errors += 1;
    throw new Error(`Unknown tool: ${call.name}`);
  };

  let turn1Answer = "";
  const out1 = await runAgent({
    model,
    modelId: MODEL,
    prompt: opts.scenario.turn1Prompt,
    system,
    tools,
    maxTurns: 6,
    execute,
    onTurn: ({ response }) => {
      totalCost += anthropicCost(response.usage, response.model) ?? 0;
      totalInputTokens +=
        (response.usage.input_tokens ?? 0) +
        (response.usage.cache_read_input_tokens ?? 0) +
        (response.usage.cache_creation_input_tokens ?? 0);
      const t = textOf(response);
      if (t) turn1Answer = t;
    },
  });
  totalTurns += out1.turns;

  // Turn 2: follow-up in the same conversation history so `inline-full` carries
  // the large tool_result across turns while `spill-to-file` greps on demand.
  let turn2Answer = "";
  const out2 = await runAgent({
    model,
    modelId: MODEL,
    prompt: opts.scenario.turn2Prompt,
    history: out1.messages,
    system,
    tools,
    maxTurns: 6,
    execute,
    onTurn: ({ response }) => {
      totalCost += anthropicCost(response.usage, response.model) ?? 0;
      totalInputTokens +=
        (response.usage.input_tokens ?? 0) +
        (response.usage.cache_read_input_tokens ?? 0) +
        (response.usage.cache_creation_input_tokens ?? 0);
      const t = textOf(response);
      if (t) turn2Answer = t;
    },
  });
  totalTurns += out2.turns;

  const v1 = opts.scenario.checkTurn1(turn1Answer);
  const v2 = opts.scenario.checkTurn2(turn2Answer);
  const pass = v1.ok && v2.ok;
  const reasons = [v1.reason, v2.reason].filter(Boolean);

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass,
    turns: totalTurns,
    tool_calls: toolCalls,
    total_input_tokens: totalInputTokens,
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors,
  };
}

export async function runOutputSpillSweep(opts: {
  runs: number;
  arms?: readonly OutputSpillArm[];
  scenarios?: readonly OutputSpillScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: OutputSpillRow[]; totalUsd: number }> {
  const arms = opts.arms ?? OUTPUT_SPILL_ARMS;
  const scenarios = opts.scenarios ?? OUTPUT_SPILL_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# output-spilling-sc025 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: OutputSpillRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runOutputSpillTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: OutputSpillRow = { batch, ...res };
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
      arms: { type: "string", default: OUTPUT_SPILL_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as OutputSpillArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runOutputSpillSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
