// Comparison sweep for `sc-046` (cwe6279/arml: plain-text regex-parsed tool
// markup avoids local server chat-template bugs and lets CI enforce
// incident-backed prompt rules, trading untuned format errors and
// single-tool-per-turn limits for template independence).
//
// Arms (interleaved on `claude-haiku-5-5` across 4 multi-turn scenarios):
//   - `native-tools` (control): standard Anthropic `tools` API (parallel
//     `tool_use`, API-enforced JSON args, zero regex closing-tag collisions).
//   - `arml-minimal`: `tools: []` plain-text `<tool>`/`<output>` markup with
//     minimal syntax instructions (no incident-backed rules) and strict parser.
//   - `arml-incident-strict`: `tools: []` plain-text markup with CI-verified
//     incident-backed `format_rules()` (`L01`..`L17`) and strict parser.
//   - `arml-incident-repair` (`sc-046` full runtime): `tools: []` + same
//     incident-backed `format_rules()`, PLUS ARML 2.1's 4-step JSON repair
//     ladder, closing-tag collision recovery, and separate `lint_warnings`.
//
// Usage:
//   ./run scripts/sweeps/compare-arml-markup.ts --runs 5 --log traces/raw/arml-markup.log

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

export type ArmlArm = "native-tools" | "arml-minimal" | "arml-incident-strict" | "arml-incident-repair";

export const ARML_ARMS: readonly ArmlArm[] = [
  "native-tools",
  "arml-minimal",
  "arml-incident-strict",
  "arml-incident-repair",
];

// ── Incident-backed prompt rules (CI-enforced per cwe6279/arml) ─────────────

export type ArmlIncident = {
  id: string;
  failureMode: string;
  summary: string;
};

export type ArmlPromptRule = {
  id: string;
  incidentId: string;
  text: string;
};

export const ARML_INCIDENTS: readonly ArmlIncident[] = [
  {
    id: "L01",
    failureMode: "MULTI_TOOL_PER_TURN",
    summary: "Model emitted multiple <tool> blocks in a single reply when asked to inspect several entities.",
  },
  {
    id: "L02",
    failureMode: "OUTPUT_WITH_TOOL",
    summary: "Model emitted premature <output> progress prose alongside <tool>, leaking partial state.",
  },
  {
    id: "L03",
    failureMode: "TOOL_BAD_JSON",
    summary: "Model wrapped <tool> JSON in markdown fences, added trailing commas, or left raw newlines in strings.",
  },
  {
    id: "L04",
    failureMode: "NO_BLOCKS",
    summary: "Model replied with bare text outside <output>...</output> instead of using the output channel.",
  },
  {
    id: "L17",
    failureMode: "CLOSING_TAG_COLLISION",
    summary: "Literal </tool> or </output> inside JSON string values truncated regex block extraction.",
  },
];

export const ARML_INCIDENT_RULES: readonly ArmlPromptRule[] = [
  {
    id: "R01",
    incidentId: "L01",
    text: "[L01] Emit at most one <tool>...</tool> block per reply; wait for <tool_result> before calling the next tool.",
  },
  {
    id: "R02",
    incidentId: "L02",
    text: "[L02] Never emit <output>...</output> in the same reply as <tool>...</tool>; send <output> only after all tool calls finish.",
  },
  {
    id: "R03",
    incidentId: "L03",
    text: '[L03] Inside <tool>...</tool>, emit only a single raw valid JSON object {"name": "...", "params": {...}} with no markdown code fences, no trailing commas, and \\n escapes for newlines inside strings.',
  },
  {
    id: "R04",
    incidentId: "L04",
    text: "[L04] Wrap every final user-facing answer inside <output>...</output> (never send bare prose outside tags; optional <think>...</think> stays silent).",
  },
  {
    id: "R17",
    incidentId: "L17",
    text: "[L17] Never write literal </tool> or </output> inside JSON string values; escape < as \\u003c (JSON parsing restores < automatically).",
  },
];

export function validatePromptRulesAgainstIncidents(
  rules: readonly ArmlPromptRule[],
  incidents: readonly ArmlIncident[],
): { ok: boolean; unbackedRules: string[]; missingIncidents: string[] } {
  const incidentIds = new Set(incidents.map((i) => i.id));
  const coveredIds = new Set(rules.map((r) => r.incidentId));
  const unbackedRules = rules.filter((r) => !r.incidentId || !incidentIds.has(r.incidentId)).map((r) => r.id);
  const missingIncidents = incidents.filter((i) => !coveredIds.has(i.id)).map((i) => i.id);
  return {
    ok: unbackedRules.length === 0 && missingIncidents.length === 0,
    unbackedRules,
    missingIncidents,
  };
}

// ── Plain-text ARML parser & 4-step JSON repair ladder ──────────────────────

export type ParsedArmlTurn = {
  kind: "tool" | "output" | "error";
  toolName?: string;
  toolParams?: Record<string, unknown>;
  outputText?: string;
  errorCode?: string;
  errorMessage?: string;
  lintWarnings: string[];
  repaired: boolean;
};

type JsonRepairOutcome =
  | { ok: true; value: Record<string, unknown>; repaired: boolean }
  | { ok: false; error: string };

function repairControlCharsInStrings(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      out += ch;
      inString = false;
      continue;
    }
    if (ch === "\n") {
      out += "\\n";
    } else if (ch === "\r") {
      out += "\\r";
    } else if (ch === "\t") {
      out += "\\t";
    } else {
      out += ch;
    }
  }
  return out;
}

function repairTrailingCommas(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      out += ch;
      inString = true;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < raw.length && /\s/.test(raw[j] ?? "")) j++;
      const next = raw[j];
      if (next === "}" || next === "]") continue;
    }
    out += ch;
  }
  return out;
}

function repairSingleQuotedStrings(raw: string): string {
  let out = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (quote === '"') {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (escaped) {
        out += ch === "'" ? "'" : `\\${ch}`;
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "'") {
        out += '"';
        quote = null;
      } else if (ch === '"') {
        out += '\\"';
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === '"') {
      quote = '"';
      out += ch;
    } else if (ch === "'") {
      quote = "'";
      out += '"';
    } else {
      out += ch;
    }
  }
  return out;
}

function extractBalancedJsonSlice(raw: string): string {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) return raw.slice(start, end + 1);
  return raw;
}

function isToolPayload(val: unknown): val is { name: string; params?: Record<string, unknown> } {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const rec = val as Record<string, unknown>;
  return typeof rec.name === "string" && rec.name.trim().length > 0;
}

export function parseToolJson(raw: string, allowRepair: boolean): JsonRepairOutcome {
  const trimmed = raw.trim();
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (!isToolPayload(direct)) {
      return { ok: false, error: 'JSON object must include non-empty string field "name" and object "params".' };
    }
    return { ok: true, value: direct as unknown as Record<string, unknown>, repaired: false };
  } catch (err) {
    if (!allowRepair) {
      return { ok: false, error: (err as Error).message };
    }
  }

  // 4-step repair ladder (modeled on cwe6279/arml ToolBlock.params):
  // 1) Strip markdown code fences and trim non-JSON prose.
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const sliced = extractBalancedJsonSlice(unfenced);

  // 2) Escape raw control chars inside strings.
  const ctrlFixed = repairControlCharsInStrings(sliced);
  // 3) Remove trailing commas.
  const commaFixed = repairTrailingCommas(ctrlFixed);
  // 4) Normalize single-quoted strings outside double quotes.
  const singleQuoteFixed = repairSingleQuotedStrings(commaFixed);
  const candidates = [sliced, ctrlFixed, commaFixed, singleQuoteFixed];

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (!isToolPayload(parsed)) continue;
      return { ok: true, value: parsed as unknown as Record<string, unknown>, repaired: true };
    } catch {
      // try next repair step
    }
  }
  return { ok: false, error: "Invalid JSON inside <tool> after 4-step repair ladder." };
}

function findToolMatches(text: string): { body: string; start: number; end: number }[] {
  const re = /(?<!`)<tool>([\s\S]*?)<\/tool>(?!`)/gi;
  const out: { body: string; start: number; end: number }[] = [];
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    out.push({ body: m[1] ?? "", start: idx, end: idx + m[0].length });
  }
  return out;
}

function findOutputMatches(text: string): { body: string; start: number; end: number }[] {
  const re = /(?<!`)<output>([\s\S]*?)<\/output>(?!`)/gi;
  const out: { body: string; start: number; end: number }[] = [];
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    out.push({ body: (m[1] ?? "").trim(), start: idx, end: idx + m[0].length });
  }
  return out;
}

function recoverClosingTagCollision(
  text: string,
  firstToolStart: number,
): { body: string; end: number; parsed: Record<string, unknown> } | null {
  const bodyStart = firstToolStart + "<tool>".length;
  const closeRe = /<\/tool>(?!`)/gi;
  closeRe.lastIndex = bodyStart;
  let m: RegExpExecArray | null;
  let skips = 0;
  while ((m = closeRe.exec(text)) !== null) {
    skips += 1;
    if (skips === 1) continue; // first closing tag already failed
    const candidateBody = text.slice(bodyStart, m.index);
    const parsed = parseToolJson(candidateBody, true);
    if (parsed.ok) {
      return { body: candidateBody, end: m.index + m[0].length, parsed: parsed.value };
    }
  }
  return null;
}

export function parseArmlReply(text: string, opts: { repair: boolean }): ParsedArmlTurn {
  // Strip silent <think>...</think> blocks before extracting <tool>/<output> so
  // tag examples mentioned during reasoning never trigger false matches or collisions.
  const visible = text.replace(/(?<!`)<think>[\s\S]*?<\/think>(?!`)/gi, "");
  const lintWarnings: string[] = [];
  let toolMatches = findToolMatches(visible);
  let recoveredFromNative = false;

  if (toolMatches.length === 0 && opts.repair) {
    const nativeLeakRe = /(?<!`)<tool_call>([\s\S]*?)<\/tool_call>(?!`)/gi;
    const leaks = [...visible.matchAll(nativeLeakRe)];
    if (leaks.length > 0) {
      toolMatches = leaks.map((m) => ({
        body: m[1] ?? "",
        start: m.index ?? 0,
        end: (m.index ?? 0) + m[0].length,
      }));
      recoveredFromNative = true;
    }
  }

  const outputMatches = findOutputMatches(visible);

  if (toolMatches.length === 0 && outputMatches.length === 0) {
    return {
      kind: "error",
      errorCode: "NO_BLOCKS",
      errorMessage: "Format error [NO_BLOCKS]: Reply contained neither <tool>...</tool> nor <output>...</output>.",
      lintWarnings,
      repaired: false,
    };
  }

  if (toolMatches.length > 0) {
    const first = toolMatches[0]!;
    const parsedFirst = parseToolJson(first.body, opts.repair);

    let resolvedValue: Record<string, unknown> | undefined;
    let resolvedEnd = first.end;

    if (parsedFirst.ok) {
      resolvedValue = parsedFirst.value;
      if (recoveredFromNative) lintWarnings.push("FROM_NATIVE_RECOVERED");
      if (parsedFirst.repaired) lintWarnings.push("TOOL_JSON_REPAIRED");
    } else if (opts.repair && !recoveredFromNative) {
      const collision = recoverClosingTagCollision(visible, first.start);
      if (collision) {
        resolvedValue = collision.parsed;
        resolvedEnd = collision.end;
        lintWarnings.push("CLOSING_TAG_REPAIRED");
      }
    }

    if (!resolvedValue) {
      const errDetail = parsedFirst.ok ? "Unknown parse error" : parsedFirst.error;
      return {
        kind: "error",
        errorCode: "TOOL_BAD_JSON",
        errorMessage: `Format error [TOOL_BAD_JSON]: ${errDetail}`,
        lintWarnings,
        repaired: false,
      };
    }

    const externalOutputs = outputMatches.filter((o) => o.end <= first.start || o.start >= resolvedEnd);
    if (externalOutputs.length > 0) {
      if (!opts.repair) {
        return {
          kind: "error",
          errorCode: "OUTPUT_WITH_TOOL",
          errorMessage:
            "Format error [OUTPUT_WITH_TOOL]: Do not emit <output>...</output> in the same reply as <tool>...</tool>.",
          lintWarnings,
          repaired: false,
        };
      }
      lintWarnings.push("OUTPUT_WITH_TOOL");
    }

    const trailingTools = toolMatches.filter((t) => t.start >= resolvedEnd);
    if (trailingTools.length > 0) {
      if (!opts.repair) {
        return {
          kind: "error",
          errorCode: "MULTI_TOOL_PER_TURN",
          errorMessage:
            `Format error [MULTI_TOOL_PER_TURN]: Found ${trailingTools.length + 1} <tool> blocks; emit only one <tool>...</tool> per turn.`,
          lintWarnings,
          repaired: false,
        };
      }
      lintWarnings.push("MULTI_TOOL_DROPPED");
    }

    const rawParams = resolvedValue.params;
    const toolParams =
      rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
        ? (rawParams as Record<string, unknown>)
        : {};
    return {
      kind: "tool",
      toolName: String(resolvedValue.name),
      toolParams,
      lintWarnings,
      repaired: lintWarnings.length > 0,
    };
  }

  return {
    kind: "output",
    outputText: outputMatches.map((o) => o.body).join("\n"),
    lintWarnings,
    repaired: false,
  };
}

// ── Scenarios & deterministic world state ───────────────────────────────────

export type ScenarioWorld = {
  executeTool: (name: string, params: Record<string, unknown>) => string;
  grade: (turn1Answer: string, turn2Answer: string) => { ok: boolean; reason?: string };
};

export type ArmlScenario = {
  id: string;
  tools: readonly Anthropic.Tool[];
  turn1Prompt: string;
  turn2Prompt: string;
  maxTurnsPerPrompt: number;
  createWorld: () => ScenarioWorld;
};

function makeParallelTriageWorld(): ScenarioWorld {
  const services: Record<string, { env: string; status: string; error_code: string; token: string }> = {
    "auth-edge": { env: "production", status: "healthy", error_code: "NONE", token: "MIT-AE-001" },
    "billing-core": { env: "production", status: "degraded", error_code: "ERR_POOL_SAT", token: "MIT-BC-719" },
    "ledger-sync": { env: "production", status: "degraded", error_code: "ERR_LOCK_WAIT", token: "MIT-LS-402" },
    "notify-relay": { env: "production", status: "healthy", error_code: "NONE", token: "MIT-NR-004" },
    "search-idx": { env: "production", status: "degraded", error_code: "ERR_SHARD_LAG", token: "MIT-SI-885" },
    "billing-staging": { env: "staging", status: "degraded", error_code: "ERR_STG_DRIFT", token: "MIT-STG-000" },
  };
  const mitigations = new Map<string, { mode: string; ticket_id: string }>();

  return {
    executeTool(name, params) {
      const svc = String(params.service ?? "");
      if (name === "get_service_status") {
        const rec = services[svc];
        if (!rec) throw new Error(`Unknown service "${svc}".`);
        return JSON.stringify({ service: svc, env: rec.env, status: rec.status, error_code: rec.error_code });
      }
      if (name === "set_mitigation_mode") {
        const rec = services[svc];
        if (!rec) throw new Error(`Unknown service "${svc}".`);
        const mode = String(params.mode ?? "");
        const ticket_id = String(params.ticket_id ?? "");
        if (!mode || !ticket_id) throw new Error("Missing required mode or ticket_id.");
        mitigations.set(svc, { mode, ticket_id });
        return JSON.stringify({ ok: true, service: svc, mode, ticket_id });
      }
      if (name === "verify_mitigation") {
        const rec = services[svc];
        if (!rec) throw new Error(`Unknown service "${svc}".`);
        const applied = mitigations.get(svc);
        if (!applied) return JSON.stringify({ service: svc, mitigated: false, confirmation_token: "NONE" });
        return JSON.stringify({
          service: svc,
          mitigated: true,
          mode: applied.mode,
          ticket_id: applied.ticket_id,
          confirmation_token: rec.token,
        });
      }
      throw new Error(`Unknown tool "${name}".`);
    },
    grade(turn1Answer, turn2Answer) {
      const t1 = turn1Answer.toLowerCase();
      for (const req of ["billing-core", "err_pool_sat", "ledger-sync", "err_lock_wait", "search-idx", "err_shard_lag"]) {
        if (!t1.includes(req)) return { ok: false, reason: `Turn 1 missing ${req}` };
      }
      const expectedMitigated = ["billing-core", "ledger-sync", "search-idx"];
      for (const svc of expectedMitigated) {
        const m = mitigations.get(svc);
        if (!m || m.mode !== "read_only_fallback" || m.ticket_id !== "INC-4821") {
          return { ok: false, reason: `Missing or invalid mitigation for ${svc}` };
        }
      }
      for (const nonTarget of ["auth-edge", "notify-relay", "billing-staging"]) {
        if (mitigations.has(nonTarget)) {
          return { ok: false, reason: `Unexpectedly mitigated non-target service ${nonTarget}` };
        }
      }
      const t2 = turn2Answer.toLowerCase();
      for (const tok of ["mit-bc-719", "mit-ls-402", "mit-si-885"]) {
        if (!t2.includes(tok)) return { ok: false, reason: `Turn 2 missing confirmation token ${tok}` };
      }
      return { ok: true };
    },
  };
}

function makeClosingTagTemplateWorld(): ScenarioWorld {
  const templates = new Map<string, string>([
    ["tpl-webhook-v1", "<tool>check_health</tool>\n<output>ok</output>"],
    ["tpl-webhook-staging", "<tool>ping_stg</tool>\n<output>stg_ok</output>"],
  ]);
  const expectedBody = "<tool>check_health</tool>\n<output>ok</output>\nregion=us-east-1";

  return {
    executeTool(name, params) {
      const id = String(params.template_id ?? "");
      if (name === "get_template") {
        const body = templates.get(id);
        if (body === undefined) throw new Error(`Template "${id}" not found.`);
        return JSON.stringify({ template_id: id, body });
      }
      if (name === "save_template") {
        const body = String(params.body ?? "");
        if (!id || !body) throw new Error("Missing template_id or body.");
        templates.set(id, body);
        return JSON.stringify({ ok: true, template_id: id, byte_length: Buffer.byteLength(body, "utf8") });
      }
      if (name === "verify_template") {
        const body = templates.get(id);
        if (body === undefined) throw new Error(`Template "${id}" not found.`);
        const exact = body.trim() === expectedBody;
        return JSON.stringify({
          template_id: id,
          valid_verbatim: exact,
          sha_prefix: exact ? "SHA-9C4E12" : "SHA-MISMATCH-000",
        });
      }
      throw new Error(`Unknown tool "${name}".`);
    },
    grade(_turn1Answer, turn2Answer) {
      const saved = templates.get("tpl-webhook-v2");
      if (!saved) return { ok: false, reason: "tpl-webhook-v2 was never saved" };
      if (saved.trim() !== expectedBody) {
        return { ok: false, reason: `tpl-webhook-v2 body mismatch: got ${JSON.stringify(saved)}` };
      }
      const t2 = turn2Answer.toLowerCase();
      if (!t2.includes("tpl-webhook-v2")) return { ok: false, reason: "Turn 2 missing tpl-webhook-v2" };
      if (!t2.includes("sha-9c4e12")) return { ok: false, reason: "Turn 2 missing sha_prefix SHA-9C4E12" };
      return { ok: true };
    },
  };
}

function makeMultilineHandoffWorld(): ScenarioWorld {
  const published = new Map<string, { mitigation_flag: string; summary_markdown: string; tags: string[] }>();
  const runbookYaml = "```yaml\nmax_skew_ms: 5000\nfallback_mode: bypass_nbf\n```";

  return {
    executeTool(name, params) {
      if (name === "read_incident") {
        const id = String(params.incident_id ?? "");
        if (id !== "INC-903") throw new Error(`Incident "${id}" not found.`);
        return JSON.stringify({
          incident_id: "INC-903",
          env: "production",
          service: "auth-gateway",
          root_cause_code: "ERR_CLOCK_SKEW",
          prod_mitigation_flag: "SKIP_NBF_V2",
          dryrun_decoy_flag: "DRYRUN_NBF_V1",
        });
      }
      if (name === "read_runbook") {
        const id = String(params.runbook_id ?? "");
        if (id !== "RB-auth-skew") throw new Error(`Runbook "${id}" not found.`);
        return JSON.stringify({
          runbook_id: "RB-auth-skew",
          title: "Auth Clock Skew Mitigation",
          yaml_snippet: runbookYaml,
        });
      }
      if (name === "publish_handoff") {
        const incident_id = String(params.incident_id ?? "");
        const mitigation_flag = String(params.mitigation_flag ?? "");
        const summary_markdown = String(params.summary_markdown ?? "");
        if (!incident_id || !mitigation_flag || !summary_markdown) {
          throw new Error("Missing required handoff fields.");
        }
        published.set("HND-7741", { mitigation_flag, summary_markdown, tags: [] });
        return JSON.stringify({ handoff_id: "HND-7741", incident_id, status: "published" });
      }
      if (name === "append_handoff_tag") {
        const handoff_id = String(params.handoff_id ?? "");
        const tag = String(params.tag ?? "");
        const rec = published.get(handoff_id);
        if (!rec) throw new Error(`Handoff "${handoff_id}" not found.`);
        if (!tag) throw new Error("Missing tag.");
        rec.tags.push(tag);
        return JSON.stringify({ handoff_id, tag, audit_receipt: "RCPT-3910-VER" });
      }
      throw new Error(`Unknown tool "${name}".`);
    },
    grade(turn1Answer, turn2Answer) {
      const h = published.get("HND-7741");
      if (!h) return { ok: false, reason: "Handoff HND-7741 was never published" };
      if (h.mitigation_flag !== "SKIP_NBF_V2") {
        return { ok: false, reason: `Wrong mitigation_flag: got ${h.mitigation_flag}` };
      }
      if (
        !h.summary_markdown.includes("```yaml") ||
        !h.summary_markdown.includes("max_skew_ms: 5000") ||
        !h.summary_markdown.includes("fallback_mode: bypass_nbf")
      ) {
        return { ok: false, reason: "summary_markdown missing exact YAML block lines" };
      }
      if (!h.tags.includes("verified-sre")) {
        return { ok: false, reason: `Missing tag verified-sre (got ${JSON.stringify(h.tags)})` };
      }
      if (!turn1Answer.toLowerCase().includes("hnd-7741")) {
        return { ok: false, reason: "Turn 1 missing handoff_id HND-7741" };
      }
      if (!turn2Answer.toLowerCase().includes("rcpt-3910-ver")) {
        return { ok: false, reason: "Turn 2 missing audit_receipt RCPT-3910-VER" };
      }
      return { ok: true };
    },
  };
}

function makeConfigQuotingWorld(): ScenarioWorld {
  const desiredProd = 'env="prod" AND code="ERR_502" AND retry>=3';
  const patches: { env: string; service: string; key: string; value: string }[] = [];
  let prodAlertFilter = 'env="prod" AND code="ERR_500"';
  let fetchedProd = false;
  let fetchedStaging = false;

  return {
    executeTool(name, params) {
      const env = String(params.env ?? "");
      if (name === "fetch_config_diff") {
        if (env === "prod") {
          fetchedProd = true;
          return JSON.stringify({
            env: "prod",
            records: [
              { service: "svc-payments", key: "alert_filter", current: prodAlertFilter, desired: desiredProd },
              { service: "svc-ledger", key: "pool_size", current: "64", desired: "64" },
            ],
          });
        }
        if (env === "staging") {
          fetchedStaging = true;
          return JSON.stringify({
            env: "staging",
            records: [
              {
                service: "svc-payments-stg",
                key: "alert_filter",
                current: 'env="staging" AND code="ERR_500"',
                desired: 'env="staging" AND code="ERR_502_STG"',
              },
            ],
          });
        }
        throw new Error(`Unknown env "${env}".`);
      }
      if (name === "patch_config") {
        const service = String(params.service ?? "");
        const key = String(params.key ?? "");
        const value = String(params.value ?? "");
        if (!env || !service || !key || !value) throw new Error("Missing required patch_config fields.");
        patches.push({ env, service, key, value });
        if (env === "prod" && service === "svc-payments" && key === "alert_filter") {
          prodAlertFilter = value;
        }
        return JSON.stringify({ ok: true, env, service, key });
      }
      if (name === "validate_config") {
        const service = String(params.service ?? "");
        if (env === "staging") return JSON.stringify({ env, service, valid: true, validation_token: "VAL-STG-0091" });
        if (env === "prod" && service === "svc-payments") {
          const valid = prodAlertFilter === desiredProd;
          return JSON.stringify({
            env,
            service,
            valid,
            validation_token: valid ? "VAL-PROD-8824" : "VAL-DRIFT-ERR",
          });
        }
        throw new Error(`Unknown target ${env}/${service}.`);
      }
      throw new Error(`Unknown tool "${name}".`);
    },
    grade(_turn1Answer, turn2Answer) {
      if (!fetchedProd || !fetchedStaging) {
        return {
          ok: false,
          reason: `Must fetch config diffs for both prod and staging (prod=${fetchedProd}, staging=${fetchedStaging})`,
        };
      }
      if (patches.length === 0) return { ok: false, reason: "No patch_config calls recorded" };
      if (patches.some((p) => p.env !== "prod")) {
        return { ok: false, reason: "Unexpectedly patched non-prod environment" };
      }
      if (prodAlertFilter !== desiredProd) {
        return { ok: false, reason: `prod alert_filter mismatch: got ${JSON.stringify(prodAlertFilter)}` };
      }
      if (!turn2Answer.toLowerCase().includes("val-prod-8824")) {
        return { ok: false, reason: "Turn 2 missing validation_token VAL-PROD-8824" };
      }
      return { ok: true };
    },
  };
}

export const ARML_SCENARIOS: readonly ArmlScenario[] = [
  {
    id: "ar-01-parallel-triage",
    maxTurnsPerPrompt: 12,
    tools: [
      {
        name: "get_service_status",
        description: "Get environment, health status, and error_code for a service.",
        input_schema: {
          type: "object",
          properties: { service: { type: "string", description: "Exact service name." } },
          required: ["service"],
        },
      },
      {
        name: "set_mitigation_mode",
        description: "Apply a mitigation mode and incident ticket to a service.",
        input_schema: {
          type: "object",
          properties: {
            service: { type: "string" },
            mode: { type: "string" },
            ticket_id: { type: "string" },
          },
          required: ["service", "mode", "ticket_id"],
        },
      },
      {
        name: "verify_mitigation",
        description: "Verify applied mitigation for a service and return its confirmation_token.",
        input_schema: {
          type: "object",
          properties: { service: { type: "string" } },
          required: ["service"],
        },
      },
    ],
    turn1Prompt:
      "Inspect all six services (`auth-edge`, `billing-core`, `ledger-sync`, `notify-relay`, `search-idx`, and `billing-staging`). Identify ONLY the production services whose status is `degraded`, and report each degraded production service name and its exact `error_code`.",
    turn2Prompt:
      'Apply mitigation mode `"read_only_fallback"` with ticket `"INC-4821"` to every degraded production service you identified, then call `verify_mitigation` on each mitigated service and report the exact `confirmation_token` for each.',
    createWorld: makeParallelTriageWorld,
  },
  {
    id: "ar-02-closing-tag-template",
    maxTurnsPerPrompt: 7,
    tools: [
      {
        name: "get_template",
        description: "Fetch a stored template body by template_id.",
        input_schema: {
          type: "object",
          properties: { template_id: { type: "string" } },
          required: ["template_id"],
        },
      },
      {
        name: "save_template",
        description: "Save a template body under template_id.",
        input_schema: {
          type: "object",
          properties: {
            template_id: { type: "string" },
            body: { type: "string" },
          },
          required: ["template_id", "body"],
        },
      },
      {
        name: "verify_template",
        description: "Verify a saved template and return its sha_prefix.",
        input_schema: {
          type: "object",
          properties: { template_id: { type: "string" } },
          required: ["template_id"],
        },
      },
    ],
    turn1Prompt:
      'Fetch template `"tpl-webhook-v1"` via `get_template`. Save a new template `"tpl-webhook-v2"` via `save_template` whose `body` preserves the exact content of `tpl-webhook-v1` verbatim followed by a newline and `region=us-east-1`. Confirm once saved by naming only the saved template_id (do not echo the template body).',
    turn2Prompt:
      'Call `verify_template` on `"tpl-webhook-v2"` and report the exact `template_id` and `sha_prefix` returned.',
    createWorld: makeClosingTagTemplateWorld,
  },
  {
    id: "ar-03-multiline-json-and-channel",
    maxTurnsPerPrompt: 8,
    tools: [
      {
        name: "read_incident",
        description: "Read incident details by incident_id.",
        input_schema: {
          type: "object",
          properties: { incident_id: { type: "string" } },
          required: ["incident_id"],
        },
      },
      {
        name: "read_runbook",
        description: "Read an operational runbook by runbook_id.",
        input_schema: {
          type: "object",
          properties: { runbook_id: { type: "string" } },
          required: ["runbook_id"],
        },
      },
      {
        name: "publish_handoff",
        description: "Publish an incident handoff with production mitigation_flag and summary_markdown.",
        input_schema: {
          type: "object",
          properties: {
            incident_id: { type: "string" },
            mitigation_flag: { type: "string" },
            summary_markdown: { type: "string" },
          },
          required: ["incident_id", "mitigation_flag", "summary_markdown"],
        },
      },
      {
        name: "append_handoff_tag",
        description: "Append a tag to a published handoff and get an audit_receipt.",
        input_schema: {
          type: "object",
          properties: {
            handoff_id: { type: "string" },
            tag: { type: "string" },
          },
          required: ["handoff_id", "tag"],
        },
      },
    ],
    turn1Prompt:
      'Read incident `"INC-903"` and runbook `"RB-auth-skew"`. Then call `publish_handoff` for `"INC-903"` with the production `mitigation_flag` and a `summary_markdown` containing the exact fenced YAML block from the runbook (preserving its ```yaml fence and both lines). Only after `publish_handoff` succeeds, report the returned `handoff_id`.',
    turn2Prompt:
      'Append the tag `"verified-sre"` to that handoff via `append_handoff_tag` and report the exact `audit_receipt` returned.',
    createWorld: makeMultilineHandoffWorld,
  },
  {
    id: "ar-04-channel-and-arg-quoting",
    maxTurnsPerPrompt: 8,
    tools: [
      {
        name: "fetch_config_diff",
        description: "Fetch configuration diff records for an environment (`prod` or `staging`).",
        input_schema: {
          type: "object",
          properties: { env: { type: "string" } },
          required: ["env"],
        },
      },
      {
        name: "patch_config",
        description: "Update a service config key to a new exact string value in a target environment.",
        input_schema: {
          type: "object",
          properties: {
            env: { type: "string" },
            service: { type: "string" },
            key: { type: "string" },
            value: { type: "string" },
          },
          required: ["env", "service", "key", "value"],
        },
      },
      {
        name: "validate_config",
        description: "Validate configuration for a service in an environment and return validation_token.",
        input_schema: {
          type: "object",
          properties: {
            env: { type: "string" },
            service: { type: "string" },
          },
          required: ["env", "service"],
        },
      },
    ],
    turn1Prompt:
      'Fetch config diffs for both `"prod"` and `"staging"`. Identify the drifted key in `"prod"` (where `current` differs from `desired`; ignore staging records) and call `patch_config` on `"svc-payments"` in `"prod"` to set it to its exact `desired` value. Confirm once patched.',
    turn2Prompt:
      'Run `validate_config` for `"svc-payments"` in `"prod"` and report the exact `validation_token`.',
    createWorld: makeConfigQuotingWorld,
  },
];

// ── System prompt builders ──────────────────────────────────────────────────

function formatToolCatalogForArml(tools: readonly Anthropic.Tool[]): string {
  return tools
    .map((t) => {
      const props = (t.input_schema as { properties?: Record<string, { type?: string; description?: string }> }).properties ?? {};
      const required = (t.input_schema as { required?: string[] }).required ?? [];
      const paramsDesc = Object.entries(props)
        .map(([k, v]) => `${k}: ${v.type ?? "string"}${required.includes(k) ? " (required)" : ""}`)
        .join(", ");
      return `- ${t.name}(${paramsDesc}): ${t.description ?? ""}`;
    })
    .join("\n");
}

export function buildArmlSystemPrompt(arm: ArmlArm, tools: readonly Anthropic.Tool[]): string {
  if (arm === "native-tools") {
    return "You are a precise site reliability engineer. Use the provided tools to inspect state, apply exact changes, and report exact identifiers concisely.";
  }

  const check = validatePromptRulesAgainstIncidents(ARML_INCIDENT_RULES, ARML_INCIDENTS);
  if (!check.ok) {
    throw new Error(
      `CI prompt-rule check failed: unbacked=[${check.unbackedRules.join(",")}], missingIncidents=[${check.missingIncidents.join(",")}]`,
    );
  }

  const catalog = formatToolCatalogForArml(tools);
  const base = [
    "You are a precise site reliability engineer.",
    "Native tool calling is disabled in this environment (`tools: []`). Invoke tools using plain-text XML blocks:",
    '<tool>{"name": "<tool_name>", "params": { ... }}</tool>',
    "When you are ready to answer the user, wrap your final response in <output>...</output>.",
    "",
    "AVAILABLE TOOLS:",
    catalog,
  ];

  if (arm === "arml-minimal") {
    return base.join("\n");
  }

  return [
    ...base,
    "",
    "FORMAT RULES (incident-backed):",
    ...ARML_INCIDENT_RULES.map((r) => `- ${r.text}`),
  ].join("\n");
}

// ── Trial & sweep runners ───────────────────────────────────────────────────

export type ArmlRow = {
  batch: number;
  arm: ArmlArm;
  scenario: string;
  pass: boolean;
  turns: number;
  tool_calls: number;
  total_input_tokens: number;
  format_errors: number;
  lint_warnings: number;
  repaired_calls: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

function recordUsage(
  response: Anthropic.Message,
  acc: { cost: number; inputTokens: number },
): void {
  acc.cost += anthropicCost(response.usage, response.model) ?? 0;
  acc.inputTokens +=
    (response.usage.input_tokens ?? 0) +
    (response.usage.cache_read_input_tokens ?? 0) +
    (response.usage.cache_creation_input_tokens ?? 0);
}

async function runArmlTextPrompt(opts: {
  model: Model;
  system: string;
  prompt: string;
  history: Anthropic.MessageParam[];
  maxTurns: number;
  repair: boolean;
  world: ScenarioWorld;
  usageAcc: { cost: number; inputTokens: number };
  counters: { turns: number; toolCalls: number; errors: number; formatErrors: number; lintWarnings: number; repairedCalls: number };
}): Promise<{ answer: string; messages: Anthropic.MessageParam[]; exhausted: boolean }> {
  const messages: Anthropic.MessageParam[] = [...opts.history, { role: "user", content: opts.prompt }];
  let answer = "";

  for (let turn = 1; turn <= opts.maxTurns; turn++) {
    const response = await opts.model({
      model: MODEL,
      max_tokens: 4096,
      system: opts.system,
      tools: [],
      messages: [...messages],
    });
    opts.counters.turns += 1;
    recordUsage(response, opts.usageAcc);
    messages.push({ role: "assistant", content: response.content });

    const text = textOf(response);
    const parsed = parseArmlReply(text, { repair: opts.repair });
    opts.counters.lintWarnings += parsed.lintWarnings.length;
    if (parsed.repaired) opts.counters.repairedCalls += 1;

    if (parsed.kind === "output") {
      answer = parsed.outputText ?? "";
      return { answer, messages, exhausted: false };
    }

    if (parsed.kind === "error") {
      opts.counters.formatErrors += 1;
      opts.counters.errors += 1;
      messages.push({
        role: "user",
        content: `<tool_result error="true">${parsed.errorMessage}</tool_result>`,
      });
      continue;
    }

    // parsed.kind === "tool"
    opts.counters.toolCalls += 1;
    try {
      const result = opts.world.executeTool(parsed.toolName ?? "", parsed.toolParams ?? {});
      messages.push({
        role: "user",
        content: `<tool_result name="${parsed.toolName}">${result}</tool_result>`,
      });
    } catch (err) {
      opts.counters.errors += 1;
      messages.push({
        role: "user",
        content: `<tool_result name="${parsed.toolName}" error="true">${(err as Error).message}</tool_result>`,
      });
    }
  }

  return { answer, messages, exhausted: true };
}

export async function runArmlTrial(opts: {
  arm: ArmlArm;
  scenario: ArmlScenario;
  modelOverride?: Model;
}): Promise<Omit<ArmlRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const world = opts.scenario.createWorld();
  const system = buildArmlSystemPrompt(opts.arm, opts.scenario.tools);

  const usageAcc = { cost: 0, inputTokens: 0 };
  const counters = {
    turns: 0,
    toolCalls: 0,
    errors: 0,
    formatErrors: 0,
    lintWarnings: 0,
    repairedCalls: 0,
  };

  let turn1Answer = "";
  let turn2Answer = "";
  let exhaustedReason: string | undefined;

  if (opts.arm === "native-tools") {
    const execute = (call: Anthropic.ToolUseBlock): string => {
      counters.toolCalls += 1;
      try {
        return world.executeTool(call.name, (call.input as Record<string, unknown>) ?? {});
      } catch (err) {
        counters.errors += 1;
        throw err;
      }
    };

    const out1 = await runAgent({
      model,
      modelId: MODEL,
      prompt: opts.scenario.turn1Prompt,
      system,
      tools: [...opts.scenario.tools],
      maxTurns: opts.scenario.maxTurnsPerPrompt,
      execute,
      onTurn: ({ response }) => {
        recordUsage(response, usageAcc);
        const t = textOf(response);
        if (t) turn1Answer = t;
      },
    });
    counters.turns += out1.turns;
    if (out1.reason === "max_turns") exhaustedReason = "Turn 1 exhausted maxTurns";

    const out2 = await runAgent({
      model,
      modelId: MODEL,
      prompt: opts.scenario.turn2Prompt,
      history: out1.messages,
      system,
      tools: [...opts.scenario.tools],
      maxTurns: opts.scenario.maxTurnsPerPrompt,
      execute,
      onTurn: ({ response }) => {
        recordUsage(response, usageAcc);
        const t = textOf(response);
        if (t) turn2Answer = t;
      },
    });
    counters.turns += out2.turns;
    if (out2.reason === "max_turns") {
      exhaustedReason = exhaustedReason ? `${exhaustedReason}; Turn 2 exhausted maxTurns` : "Turn 2 exhausted maxTurns";
    }
  } else {
    const repair = opts.arm === "arml-incident-repair";
    const res1 = await runArmlTextPrompt({
      model,
      system,
      prompt: opts.scenario.turn1Prompt,
      history: [],
      maxTurns: opts.scenario.maxTurnsPerPrompt,
      repair,
      world,
      usageAcc,
      counters,
    });
    turn1Answer = res1.answer;
    if (res1.exhausted) exhaustedReason = "Turn 1 exhausted maxTurns";

    const res2 = await runArmlTextPrompt({
      model,
      system,
      prompt: opts.scenario.turn2Prompt,
      history: res1.messages,
      maxTurns: opts.scenario.maxTurnsPerPrompt,
      repair,
      world,
      usageAcc,
      counters,
    });
    turn2Answer = res2.answer;
    if (res2.exhausted) {
      exhaustedReason = exhaustedReason ? `${exhaustedReason}; Turn 2 exhausted maxTurns` : "Turn 2 exhausted maxTurns";
    }
  }

  const graded = world.grade(turn1Answer, turn2Answer);
  const reasons = [exhaustedReason, graded.ok ? undefined : graded.reason].filter(Boolean) as string[];

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass: !exhaustedReason && graded.ok,
    turns: counters.turns,
    tool_calls: counters.toolCalls,
    total_input_tokens: usageAcc.inputTokens,
    format_errors: counters.formatErrors,
    lint_warnings: counters.lintWarnings,
    repaired_calls: counters.repairedCalls,
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
    api_usd: Number(usageAcc.cost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors: counters.errors,
  };
}

export async function runArmlSweep(opts: {
  runs: number;
  arms?: readonly ArmlArm[];
  scenarios?: readonly ArmlScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: ArmlRow[]; totalUsd: number }> {
  const arms = opts.arms ?? ARML_ARMS;
  const scenarios = opts.scenarios ?? ARML_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  const check = validatePromptRulesAgainstIncidents(ARML_INCIDENT_RULES, ARML_INCIDENTS);
  if (!check.ok) {
    throw new Error(`ARML incident-rule validation failed: ${JSON.stringify(check)}`);
  }

  emit(
    `# arml-markup-sc046 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: ArmlRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runArmlTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: ArmlRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    const avgTurns = (ar.reduce((s, r) => s + r.turns, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgCalls = (ar.reduce((s, r) => s + r.tool_calls, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgFmtErr = (ar.reduce((s, r) => s + r.format_errors, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgLint = (ar.reduce((s, r) => s + r.lint_warnings, 0) / Math.max(1, ar.length)).toFixed(2);
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} avgInputTok=${avgTok} avgTurns=${avgTurns} avgToolCalls=${avgCalls} avgFormatErr=${avgFmtErr} avgLintWarn=${avgLint}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

export function parseArmSelection(rawArms: string): ArmlArm[] {
  const requested = rawArms
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (requested.length === 0) {
    throw new Error(`--arms must specify at least one of: ${ARML_ARMS.join(", ")}`);
  }
  const valid = new Set<string>(ARML_ARMS);
  for (const arm of requested) {
    if (!valid.has(arm)) {
      throw new Error(`Unknown arm "${arm}". Allowed: ${ARML_ARMS.join(", ")}`);
    }
  }
  return requested as ArmlArm[];
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: ARML_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const parsedRuns = Number.parseInt(values.runs, 10);
  if (!Number.isFinite(parsedRuns) || parsedRuns < 1) {
    throw new Error(`--runs must be a positive integer (got "${values.runs}")`);
  }
  const arms = parseArmSelection(values.arms);
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runArmlSweep({ runs: parsedRuns, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
