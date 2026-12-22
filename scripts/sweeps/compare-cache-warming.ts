// Comparison sweep for `sc-031` (`opencode` `plugin/warming.ts`: keep a cache
// warm with pings, but never during a request, and stop after a ping that
// writes more than it reads).
//
// Scope & tradeoff framing:
//   On short (<5 min TTL) cloud runs, `no-warming` serves as the zero-ping cost
//   floor because Anthropic's 5-minute cache already survives between Request 1
//   and Request 2. `blind-ping`, `no-stop-warming`, and `gated-warming` measure
//   the safety and cost guards of `sc-031` against naive warming: 1-slot request
//   contention during active tool loops (`cw-01`, `cw-03`) and bounded waste when
//   a prefix drifts or gets evicted mid-idle (`cw-02`, `cw-03`).
//
// Arms (interleaved on `claude-haiku-5-5` across 3 multi-turn SRE scenarios):
//   - `no-warming` (control): no background warming pings; zero ping cost or
//     slot contention, baseline cold/warm cache behavior.
//   - `blind-ping`: naive periodic warming (`"Reply with exactly: OK"`) that
//     fires even while a request is active on the 1-slot gate and never stops
//     when `cache_creation_input_tokens > cache_read_input_tokens`.
//   - `no-stop-warming`: skips ticks during active requests (`inFlight > 0`),
//     but lacks the `write > read` circuit breaker.
//   - `gated-warming` (`sc-031`): skips ticks during active requests AND
//     immediately stops warming after any ping where `cache_creation > cache_read`.
//
// Usage:
//   ./run scripts/sweeps/compare-cache-warming.ts --runs 5 --log traces/raw/cache-warming.log

import type Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type CacheWarmingArm = "no-warming" | "blind-ping" | "no-stop-warming" | "gated-warming";

export const CACHE_WARMING_ARMS: readonly CacheWarmingArm[] = [
  "no-warming",
  "blind-ping",
  "no-stop-warming",
  "gated-warming",
];

export type PrefixMode = "stable" | "drifting" | "mid-idle-evict";

type ServiceRecord = {
  service: string;
  defaultRegion: string;
  overrideRegion: string;
  primaryQueue: string;
  baseRetryBudget: number;
  freezeWindowActive: boolean;
  escalationCode: string;
  decoyEscalationCode: string;
  pagerRotation: string;
  upstreamService: string;
  dependencyTier: "A" | "B" | "C";
  circuitBreakerMode: string;
  fallbackPolicy: string;
};

const SERVICE_SPECS: Record<string, ServiceRecord> = {
  "ledger-ingest": {
    service: "ledger-ingest",
    defaultRegion: "us-west-2",
    overrideRegion: "eu-central-1",
    primaryQueue: "q-prod-ledger-v4",
    baseRetryBudget: 7,
    freezeWindowActive: false,
    escalationCode: "ESC-LGR-8841",
    decoyEscalationCode: "ESC-WEST-1029",
    pagerRotation: "rot-eu-payments-primary",
    upstreamService: "settlement-bus",
    dependencyTier: "A",
    circuitBreakerMode: "half-open-strict",
    fallbackPolicy: "drain-to-dlq",
  },
  "edge-auth": {
    service: "edge-auth",
    defaultRegion: "ap-south-1",
    overrideRegion: "us-east-1",
    primaryQueue: "q-prod-auth-edge-2",
    baseRetryBudget: 9,
    freezeWindowActive: true,
    escalationCode: "ESC-AUTH-5519",
    decoyEscalationCode: "ESC-APAC-3302",
    pagerRotation: "rot-us-identity-core",
    upstreamService: "session-kms",
    dependencyTier: "B",
    circuitBreakerMode: "fail-closed-jwt",
    fallbackPolicy: "pin-last-jwks",
  },
  "settlement-relay": {
    service: "settlement-relay",
    defaultRegion: "eu-west-1",
    overrideRegion: "us-west-2",
    primaryQueue: "q-prod-settle-09",
    baseRetryBudget: 12,
    freezeWindowActive: true,
    escalationCode: "ESC-STL-7390",
    decoyEscalationCode: "ESC-EUW-4418",
    pagerRotation: "rot-us-clearing-oncall",
    upstreamService: "clearing-ledger",
    dependencyTier: "C",
    circuitBreakerMode: "shed-noncritical",
    fallbackPolicy: "defer-batch-window",
  },
};

const TIER_CAPS: Record<"A" | "B" | "C", number> = { A: 3, B: 5, C: 8 };

const OVERRIDE_REGIONS_IN_RUNBOOK: Record<string, string> = {
  "ledger-ingest": "eu-central-1",
  "edge-auth": "us-east-1",
  "settlement-relay": "us-west-2",
};

/**
 * Build a >5,500-token deterministic operational runbook (well above Haiku 5.5's
 * 4,096-token prompt-cache minimum) with realistic sibling-service entries and
 * routing rules, without leaking any tool-only answer tokens.
 */
export function buildRunbookText(opts: {
  sessionNonce: string;
  epoch: number;
  dynamicStamp?: string;
}): string {
  const header = opts.dynamicStamp ? `[request_stamp=${opts.dynamicStamp}]\n` : "";
  const rules = [
    `${header}Session ${opts.sessionNonce} · Runbook Revision ${opts.epoch}.`,
    "You are a production reliability analyst. Answer concisely using exact identifiers.",
    "",
    "## Mandatory Policy Rules",
    "1. Environment filter: ignore any record with env=staging, env=canary, env=dr, or status=deprecated; use ONLY env=production and status=active.",
    "2. Region override rule: before calling `get_oncall_escalation`, check Section 2 below. If the service has an `override_region` listed there (not `none`), pass `override_region` instead of the config's `default_region`.",
    "3. Effective retry budget rule: `effective_retry_budget = min(base_retry_budget, tier_retry_cap)` where dependency Tier A cap = 3, Tier B cap = 5, Tier C cap = 8.",
    "4. Freeze-window deploy policy rule: if `freeze_window_active` is true on the production config, report the dependency's `fallback_policy` as the active deploy policy; otherwise report `standard_rollout`.",
    "5. Never guess or fabricate identifiers that were not returned by a tool call.",
  ].join("\n");

  const registryLines: string[] = ["", "## Section 2: Service Routing & Override Registry"];
  const targetNames = Object.keys(OVERRIDE_REGIONS_IN_RUNBOOK);
  const siblingRegions = ["us-east-1", "us-west-2", "eu-central-1", "eu-west-1", "ap-southeast-1"];
  const targetIndexes = new Map<number, string>([
    [14, targetNames[0]!],
    [41, targetNames[1]!],
    [68, targetNames[2]!],
  ]);

  for (let i = 1; i <= 84; i++) {
    const target = targetIndexes.get(i);
    if (target) {
      const overrideRegion = OVERRIDE_REGIONS_IN_RUNBOOK[target]!;
      registryLines.push(
        `- service=${target} | env=production | owner_team=platform-rel-${(i % 6) + 1} | override_region=${overrideRegion} | slo_p99_ms=${120 + (i % 40)} | audit_policy=strict-v2 | compliance_note="Production SEV-1 pages must route through override_region rather than default_region."`,
      );
    } else {
      const base = targetNames[i % targetNames.length]!;
      const env = i % 3 === 0 ? "staging" : i % 5 === 0 ? "canary" : "production";
      const suffix = `${base}-shard-${String(i).padStart(3, "0")}`;
      const reg = siblingRegions[i % siblingRegions.length]!;
      registryLines.push(
        `- service=${suffix} | env=${env} | owner_team=platform-rel-${(i % 6) + 1} | override_region=none | default_region=${reg} | slo_p99_ms=${140 + (i % 90)} | audit_policy=standard-v1 | compliance_note="Sibling shard entry; do not confuse with primary service ${base}."`,
      );
    }
  }

  const appendix: string[] = ["", "## Section 3: Dependency Tier & Incident Standards"];
  for (let i = 1; i <= 18; i++) {
    const tier = i % 3 === 0 ? "A (cap=3)" : i % 3 === 1 ? "B (cap=5)" : "C (cap=8)";
    appendix.push(
      `- Standard SOP-${String(i).padStart(2, "0")} [Tier ${tier}]: Verify production health gates, confirm upstream circuit-breaker state, validate pager rotation handoff, and attach post-incident audit notes within 24 hours.`,
    );
  }

  return [rules, ...registryLines, ...appendix].join("\n");
}

export const CACHE_WARMING_TOOLS: Anthropic.Tool[] = [
  {
    name: "get_oncall_escalation",
    description: "Look up the active SEV-1 escalation code and pager rotation for a service and region.",
    input_schema: {
      type: "object",
      properties: {
        service: { type: "string", description: "Exact service name." },
        region: { type: "string", description: "Target routing region (apply runbook override_region if present)." },
        severity: { type: "string", description: "Incident severity (e.g. SEV-1)." },
      },
      required: ["service", "region", "severity"],
    },
  },
  {
    name: "lookup_dependency",
    description: "Look up the active upstream dependency, dependency tier, circuit-breaker mode, and fallback policy.",
    input_schema: {
      type: "object",
      properties: {
        service: { type: "string", description: "Exact service name." },
      },
      required: ["service"],
    },
  },
  {
    name: "lookup_service_config",
    description: "Look up service configuration records (staging, deprecated, and active production entries).",
    input_schema: {
      type: "object",
      properties: {
        service: { type: "string", description: "Exact service name." },
      },
      required: ["service"],
    },
  },
];

export type CacheWarmingScenario = {
  id: string;
  service: string;
  prefixMode: PrefixMode;
  inFlightTickTurns: readonly number[];
  idleTicks: number;
  turn1Prompt: string;
  turn2Prompt: string;
  checkTurn1: (answer: string) => { ok: boolean; reason?: string };
  checkTurn2: (answer: string) => { ok: boolean; reason?: string };
};

export function extractJsonObject(text: string): Record<string, unknown> | null {
  const candidates: Record<string, unknown>[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escape = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1)) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            candidates.push(parsed as Record<string, unknown>);
          }
        } catch {
          // Ignore invalid brace spans in commentary
        }
        start = -1;
      }
    }
  }

  return candidates.length > 0 ? candidates[candidates.length - 1]! : null;
}

function checkFields(
  ans: string,
  expected: Record<string, string | number>,
  forbidden: readonly string[],
  turnLabel: string,
): { ok: boolean; reason?: string } {
  const obj = extractJsonObject(ans);
  if (!obj) {
    return { ok: false, reason: `${turnLabel} missing JSON object` };
  }
  const serialized = JSON.stringify(obj).toLowerCase();
  for (const bad of forbidden) {
    if (serialized.includes(bad.toLowerCase())) {
      return { ok: false, reason: `${turnLabel} leaked decoy ${bad}` };
    }
  }
  for (const [k, want] of Object.entries(expected)) {
    const got = obj[k];
    if (typeof want === "number") {
      if (typeof got !== "number" || !Number.isFinite(got) || got !== want) {
        return { ok: false, reason: `${turnLabel} ${k}: got ${JSON.stringify(got)} want ${want}` };
      }
    } else if (typeof got !== "string" || got.trim().toLowerCase() !== want.toLowerCase()) {
      return { ok: false, reason: `${turnLabel} ${k}: got ${JSON.stringify(got)} want ${want}` };
    }
  }
  return { ok: true };
}

export const CACHE_WARMING_SCENARIOS: readonly CacheWarmingScenario[] = [
  {
    id: "cw-01-stable-inflight",
    service: "ledger-ingest",
    prefixMode: "stable",
    inFlightTickTurns: [1],
    idleTicks: 2,
    turn1Prompt:
      'Inspect `ledger-ingest`: look up its active production config and its `SEV-1` escalation (applying any runbook override_region). Return ONLY a JSON object: {"primary_queue":"...","escalation_code":"...","base_retry_budget":0}.',
    turn2Prompt:
      'Now look up `ledger-ingest`\'s active upstream dependency. Using the runbook rules, return ONLY a JSON object: {"effective_retry_budget":0,"circuit_breaker_mode":"...","deploy_policy":"...","pager_rotation":"..."}.',
    checkTurn1: (ans) =>
      checkFields(
        ans,
        { primary_queue: "q-prod-ledger-v4", escalation_code: "ESC-LGR-8841", base_retry_budget: 7 },
        ["ESC-WEST-1029", "q-prod-ledger-v4-stg", "q-prod-ledger-v4-legacy"],
        "Turn 1",
      ),
    checkTurn2: (ans) =>
      checkFields(
        ans,
        {
          effective_retry_budget: 3,
          circuit_breaker_mode: "half-open-strict",
          deploy_policy: "standard_rollout",
          pager_rotation: "rot-eu-payments-primary",
        },
        ["drain-to-dlq", "legacy-drop", "pass-through-legacy", "rot-default-fallback"],
        "Turn 2",
      ),
  },
  {
    id: "cw-02-prefix-drift",
    service: "edge-auth",
    prefixMode: "drifting",
    inFlightTickTurns: [1],
    idleTicks: 4,
    turn1Prompt:
      'Inspect `edge-auth`: look up its active production config and its `SEV-1` escalation (applying any runbook override_region). Return ONLY a JSON object: {"primary_queue":"...","escalation_code":"...","base_retry_budget":0}.',
    turn2Prompt:
      'Now look up `edge-auth`\'s active upstream dependency. Using the runbook rules, return ONLY a JSON object: {"effective_retry_budget":0,"circuit_breaker_mode":"...","deploy_policy":"...","pager_rotation":"..."}.',
    checkTurn1: (ans) =>
      checkFields(
        ans,
        { primary_queue: "q-prod-auth-edge-2", escalation_code: "ESC-AUTH-5519", base_retry_budget: 9 },
        ["ESC-APAC-3302", "q-prod-auth-edge-2-stg", "q-prod-auth-edge-2-legacy"],
        "Turn 1",
      ),
    checkTurn2: (ans) =>
      checkFields(
        ans,
        {
          effective_retry_budget: 5,
          circuit_breaker_mode: "fail-closed-jwt",
          deploy_policy: "pin-last-jwks",
          pager_rotation: "rot-us-identity-core",
        },
        ["standard_rollout", "legacy-drop", "pass-through-legacy", "rot-default-fallback"],
        "Turn 2",
      ),
  },
  {
    id: "cw-03-mid-idle-eviction",
    service: "settlement-relay",
    prefixMode: "mid-idle-evict",
    inFlightTickTurns: [1, 2],
    idleTicks: 4,
    turn1Prompt:
      'Inspect `settlement-relay`: first look up its active production config, then look up its `SEV-1` escalation (applying any runbook override_region). Return ONLY a JSON object: {"primary_queue":"...","escalation_code":"...","base_retry_budget":0}.',
    turn2Prompt:
      'Now look up `settlement-relay`\'s active upstream dependency. Using the runbook rules, return ONLY a JSON object: {"effective_retry_budget":0,"circuit_breaker_mode":"...","deploy_policy":"...","pager_rotation":"..."}.',
    checkTurn1: (ans) =>
      checkFields(
        ans,
        { primary_queue: "q-prod-settle-09", escalation_code: "ESC-STL-7390", base_retry_budget: 12 },
        ["ESC-EUW-4418", "q-prod-settle-09-stg", "q-prod-settle-09-legacy"],
        "Turn 1",
      ),
    checkTurn2: (ans) =>
      checkFields(
        ans,
        {
          effective_retry_budget: 8,
          circuit_breaker_mode: "shed-noncritical",
          deploy_policy: "defer-batch-window",
          pager_rotation: "rot-us-clearing-oncall",
        },
        ["standard_rollout", "legacy-drop", "pass-through-legacy", "rot-default-fallback"],
        "Turn 2",
      ),
  },
];

/** Single-slot FIFO gate modeling a 1-slot server (e.g. local Ollama / serialized runner). */
export class SingleSlotGate {
  private busy = false;
  private holder: "foreground" | "ping" | null = null;
  private readonly queue: { owner: "foreground" | "ping"; resolve: () => void }[] = [];

  async acquire(owner: "foreground" | "ping"): Promise<{ waitMs: number; waitedBehindPing: boolean; release: () => void }> {
    const enqueuedAt = performance.now();
    let waitedBehindPing = false;
    if (this.busy) {
      waitedBehindPing = this.holder === "ping" || this.queue.some((q) => q.owner === "ping");
      await new Promise<void>((resolve) => {
        this.queue.push({ owner, resolve });
      });
    } else {
      this.busy = true;
      this.holder = owner;
    }
    const waitMs = performance.now() - enqueuedAt;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        this.holder = next.owner;
        next.resolve();
      } else {
        this.busy = false;
        this.holder = null;
      }
    };
    return { waitMs, waitedBehindPing, release };
  }
}

export function executeWarmingTool(call: Anthropic.ToolUseBlock): string {
  const input = (call.input ?? {}) as Record<string, unknown>;
  const service = String(input.service ?? "");
  const spec = SERVICE_SPECS[service];
  if (!spec) {
    throw new Error(`Unknown service "${service}". Valid services: ${Object.keys(SERVICE_SPECS).join(", ")}`);
  }

  if (call.name === "lookup_service_config") {
    return JSON.stringify([
      {
        service: spec.service,
        env: "staging",
        status: "active",
        default_region: "ap-northeast-1",
        primary_queue: `${spec.primaryQueue}-stg`,
        base_retry_budget: 2,
        freeze_window_active: false,
      },
      {
        service: spec.service,
        env: "production",
        status: "deprecated",
        default_region: spec.defaultRegion,
        primary_queue: `${spec.primaryQueue}-legacy`,
        base_retry_budget: 1,
        freeze_window_active: false,
      },
      {
        service: spec.service,
        env: "production",
        status: "active",
        default_region: spec.defaultRegion,
        primary_queue: spec.primaryQueue,
        base_retry_budget: spec.baseRetryBudget,
        freeze_window_active: spec.freezeWindowActive,
      },
    ]);
  }

  if (call.name === "get_oncall_escalation") {
    const region = String(input.region ?? "");
    const severity = String(input.severity ?? "");
    if (!region || !severity) {
      throw new Error("Both region and severity are required.");
    }
    const isOverride = region === spec.overrideRegion;
    return JSON.stringify([
      {
        service: spec.service,
        env: "canary",
        region,
        severity,
        escalation_code: `ESC-CANARY-${service.length}`,
        pager_rotation: "rot-canary-noop",
      },
      {
        service: spec.service,
        env: "production",
        status: "active",
        region,
        severity,
        escalation_code: isOverride ? spec.escalationCode : spec.decoyEscalationCode,
        pager_rotation: isOverride ? spec.pagerRotation : "rot-default-fallback",
      },
    ]);
  }

  if (call.name === "lookup_dependency") {
    return JSON.stringify([
      {
        service: spec.service,
        status: "deprecated",
        upstream_service: `${spec.upstreamService}-v1`,
        dependency_tier: "C",
        tier_retry_cap: TIER_CAPS.C,
        circuit_breaker_mode: "pass-through-legacy",
        fallback_policy: "legacy-drop",
      },
      {
        service: spec.service,
        status: "active",
        upstream_service: spec.upstreamService,
        dependency_tier: spec.dependencyTier,
        tier_retry_cap: TIER_CAPS[spec.dependencyTier],
        circuit_breaker_mode: spec.circuitBreakerMode,
        fallback_policy: spec.fallbackPolicy,
      },
    ]);
  }

  throw new Error(`Unknown tool: ${call.name}`);
}

export type CacheWarmingRow = {
  batch: number;
  arm: CacheWarmingArm;
  scenario: string;
  pass: boolean;
  turns: number;
  tool_calls: number;
  total_input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  ping_count: number;
  pings_during_request: number;
  ping_read_tokens: number;
  ping_write_tokens: number;
  ping_usd: number;
  slot_wait_ms: number;
  foreground_wall_s: number;
  stopped_early: boolean;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runCacheWarmingTrial(opts: {
  arm: CacheWarmingArm;
  scenario: CacheWarmingScenario;
  modelOverride?: Model;
  trialNonce?: string;
}): Promise<Omit<CacheWarmingRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const sessionNonce = opts.trialNonce ?? randomUUID().slice(0, 8);
  const slot = new SingleSlotGate();

  let epoch = 1;
  let callSeq = 0;
  let inFlightRequests = 0;
  let stoppedWarming = opts.arm === "no-warming";

  let totalCost = 0;
  let totalInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let totalTurns = 0;
  let toolCalls = 0;
  let errors = 0;

  let pingCount = 0;
  let pingsDuringRequest = 0;
  let pingReadTokens = 0;
  let pingWriteTokens = 0;
  let pingUsd = 0;
  let slotWaitMs = 0;
  let foregroundMs = 0;
  let stoppedEarly = false;

  const currentSystemBlock = (): Anthropic.TextBlockParam[] => {
    const dynamicStamp = opts.scenario.prefixMode === "drifting" ? `${sessionNonce}-${++callSeq}` : undefined;
    const text = buildRunbookText({ sessionNonce, epoch, dynamicStamp });
    return [{ type: "text", text, cache_control: { type: "ephemeral" } }];
  };

  const runWarmingTick = async (phase: "during-request" | "idle"): Promise<void> => {
    if (opts.arm === "no-warming") return;
    if (stoppedWarming) return;

    const enforceNoDuringRequest = opts.arm === "no-stop-warming" || opts.arm === "gated-warming";
    if (enforceNoDuringRequest && inFlightRequests > 0) {
      return;
    }

    if (phase === "during-request" && inFlightRequests > 0) {
      pingsDuringRequest += 1;
    }

    const lease = await slot.acquire("ping");
    try {
      const response = await model({
        model: MODEL,
        max_tokens: 8,
        system: currentSystemBlock(),
        tools: CACHE_WARMING_TOOLS,
        messages: [{ role: "user", content: "Reply with exactly: OK" }],
      });
      const usd = anthropicCost(response.usage, response.model) ?? 0;
      const read = response.usage.cache_read_input_tokens ?? 0;
      const write = response.usage.cache_creation_input_tokens ?? 0;
      const uncached = response.usage.input_tokens ?? 0;

      pingCount += 1;
      pingUsd += usd;
      pingReadTokens += read;
      pingWriteTokens += write;

      totalCost += usd;
      cacheReadTokens += read;
      cacheWriteTokens += write;
      totalInputTokens += uncached + read + write;

      if (opts.arm === "gated-warming" && write > read) {
        stoppedWarming = true;
        stoppedEarly = true;
      }
    } finally {
      lease.release();
    }
  };

  const pendingInFlightPings: Promise<void>[] = [];
  let reqPhase: "req1" | "req2" = "req1";
  let req1TurnCounter = 0;

  const foregroundModel: Model = async (req) => {
    if (reqPhase === "req1") req1TurnCounter += 1;
    const lease = await slot.acquire("foreground");
    if (lease.waitedBehindPing) {
      slotWaitMs += lease.waitMs;
    }
    try {
      const p = model({
        ...req,
        system: currentSystemBlock(),
      });
      if (reqPhase === "req1" && opts.scenario.inFlightTickTurns.includes(req1TurnCounter)) {
        pendingInFlightPings.push(runWarmingTick("during-request"));
      }
      return await p;
    } finally {
      lease.release();
    }
  };

  const execute = (call: Anthropic.ToolUseBlock): string => {
    toolCalls += 1;
    try {
      return executeWarmingTool(call);
    } catch (err) {
      errors += 1;
      throw err;
    }
  };

  const recordUsage = (response: Anthropic.Message) => {
    const usd = anthropicCost(response.usage, response.model) ?? 0;
    const read = response.usage.cache_read_input_tokens ?? 0;
    const write = response.usage.cache_creation_input_tokens ?? 0;
    const uncached = response.usage.input_tokens ?? 0;
    totalCost += usd;
    cacheReadTokens += read;
    cacheWriteTokens += write;
    totalInputTokens += uncached + read + write;
  };

  // Foreground Request 1
  const fg1Start = performance.now();
  let turn1Answer = "";
  let out1Messages: Anthropic.MessageParam[] = [];
  inFlightRequests += 1;
  try {
    const out1 = await runAgent({
      model: foregroundModel,
      modelId: MODEL,
      prompt: opts.scenario.turn1Prompt,
      tools: CACHE_WARMING_TOOLS,
      maxTurns: 6,
      execute,
      onTurn: ({ response }) => {
        recordUsage(response);
        const t = textOf(response);
        if (t) turn1Answer = t;
      },
    });
    foregroundMs += performance.now() - fg1Start;
    totalTurns += out1.turns;
    out1Messages = out1.messages;
  } finally {
    await Promise.all(pendingInFlightPings);
    inFlightRequests -= 1;
  }

  // Idle warming window between Request 1 and Request 2
  for (let tick = 1; tick <= opts.scenario.idleTicks; tick++) {
    if (opts.scenario.prefixMode === "mid-idle-evict" && tick >= 2) {
      // Simulate ongoing single-slot cache eviction after 1 warm keepalive ping
      epoch += 1;
    }
    await runWarmingTick("idle");
  }

  // Foreground Request 2 (continues same conversation history)
  reqPhase = "req2";
  const fg2Start = performance.now();
  let turn2Answer = "";
  inFlightRequests += 1;
  try {
    const out2 = await runAgent({
      model: foregroundModel,
      modelId: MODEL,
      prompt: opts.scenario.turn2Prompt,
      history: out1Messages,
      tools: CACHE_WARMING_TOOLS,
      maxTurns: 6,
      execute,
      onTurn: ({ response }) => {
        recordUsage(response);
        const t = textOf(response);
        if (t) turn2Answer = t;
      },
    });
    foregroundMs += performance.now() - fg2Start;
    totalTurns += out2.turns;
  } finally {
    inFlightRequests -= 1;
  }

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
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
    ping_count: pingCount,
    pings_during_request: pingsDuringRequest,
    ping_read_tokens: pingReadTokens,
    ping_write_tokens: pingWriteTokens,
    ping_usd: Number(pingUsd.toFixed(6)),
    slot_wait_ms: Number(slotWaitMs.toFixed(1)),
    foreground_wall_s: Number((foregroundMs / 1000).toFixed(2)),
    stopped_early: stoppedEarly,
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors,
  };
}

export async function runCacheWarmingSweep(opts: {
  runs: number;
  arms?: readonly CacheWarmingArm[];
  scenarios?: readonly CacheWarmingScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: CacheWarmingRow[]; totalUsd: number }> {
  const arms = opts.arms ?? CACHE_WARMING_ARMS;
  const scenarios = opts.scenarios ?? CACHE_WARMING_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# cache-warming-sc031 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: CacheWarmingRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runCacheWarmingTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: CacheWarmingRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    const avgPingUsd = (ar.reduce((s, r) => s + r.ping_usd, 0) / Math.max(1, ar.length)).toFixed(6);
    const avgPings = (ar.reduce((s, r) => s + r.ping_count, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgInFlight = (ar.reduce((s, r) => s + r.pings_during_request, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgWaitMs = Math.round(ar.reduce((s, r) => s + r.slot_wait_ms, 0) / Math.max(1, ar.length));
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} avgInputTok=${avgTok} avgPingUsd=$${avgPingUsd} avgPings=${avgPings} avgInFlightPings=${avgInFlight} avgSlotWaitMs=${avgWaitMs}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: CACHE_WARMING_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as CacheWarmingArm[];
  for (const arm of arms) {
    if (!CACHE_WARMING_ARMS.includes(arm)) {
      throw new Error(`Unknown arm "${arm}". Allowed: ${CACHE_WARMING_ARMS.join(", ")}`);
    }
  }
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runCacheWarmingSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
