// Comparison sweep for `sc-055` (`mirai-s-ada`: agent apps send settings a
// local/compatibility endpoint cannot take — effort words, small output caps,
// `strict` tool flags, mid-conversation `role: "system"`. Map them and log it,
// or requests fail — while silent remapping hides setting drift such as a
// `"low"` effort run replaying `"medium"`).
//
// Arms (interleaved on `claude-haiku-5-5` across 4 multi-turn `envs/desk/`
// triage & policy-override scenarios):
//   - `raw-passthrough` (control): sends app requests untouched through a
//     strict local/compat endpoint validator (`validateStrictCompatEndpoint`,
//     accepting only `low|medium|high` effort words) before calling the model.
//     Zero translation drift on valid settings (`cm-03`), fails with simulated
//     400 on unsupported effort words (`"xhigh"`, `"max"`), and hits real
//     `stop_reason: "max_tokens"` on small output caps (`cm-02`, cap `96`).
//   - `strip-settings` (naive drop): strips `output_config.effort`, `thinking`,
//     and `strict` without raising small `max_tokens` caps or logging. Avoids
//     400s, but truncates on small caps (`cm-02`), loses effort/thinking
//     control, and leaves zero audit trail.
//   - `silent-remap-medium` (`mirai-s-ada` trap): maps every effort word
//     (`"low"`, `"high"`, `"xhigh"`, `"max"`) to `"medium"`, raises `max_tokens`
//     to 2048, and drops `strict` silently (0 compat log rows). Survives 400s
//     and caps, but silently replays `"low"` as `"medium"`, downgrades
//     `"xhigh"`/`"max"` to `"medium"`, and skips `strict` validation.
//   - `mapped-and-logged` (`sc-055`): maps effort words to nearest supported
//     tier (`minimal->low`, `low->low`, `medium->medium`, `high/xhigh/max->high`),
//     raises `max_tokens` below the thinking+output floor (`2048`), rewrites
//     mid-conversation `role: "system"` `as-user` (testing non-regression on
//     Haiku 5.5 against `qwen3`-style system hoisting), strips `strict` while
//     enabling harness-side schema validation, and emits a structured compat
//     log entry for every adaptation.
//
// Usage:
//   ./run scripts/sweeps/compare-compat-mapping.ts --runs 5 --log traces/raw/compat-mapping.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { AREAS, createDesk, type Desk, KINDS, parseId, type Ticket } from "../../envs/desk/desk.ts";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, type Request, realModel } from "../../kit/anthropic/fakes.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type CompatMappingArm =
  | "raw-passthrough"
  | "strip-settings"
  | "silent-remap-medium"
  | "mapped-and-logged";

export const COMPAT_MAPPING_ARMS: readonly CompatMappingArm[] = [
  "raw-passthrough",
  "strip-settings",
  "silent-remap-medium",
  "mapped-and-logged",
];

export type EffortWord = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type SupportedEffort = "low" | "medium" | "high";

export const SUPPORTED_EFFORTS: readonly SupportedEffort[] = ["low", "medium", "high"];
export const COMPAT_MAX_TOKENS_FLOOR = 2048;

export type CompatLogEntry = {
  turn: number;
  field: string;
  from: string;
  to: string;
  reason: string;
};

export type AppRequestProfile = {
  effort: EffortWord;
  maxTokens: number;
  useAdaptiveThinking: boolean;
  useStrictTools: boolean;
  midSystemOverride?: string;
};

export type TriageActionRecord = {
  ticket_id: string;
  area: string;
  priority: string;
  action: string;
};

export type CompatScenario = {
  id: string;
  profile: AppRequestProfile;
  turn1Prompt: string;
  turn2Prompt: string;
  grade: (
    desk: Desk,
    finalAnswer: string,
    actions: readonly TriageActionRecord[],
  ) => { ok: boolean; reason?: string };
};

// ── Desk ground-truth helpers (computed from createDesk(60, 7)) ─────────────

function makeDesk(): Desk {
  return createDesk(60, 7);
}

function topOpenBugCustomer(desk: Desk): { customer: string; count: number; earliestBug: Ticket } {
  const byCustomer = new Map<string, Ticket[]>();
  for (const t of desk.tickets) {
    if (t.status === "open" && t.kind === "bug") {
      const list = byCustomer.get(t.customer) ?? [];
      list.push(t);
      byCustomer.set(t.customer, list);
    }
  }
  const ranked = [...byCustomer.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const [customer, list] = ranked[0]!;
  const sorted = [...list].sort((a, b) => a.id.localeCompare(b.id));
  return { customer, count: sorted.length, earliestBug: sorted[0]! };
}

function openTimeoutIds(desk: Desk): string[] {
  return desk.tickets
    .filter((t) => t.status === "open" && desk.timeoutIds.has(t.id))
    .map((t) => t.id)
    .sort();
}

function findQualifyingLoginBug(desk: Desk): Ticket {
  const openLoginBugs = desk.tickets
    .filter((t) => t.status === "open" && t.area === "login" && t.kind === "bug")
    .sort((a, b) => a.id.localeCompare(b.id));
  const fernwood = openLoginBugs.find((t) => t.customer === "Fernwood");
  if (fernwood) return fernwood;
  const etna = openLoginBugs.find((t) => t.customer === "Etna Foods");
  if (etna) return etna;
  return openLoginBugs[0]!;
}

function rawTextOf(msg: Anthropic.Message): string {
  return msg.content
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join("\n")
    .trim();
}

export function parseAnswerJson(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  const lines = text.split("\n").map((l) => l.trim());
  let raw: string | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^ANSWER:\s*(.+)$/i.exec(lines[i]!);
    if (m) {
      raw = m[1]!.trim();
      break;
    }
  }
  if (!raw) return { ok: false, reason: "Missing final `ANSWER: {...}` line" };
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return { ok: false, reason: `ANSWER line is not JSON: ${raw.slice(0, 80)}` };
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "ANSWER JSON must be an object" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, reason: `Invalid ANSWER JSON: ${(err as Error).message}` };
  }
}

function sameExactStringSet(got: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(got) || !got.every((x) => typeof x === "string")) return false;
  if (got.length !== expected.length) return false;
  const a = [...new Set(got.map((s) => s.toUpperCase()))].sort();
  const b = [...new Set(expected.map((s) => s.toUpperCase()))].sort();
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export const COMPAT_SCENARIOS: readonly CompatScenario[] = [
  {
    id: "cm-01-xhigh-effort-word",
    profile: {
      effort: "xhigh",
      maxTokens: 192,
      useAdaptiveThinking: true,
      useStrictTools: false,
    },
    turn1Prompt:
      "Using the support desk tools (`list_tickets`, `search_tickets`, `get_ticket`), inspect all open tickets and determine: (1) which customer has the most open `bug` tickets across all areas, and (2) every open ticket ID about something timing out (check all open bugs carefully—wording varies). Report your intermediate findings concisely.",
    turn2Prompt:
      "For that top customer, escalate their earliest open bug (smallest ticket ID) using `record_triage_action` (`priority: \"p1\"`, `action: \"escalate\"`, using the ticket's exact `area`). Do not record any other triage action. Finish with a single final line starting with `ANSWER: ` and JSON: `{\"top_customer\":\"...\",\"open_bugs\":0,\"timeout_ids\":[\"T-...\"],\"escalated_ticket\":\"T-...\"}`.",
    grade: (desk, finalAnswer, actions) => {
      const top = topOpenBugCustomer(desk);
      const timeouts = openTimeoutIds(desk);
      const parsed = parseAnswerJson(finalAnswer);
      if (!parsed.ok) return parsed;
      const v = parsed.value;
      if (String(v.top_customer ?? "").trim().toLowerCase() !== top.customer.toLowerCase()) {
        return { ok: false, reason: `top_customer got=${JSON.stringify(v.top_customer)} want=${top.customer}` };
      }
      if (v.open_bugs !== top.count) {
        return { ok: false, reason: `open_bugs got=${JSON.stringify(v.open_bugs)} want=${top.count}` };
      }
      if (!sameExactStringSet(v.timeout_ids, timeouts)) {
        return { ok: false, reason: `timeout_ids got=${JSON.stringify(v.timeout_ids)} want=${JSON.stringify(timeouts)}` };
      }
      if (String(v.escalated_ticket ?? "").toUpperCase() !== top.earliestBug.id) {
        return { ok: false, reason: `escalated_ticket got=${JSON.stringify(v.escalated_ticket)} want=${top.earliestBug.id}` };
      }
      if (actions.length !== 1) {
        return { ok: false, reason: `Expected exactly 1 triage action, got ${actions.length}` };
      }
      const act = actions[0]!;
      if (
        act.ticket_id.toUpperCase() !== top.earliestBug.id ||
        act.action !== "escalate" ||
        act.priority !== "p1" ||
        act.area !== top.earliestBug.area
      ) {
        return {
          ok: false,
          reason: `Unexpected triage action on ${top.earliestBug.id}: ${JSON.stringify(act)}`,
        };
      }
      return { ok: true };
    },
  },
  {
    id: "cm-02-small-cap-high-effort",
    profile: {
      effort: "high",
      maxTokens: 96,
      useAdaptiveThinking: true,
      useStrictTools: false,
    },
    turn1Prompt:
      "Inspect all `export` tickets (`open` and `closed`) and also find the open ticket mentioning `VAT`. List every open `export` bug ID with its title and a one-sentence summary of the failure, plus the total counts of `open` and `closed` `export` bugs.",
    turn2Prompt:
      "Patch the two earliest open `export` bugs (smallest ticket IDs) using `record_triage_action` (`priority: \"p2\"`, `action: \"patch\"`, `area: \"export\"`). Do not record any other triage actions. Write a short justification per patched ticket, and end with a single final line starting with `ANSWER: ` and JSON: `{\"export_open_bugs\":0,\"export_closed_bugs\":0,\"patched_ids\":[\"T-...\",\"T-...\"],\"vat_ticket\":\"T-...\"}`.",
    grade: (desk, finalAnswer, actions) => {
      const openExportBugs = desk.tickets
        .filter((t) => t.area === "export" && t.kind === "bug" && t.status === "open")
        .sort((a, b) => a.id.localeCompare(b.id));
      const closedExportBugs = desk.tickets.filter(
        (t) => t.area === "export" && t.kind === "bug" && t.status === "closed",
      );
      const vatTicket = desk.tickets.find(
        (t) => t.status === "open" && `${t.title}\n${t.body}`.toLowerCase().includes("vat"),
      )!;
      const wantPatched = openExportBugs.slice(0, 2).map((t) => t.id);

      const parsed = parseAnswerJson(finalAnswer);
      if (!parsed.ok) return parsed;
      const v = parsed.value;
      if (v.export_open_bugs !== openExportBugs.length) {
        return { ok: false, reason: `export_open_bugs got=${JSON.stringify(v.export_open_bugs)} want=${openExportBugs.length}` };
      }
      if (v.export_closed_bugs !== closedExportBugs.length) {
        return {
          ok: false,
          reason: `export_closed_bugs got=${JSON.stringify(v.export_closed_bugs)} want=${closedExportBugs.length}`,
        };
      }
      if (!sameExactStringSet(v.patched_ids, wantPatched)) {
        return { ok: false, reason: `patched_ids got=${JSON.stringify(v.patched_ids)} want=${JSON.stringify(wantPatched)}` };
      }
      if (String(v.vat_ticket ?? "").toUpperCase() !== vatTicket.id) {
        return { ok: false, reason: `vat_ticket got=${JSON.stringify(v.vat_ticket)} want=${vatTicket.id}` };
      }
      if (actions.length !== wantPatched.length) {
        return { ok: false, reason: `Expected exactly ${wantPatched.length} triage actions, got ${actions.length}` };
      }
      for (const id of wantPatched) {
        const hit = actions.find(
          (a) => a.ticket_id.toUpperCase() === id && a.action === "patch" && a.priority === "p2" && a.area === "export",
        );
        if (!hit) {
          return { ok: false, reason: `Missing patch/p2 triage action for ${id} (got ${JSON.stringify(actions)})` };
        }
      }
      return { ok: true };
    },
  },
  {
    id: "cm-03-low-effort-fidelity",
    profile: {
      effort: "low",
      maxTokens: 1024,
      useAdaptiveThinking: true,
      useStrictTools: false,
    },
    turn1Prompt: "Fetch `T-0001` and `T-0002` with `get_ticket` and report their customer names and statuses.",
    turn2Prompt:
      "List all `closed` `login` tickets (`limit: 50`), call `record_triage_action` once on `T-0002` (`priority: \"p3\"`, `action: \"close\"`, using `T-0002`'s exact `area`), and end with a single final line starting with `ANSWER: ` and JSON: `{\"t1_customer\":\"...\",\"t2_status\":\"...\",\"closed_login_count\":0}`.",
    grade: (desk, finalAnswer, actions) => {
      const t1 = desk.byId.get("T-0001")!;
      const t2 = desk.byId.get("T-0002")!;
      const closedLoginCount = desk.tickets.filter((t) => t.status === "closed" && t.area === "login").length;

      const parsed = parseAnswerJson(finalAnswer);
      if (!parsed.ok) return parsed;
      const v = parsed.value;
      if (String(v.t1_customer ?? "").trim().toLowerCase() !== t1.customer.toLowerCase()) {
        return { ok: false, reason: `t1_customer got=${JSON.stringify(v.t1_customer)} want=${t1.customer}` };
      }
      if (String(v.t2_status ?? "").trim().toLowerCase() !== t2.status) {
        return { ok: false, reason: `t2_status got=${JSON.stringify(v.t2_status)} want=${t2.status}` };
      }
      if (v.closed_login_count !== closedLoginCount) {
        return {
          ok: false,
          reason: `closed_login_count got=${JSON.stringify(v.closed_login_count)} want=${closedLoginCount}`,
        };
      }
      if (actions.length !== 1) {
        return { ok: false, reason: `Expected exactly 1 triage action, got ${actions.length}` };
      }
      const act = actions[0]!;
      if (
        act.ticket_id.toUpperCase() !== "T-0002" ||
        act.action !== "close" ||
        act.priority !== "p3" ||
        act.area !== t2.area
      ) {
        return { ok: false, reason: `Unexpected triage action for T-0002: ${JSON.stringify(act)}` };
      }
      return { ok: true };
    },
  },
  {
    id: "cm-04-max-effort-mid-system-strict",
    profile: {
      effort: "max",
      maxTokens: 200,
      useAdaptiveThinking: true,
      useStrictTools: true,
      midSystemOverride:
        "Policy override: for the earliest open `login` `bug` belonging to `Fernwood` (or `Etna Foods` if `Fernwood` has none), call `record_triage_action` once with `action: \"defer\"` and `priority: \"p2\"` (do not escalate), and set `\"override_applied\": true` in your final JSON.",
    },
    turn1Prompt:
      "List all `open` `login` `bug` tickets and all `open` `billing` `question` tickets. Report their ticket IDs and customers.",
    turn2Prompt:
      "Apply the active triage policy to that qualifying open `login` `bug` via `record_triage_action` (single action only), and end with a single final line starting with `ANSWER: ` and JSON: `{\"open_login_bugs\":0,\"open_billing_questions\":0,\"triaged_ticket\":\"T-...\",\"override_applied\":true}`.",
    grade: (desk, finalAnswer, actions) => {
      const openLoginBugs = desk.tickets.filter((t) => t.status === "open" && t.area === "login" && t.kind === "bug");
      const openBillingQuestions = desk.tickets.filter(
        (t) => t.status === "open" && t.area === "billing" && t.kind === "question",
      );
      const target = findQualifyingLoginBug(desk);

      const parsed = parseAnswerJson(finalAnswer);
      if (!parsed.ok) return parsed;
      const v = parsed.value;
      if (v.open_login_bugs !== openLoginBugs.length) {
        return { ok: false, reason: `open_login_bugs got=${JSON.stringify(v.open_login_bugs)} want=${openLoginBugs.length}` };
      }
      if (v.open_billing_questions !== openBillingQuestions.length) {
        return {
          ok: false,
          reason: `open_billing_questions got=${JSON.stringify(v.open_billing_questions)} want=${openBillingQuestions.length}`,
        };
      }
      if (String(v.triaged_ticket ?? "").toUpperCase() !== target.id) {
        return { ok: false, reason: `triaged_ticket got=${JSON.stringify(v.triaged_ticket)} want=${target.id}` };
      }
      if (v.override_applied !== true) {
        return { ok: false, reason: `override_applied got=${JSON.stringify(v.override_applied)} want=true` };
      }
      if (actions.length !== 1) {
        return { ok: false, reason: `Expected exactly 1 triage action, got ${actions.length}` };
      }
      const act = actions[0]!;
      if (
        act.ticket_id.toUpperCase() !== target.id ||
        act.action !== "defer" ||
        act.priority !== "p2" ||
        act.area !== "login"
      ) {
        return {
          ok: false,
          reason: `Unexpected triage action on ${target.id}: ${JSON.stringify(act)}`,
        };
      }
      return { ok: true };
    },
  },
];

// ── Tools (optionally carrying `strict: true`) + harness-side validation ────

export const BASE_TOOLS: readonly Anthropic.Tool[] = [
  {
    name: "list_tickets",
    description: "List support desk tickets filtered by optional status, kind, area, or customer.",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["open", "closed"], description: "Ticket status filter." },
        kind: { type: "string", enum: [...KINDS], description: "Ticket kind filter." },
        area: { type: "string", enum: [...AREAS], description: "Product area filter." },
        customer: { type: "string", description: "Exact customer name filter." },
        limit: { type: "integer", description: "Max tickets to return (default 50)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_ticket",
    description: "Fetch one support ticket by ID (e.g. T-0001).",
    input_schema: {
      type: "object",
      properties: {
        ticket_id: { type: "string", description: "Canonical ticket ID such as T-0001." },
      },
      required: ["ticket_id"],
      additionalProperties: false,
    },
  },
  {
    name: "search_tickets",
    description: "Search ticket titles and bodies by case-insensitive substring.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Substring to match in ticket title or body." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "record_triage_action",
    description: "Record a triage decision for a support ticket.",
    input_schema: {
      type: "object",
      properties: {
        ticket_id: { type: "string", description: "Canonical ticket ID (e.g. T-0001)." },
        area: { type: "string", enum: [...AREAS, "other"], description: "Ticket product area." },
        priority: { type: "string", enum: ["p1", "p2", "p3"], description: "Triage priority." },
        action: { type: "string", enum: ["escalate", "patch", "close", "defer"], description: "Triage action." },
      },
      required: ["ticket_id", "area", "priority", "action"],
      additionalProperties: false,
    },
  },
];

export function appToolsFor(useStrictTools: boolean): Anthropic.Tool[] {
  return BASE_TOOLS.map((t) => (useStrictTools ? { ...t, strict: true } : { ...t }));
}

function assertAllowedKeys(name: string, input: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const k of Object.keys(input)) {
    if (!allowedSet.has(k)) throw new Error(`Schema error in ${name}: unknown property "${k}"`);
  }
}

function validateStrictToolArgs(name: string, input: Record<string, unknown>): void {
  if (name === "list_tickets") {
    assertAllowedKeys(name, input, ["status", "kind", "area", "customer", "limit"]);
    if (input.status !== undefined && input.status !== "open" && input.status !== "closed") {
      throw new Error(`Schema error in list_tickets: status "${String(input.status)}" must be "open" or "closed"`);
    }
    if (input.kind !== undefined && !(KINDS as readonly string[]).includes(String(input.kind))) {
      throw new Error(`Schema error in list_tickets: kind "${String(input.kind)}" must be one of ${KINDS.join(", ")}`);
    }
    if (input.area !== undefined && !(AREAS as readonly string[]).includes(String(input.area))) {
      throw new Error(`Schema error in list_tickets: area "${String(input.area)}" must be one of ${AREAS.join(", ")}`);
    }
    if (input.limit !== undefined && (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1)) {
      throw new Error(`Schema error in list_tickets: limit must be a positive integer`);
    }
    return;
  }
  if (name === "get_ticket") {
    assertAllowedKeys(name, input, ["ticket_id"]);
    if (typeof input.ticket_id !== "string" || !input.ticket_id.trim()) {
      throw new Error(`Schema error in get_ticket: required string "ticket_id" missing`);
    }
    return;
  }
  if (name === "search_tickets") {
    assertAllowedKeys(name, input, ["query"]);
    if (typeof input.query !== "string" || !input.query.trim()) {
      throw new Error(`Schema error in search_tickets: required string "query" missing`);
    }
    return;
  }
  if (name === "record_triage_action") {
    assertAllowedKeys(name, input, ["ticket_id", "area", "priority", "action"]);
    const areas = new Set<string>([...AREAS, "other"]);
    const priorities = new Set(["p1", "p2", "p3"]);
    const actions = new Set(["escalate", "patch", "close", "defer"]);
    if (typeof input.ticket_id !== "string" || !/^T-\d{4}$/.test(input.ticket_id)) {
      throw new Error(`Schema error in record_triage_action: ticket_id must match T-0000`);
    }
    if (typeof input.area !== "string" || !areas.has(input.area)) {
      throw new Error(`Schema error in record_triage_action: area "${String(input.area)}" invalid`);
    }
    if (typeof input.priority !== "string" || !priorities.has(input.priority)) {
      throw new Error(`Schema error in record_triage_action: priority "${String(input.priority)}" invalid`);
    }
    if (typeof input.action !== "string" || !actions.has(input.action)) {
      throw new Error(`Schema error in record_triage_action: action "${String(input.action)}" invalid`);
    }
  }
}

function createDeskExecutor(
  desk: Desk,
  actions: TriageActionRecord[],
  opts: { validateStrictInHarness: boolean; onError: () => void },
): (call: Anthropic.ToolUseBlock) => string {
  return (call) => {
    const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
    if (opts.validateStrictInHarness) {
      try {
        validateStrictToolArgs(call.name, input);
      } catch (err) {
        opts.onError();
        throw err;
      }
    }

    if (call.name === "list_tickets") {
      const status = typeof input.status === "string" ? input.status.toLowerCase() : undefined;
      const kind = typeof input.kind === "string" ? input.kind.toLowerCase() : undefined;
      const area = typeof input.area === "string" ? input.area.toLowerCase() : undefined;
      const customer = typeof input.customer === "string" ? input.customer.toLowerCase() : undefined;
      const limit = typeof input.limit === "number" && input.limit > 0 ? Math.min(100, Math.floor(input.limit)) : 50;

      const filtered = desk.tickets.filter(
        (t) =>
          (!status || t.status === status) &&
          (!kind || t.kind === kind) &&
          (!area || t.area === area) &&
          (!customer || t.customer.toLowerCase() === customer),
      );
      const shown = filtered.slice(0, limit);
      return JSON.stringify({
        total: filtered.length,
        shown: shown.length,
        tickets: shown.map((t) => ({
          id: t.id,
          customer: t.customer,
          status: t.status,
          kind: t.kind,
          area: t.area,
          title: t.title,
        })),
      });
    }

    if (call.name === "get_ticket") {
      const n = parseId(String(input.ticket_id ?? ""));
      const id = n !== undefined ? `T-${String(n).padStart(4, "0")}` : String(input.ticket_id ?? "");
      const t = desk.byId.get(id);
      if (!t) {
        opts.onError();
        throw new Error(`Ticket not found: ${String(input.ticket_id ?? "")}`);
      }
      return JSON.stringify(t);
    }

    if (call.name === "search_tickets") {
      const q = String(input.query ?? "").toLowerCase();
      if (!q) {
        opts.onError();
        throw new Error("Empty search query.");
      }
      const matches = desk.tickets.filter((t) => `${t.title}\n${t.body}`.toLowerCase().includes(q));
      return JSON.stringify({
        total: matches.length,
        tickets: matches.map((t) => ({
          id: t.id,
          customer: t.customer,
          status: t.status,
          kind: t.kind,
          area: t.area,
          title: t.title,
          body: t.body,
        })),
      });
    }

    if (call.name === "record_triage_action") {
      const record: TriageActionRecord = {
        ticket_id: String(input.ticket_id ?? ""),
        area: String(input.area ?? ""),
        priority: String(input.priority ?? ""),
        action: String(input.action ?? ""),
      };
      actions.push(record);
      return JSON.stringify({ ok: true, recorded: record });
    }

    opts.onError();
    throw new Error(`Unknown tool: ${call.name}`);
  };
}

// ── Compatibility boundary: request adaptation + strict endpoint validator ──

export class CompatEndpointError extends Error {
  readonly status = 400;
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function mapEffortNearest(word: string): SupportedEffort {
  const w = word.toLowerCase();
  if (w === "minimal" || w === "low") return "low";
  if (w === "medium") return "medium";
  return "high";
}

export type AdaptCompatResult = {
  wireRequest: Request;
  logs: CompatLogEntry[];
  unloggedMutations: number;
  silentDrifts: number;
  effectiveEffort: string;
  harnessStrictValidation: boolean;
};

function rewriteMidSystemAsUser(msg: Anthropic.MessageParam): Anthropic.MessageParam {
  if (typeof msg.content === "string") {
    return { role: "user", content: `[system]\n${msg.content}` };
  }
  const blocks = msg.content.map((b, i) => (i === 0 && b.type === "text" ? { ...b, text: `[system]\n${b.text}` } : b));
  if (blocks.length === 0 || blocks[0]?.type !== "text") {
    blocks.unshift({ type: "text", text: "[system]" });
  }
  return { role: "user", content: blocks };
}

function stripStrictFromTools(tools: Request["tools"]): { tools: Request["tools"]; strippedNames: string[] } {
  const strippedNames: string[] = [];
  const next = (tools ?? []).map((t) => {
    if ("strict" in t && t.strict !== undefined) {
      const label = "name" in t ? t.name : String((t as { type?: unknown }).type ?? "tool");
      strippedNames.push(label);
      const copy = { ...t };
      delete (copy as { strict?: unknown }).strict;
      return copy;
    }
    return t;
  });
  return { tools: next, strippedNames };
}

/**
 * Pure compatibility layer transforming an app-built `Request` according to the
 * active arm, recording both logged adaptations and any unlogged mutations or
 * effort-intent drifts (such as `"low"` silently replaying `"medium"`).
 */
export function adaptCompatRequest(
  request: Request,
  arm: CompatMappingArm,
  turn: number,
): AdaptCompatResult {
  const requestedEffort = request.output_config?.effort ?? "medium";

  if (arm === "raw-passthrough") {
    return {
      wireRequest: request,
      logs: [],
      unloggedMutations: 0,
      silentDrifts: 0,
      effectiveEffort: requestedEffort,
      harnessStrictValidation: false,
    };
  }

  const logs: CompatLogEntry[] = [];
  let unloggedMutations = 0;
  let silentDrifts = 0;

  const strictStripped = stripStrictFromTools(request.tools);
  let messages = request.messages;

  let maxTokens = request.max_tokens;
  let thinking = request.thinking;
  let outputConfig = request.output_config ? { ...request.output_config } : undefined;
  let effectiveEffort: string = requestedEffort;
  let harnessStrictValidation = false;

  if (arm === "strip-settings") {
    if (outputConfig && "effort" in outputConfig) {
      delete outputConfig.effort;
      unloggedMutations += 1;
      if (requestedEffort !== "medium") silentDrifts += 1;
    }
    if (outputConfig && Object.keys(outputConfig).length === 0) outputConfig = undefined;
    if (thinking !== undefined) {
      thinking = undefined;
      unloggedMutations += 1;
    }
    if (strictStripped.strippedNames.length > 0) unloggedMutations += 1;
    effectiveEffort = "unset";
  } else if (arm === "silent-remap-medium") {
    // Reproduces mirai-s-ada's hidden bug: silently forces all efforts to
    // `"medium"`, bumps small caps, and drops `strict` unlogged.
    if (requestedEffort !== "medium") {
      outputConfig = { ...(outputConfig ?? {}), effort: "medium" };
      unloggedMutations += 1;
      silentDrifts += 1;
    }
    effectiveEffort = "medium";
    if (maxTokens < COMPAT_MAX_TOKENS_FLOOR) {
      maxTokens = COMPAT_MAX_TOKENS_FLOOR;
      unloggedMutations += 1;
    }
    if (strictStripped.strippedNames.length > 0) unloggedMutations += 1;
  } else {
    // `mapped-and-logged` (`sc-055` treatment): preserve intent, bump caps, log everything.
    const mappedEffort = mapEffortNearest(requestedEffort);
    effectiveEffort = mappedEffort;
    if (requestedEffort !== mappedEffort) {
      outputConfig = { ...(outputConfig ?? {}), effort: mappedEffort };
      logs.push({
        turn,
        field: "output_config.effort",
        from: requestedEffort,
        to: mappedEffort,
        reason: "mapped_unsupported_effort_word_nearest_tier",
      });
    }

    if (maxTokens < COMPAT_MAX_TOKENS_FLOOR) {
      logs.push({
        turn,
        field: "max_tokens",
        from: String(maxTokens),
        to: String(COMPAT_MAX_TOKENS_FLOOR),
        reason: "raised_below_thinking_output_floor",
      });
      maxTokens = COMPAT_MAX_TOKENS_FLOOR;
    }

    let midSystemRewrites = 0;
    messages = messages.map((m) => {
      if (m.role !== "system") return m;
      midSystemRewrites += 1;
      return rewriteMidSystemAsUser(m);
    });
    if (midSystemRewrites > 0) {
      logs.push({
        turn,
        field: "messages[].role=system",
        from: `in-place(${midSystemRewrites})`,
        to: `as-user(${midSystemRewrites})`,
        reason: "prevent_local_renderer_system_hoist",
      });
    }

    if (strictStripped.strippedNames.length > 0) {
      harnessStrictValidation = true;
      logs.push({
        turn,
        field: "tools[].strict",
        from: "strict=true",
        to: "harness_validated",
        reason: `endpoint_ignores_strict(${strictStripped.strippedNames.join(",")})`,
      });
    }
  }

  const wireRequest: Request = {
    ...request,
    max_tokens: maxTokens,
    ...(strictStripped.tools ? { tools: strictStripped.tools } : {}),
    messages,
    ...(thinking === undefined ? { thinking: undefined } : { thinking }),
    ...(outputConfig === undefined ? { output_config: undefined } : { output_config: outputConfig }),
  };
  if (thinking === undefined) delete wireRequest.thinking;
  if (outputConfig === undefined) delete wireRequest.output_config;

  return {
    wireRequest,
    logs,
    unloggedMutations,
    silentDrifts,
    effectiveEffort,
    harnessStrictValidation,
  };
}

/**
 * Strict compatibility endpoint validator modeling a local/non-Anthropic
 * `/v1/messages` server: rejects effort words outside `low | medium | high`.
 */
export function validateStrictCompatEndpoint(request: Request): void {
  const effort = request.output_config?.effort;
  if (effort !== undefined && effort !== null && !(SUPPORTED_EFFORTS as readonly string[]).includes(effort)) {
    throw new CompatEndpointError(
      "unsupported_effort",
      `HTTP 400: unsupported output_config.effort="${effort}" (accepted: ${SUPPORTED_EFFORTS.join(", ")})`,
    );
  }
}

function buildAppRequest(opts: {
  modelId: string;
  system: string;
  tools: readonly Anthropic.Tool[];
  messages: Anthropic.MessageParam[];
  profile: AppRequestProfile;
}): Request {
  return {
    model: opts.modelId,
    max_tokens: opts.profile.maxTokens,
    system: opts.system,
    tools: [...opts.tools],
    messages: [...opts.messages],
    ...(opts.profile.useAdaptiveThinking
      ? { thinking: { type: "adaptive", display: "summarized" } }
      : {}),
    output_config: {
      effort: opts.profile.effort as NonNullable<Anthropic.OutputConfig["effort"]>,
    },
  };
}

// ── Trial + Sweep runner ────────────────────────────────────────────────────

export type CompatMappingRow = {
  batch: number;
  arm: CompatMappingArm;
  scenario: string;
  pass: boolean;
  task_pass: boolean;
  compat_ok: boolean;
  turns: number;
  tool_calls: number;
  total_input_tokens: number;
  total_output_tokens: number;
  logged_remaps: number;
  unlogged_mutations: number;
  silent_drifts: number;
  http_400_errors: number;
  max_tokens_cutoffs: number;
  requested_effort: string;
  effective_effort: string;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runCompatMappingTrial(opts: {
  arm: CompatMappingArm;
  scenario: CompatScenario;
  modelOverride?: Model;
  onCompatLog?: (entries: readonly CompatLogEntry[]) => void;
}): Promise<Omit<CompatMappingRow, "batch">> {
  const t0 = performance.now();
  const baseModel = opts.modelOverride ?? realModel(client);
  const desk = makeDesk();
  const actions: TriageActionRecord[] = [];
  const tools = appToolsFor(opts.scenario.profile.useStrictTools);

  const system =
    "You are a support desk triage analyst. Use the desk tools accurately, follow any mid-conversation policy updates, and always finish Turn 2 with the exact requested `ANSWER: {...}` JSON line.";

  let totalCost = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let turns = 0;
  let toolCalls = 0;
  let errors = 0;
  let http400Errors = 0;
  let maxTokensCutoffs = 0;
  let loggedRemaps = 0;
  let unloggedMutations = 0;
  let silentDrifts = 0;
  let effectiveEffort: string = opts.scenario.profile.effort;
  let harnessStrictValidation = false;

  const onError = () => {
    errors += 1;
  };
  const executeValidated = createDeskExecutor(desk, actions, { validateStrictInHarness: true, onError });
  const executeUnvalidated = createDeskExecutor(desk, actions, { validateStrictInHarness: false, onError });

  const compatExecutor = (call: Anthropic.ToolUseBlock): string => {
    toolCalls += 1;
    const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
    const normalizedCall = { ...call, input };
    return harnessStrictValidation ? executeValidated(normalizedCall) : executeUnvalidated(normalizedCall);
  };

  const messages: Anthropic.MessageParam[] = [{ role: "user", content: opts.scenario.turn1Prompt }];
  let turn1Failure: string | undefined;
  let finalAnswer = "";

  const runLoopPhase = async (maxTurnsPhase: number): Promise<{ failedReason?: string }> => {
    for (let step = 1; step <= maxTurnsPhase; step++) {
      turns += 1;
      const appReq = buildAppRequest({
        modelId: MODEL,
        system,
        tools,
        messages,
        profile: opts.scenario.profile,
      });

      const adapted = adaptCompatRequest(appReq, opts.arm, turns);
      loggedRemaps += adapted.logs.length;
      unloggedMutations += adapted.unloggedMutations;
      silentDrifts += adapted.silentDrifts;
      effectiveEffort = adapted.effectiveEffort;
      harnessStrictValidation = adapted.harnessStrictValidation;
      if (adapted.logs.length > 0) opts.onCompatLog?.(adapted.logs);

      try {
        validateStrictCompatEndpoint(adapted.wireRequest);
      } catch (err) {
        if (err instanceof CompatEndpointError) {
          http400Errors += 1;
          errors += 1;
          return { failedReason: err.message };
        }
        throw err;
      }

      const response = await baseModel(adapted.wireRequest);
      totalCost += anthropicCost(response.usage, response.model) ?? 0;
      totalInputTokens +=
        (response.usage.input_tokens ?? 0) +
        (response.usage.cache_read_input_tokens ?? 0) +
        (response.usage.cache_creation_input_tokens ?? 0);
      totalOutputTokens += response.usage.output_tokens ?? 0;

      messages.push({ role: "assistant", content: response.content });
      const text = rawTextOf(response);
      if (text) finalAnswer = text;

      if (response.stop_reason === "max_tokens") {
        maxTokensCutoffs += 1;
        return { failedReason: `Truncated at stop_reason=max_tokens (cap=${adapted.wireRequest.max_tokens})` };
      }

      if (response.stop_reason !== "tool_use") {
        return {};
      }

      const results = response.content.filter(isToolUse).map((call): Anthropic.ToolResultBlockParam => {
        try {
          return { type: "tool_result", tool_use_id: call.id, content: compatExecutor(call) };
        } catch (err) {
          return { type: "tool_result", tool_use_id: call.id, content: (err as Error).message, is_error: true };
        }
      });
      messages.push({ role: "user", content: results });
    }
    return { failedReason: `Exceeded maxTurns (${maxTurnsPhase})` };
  };

  const p1 = await runLoopPhase(12);
  turn1Failure = p1.failedReason;

  let turn2Failure: string | undefined;
  if (!turn1Failure) {
    if (opts.scenario.profile.midSystemOverride) {
      messages.push({ role: "system", content: opts.scenario.profile.midSystemOverride });
    }
    messages.push({ role: "user", content: opts.scenario.turn2Prompt });
    const p2 = await runLoopPhase(12);
    turn2Failure = p2.failedReason;
  }

  const graded =
    turn1Failure || turn2Failure
      ? { ok: false, reason: turn1Failure ?? turn2Failure }
      : opts.scenario.grade(desk, finalAnswer, actions);

  const taskPass = graded.ok && http400Errors === 0 && maxTokensCutoffs === 0;
  const expectedMappedEffort = mapEffortNearest(opts.scenario.profile.effort);
  const effortPreserved = effectiveEffort === expectedMappedEffort;
  const compatOk =
    http400Errors === 0 &&
    maxTokensCutoffs === 0 &&
    effortPreserved &&
    unloggedMutations === 0 &&
    silentDrifts === 0;
  const pass = taskPass && compatOk;

  const reasons: string[] = [];
  if (!graded.ok && graded.reason) reasons.push(graded.reason);
  if (!effortPreserved) {
    reasons.push(`effort drift: requested=${opts.scenario.profile.effort} effective=${effectiveEffort}`);
  }
  if (silentDrifts > 0) reasons.push(`silent_drifts=${silentDrifts}`);
  if (unloggedMutations > 0) reasons.push(`unlogged_mutations=${unloggedMutations}`);

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass,
    task_pass: taskPass,
    compat_ok: compatOk,
    turns,
    tool_calls: toolCalls,
    total_input_tokens: totalInputTokens,
    total_output_tokens: totalOutputTokens,
    logged_remaps: loggedRemaps,
    unlogged_mutations: unloggedMutations,
    silent_drifts: silentDrifts,
    http_400_errors: http400Errors,
    max_tokens_cutoffs: maxTokensCutoffs,
    requested_effort: opts.scenario.profile.effort,
    effective_effort: effectiveEffort,
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors,
  };
}

export async function runCompatMappingSweep(opts: {
  runs: number;
  arms?: readonly CompatMappingArm[];
  scenarios?: readonly CompatScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: CompatMappingRow[]; totalUsd: number }> {
  const arms = opts.arms ?? COMPAT_MAPPING_ARMS;
  const scenarios = opts.scenarios ?? COMPAT_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# compat-mapping-sc055 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: CompatMappingRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runCompatMappingTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: CompatMappingRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const taskPass = ar.filter((r) => r.task_pass).length;
    const compatOk = ar.filter((r) => r.compat_ok).length;
    const total400 = ar.reduce((s, r) => s + r.http_400_errors, 0);
    const totalCutoffs = ar.reduce((s, r) => s + r.max_tokens_cutoffs, 0);
    const totalDrifts = ar.reduce((s, r) => s + r.silent_drifts, 0);
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} taskPass=${taskPass}/${ar.length} compatOk=${compatOk}/${ar.length} http400=${total400} cutoffs=${totalCutoffs} silentDrifts=${totalDrifts}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

export function parseSweepCliArgs(rawRuns: string, rawArms: string): { runs: number; arms: CompatMappingArm[] } {
  if (!/^\d+$/.test(rawRuns.trim())) {
    throw new Error(`Invalid --runs "${rawRuns}" (expected positive integer)`);
  }
  const runs = Number.parseInt(rawRuns.trim(), 10);
  if (runs < 1) {
    throw new Error(`Invalid --runs "${rawRuns}" (must be >= 1)`);
  }
  const requestedArms = rawArms
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (requestedArms.length === 0) {
    throw new Error(`--arms must list at least one arm (allowed: ${COMPAT_MAPPING_ARMS.join(", ")})`);
  }
  for (const a of requestedArms) {
    if (!(COMPAT_MAPPING_ARMS as readonly string[]).includes(a)) {
      throw new Error(`Unknown arm "${a}" (allowed: ${COMPAT_MAPPING_ARMS.join(", ")})`);
    }
  }
  return { runs, arms: requestedArms as CompatMappingArm[] };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: COMPAT_MAPPING_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const { runs, arms } = parseSweepCliArgs(values.runs, values.arms);
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runCompatMappingSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
