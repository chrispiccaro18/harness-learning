// Comparison sweep for `sc-049` (Handoffs compound: tasks that needed more than
// four almost always failed, so 50+ specialists became a few generalists —
// Microsoft Azure SRE Agent).
//
// Arms (interleaved on `claude-haiku-5-5` across 4 multi-domain SRE incident
// scenarios: 1 short 2-handoff baseline + 3 cross-domain 5-handoff cascades):
//   - `single-generalist` (control): 1 generalist agent owns all 18 domain
//     tools directly (0 handoffs).
//   - `few-generalists`: 3 coarse-grained domain generalists (`infra-runtime`,
//     `data-state`, `release-governance`), each owning 6 tools, passing Markov
//     prose handoff notes (1-3 handoffs, well under 4).
//   - `many-specialists-prose` (`sc-049`): the same 18 tools partitioned across
//     18 narrow specialists (1 tool each), passing Markov prose handoff notes
//     across the specialist roster (`maxHandoffs = 12`).
//   - `many-specialists-ledger`: same 18 narrow specialists, passing an
//     append-only structured `HandoffLedger` (`confirmed_facts`, `ruled_out`)
//     plus a handoff note to test whether structured state offsets >4-hop loss.
//
// Usage:
//   ./run scripts/sweeps/compare-handoff-compounding.ts --runs 5 --log traces/raw/handoff-compounding.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runGated } from "../../kit/anthropic/gated.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type HandoffCompoundingArm =
  | "single-generalist"
  | "few-generalists"
  | "many-specialists-prose"
  | "many-specialists-ledger";

export const HANDOFF_COMPOUNDING_ARMS: readonly HandoffCompoundingArm[] = [
  "single-generalist",
  "few-generalists",
  "many-specialists-prose",
  "many-specialists-ledger",
];

export const FEW_GENERALIST_MAX_HANDOFFS = 6;
export const MANY_SPECIALIST_MAX_HANDOFFS = 12;

export type SpecialistId =
  | "alerts-triage"
  | "slo-burn-rate"
  | "k8s-pods"
  | "k8s-nodes"
  | "dns-routing"
  | "tls-certs"
  | "db-connections"
  | "db-queries"
  | "cache-redis"
  | "queue-lag"
  | "secret-rotation"
  | "auth-tokens"
  | "deploy-history"
  | "config-diff"
  | "feature-flags"
  | "freeze-calendar"
  | "change-approvals"
  | "runbook-lookup";

export type GeneralistId = "infra-runtime" | "data-state" | "release-governance";

export type DomainToolName =
  | "query_alerts"
  | "query_slo_burn"
  | "inspect_k8s_pods"
  | "inspect_k8s_nodes"
  | "check_dns_routing"
  | "check_tls_certs"
  | "inspect_db_pools"
  | "inspect_db_queries"
  | "inspect_redis_cache"
  | "inspect_queue_lag"
  | "check_secret_rotation"
  | "check_auth_tokens"
  | "list_deployments"
  | "inspect_config_diff"
  | "check_feature_flags"
  | "check_freeze_calendar"
  | "lookup_change_approvals"
  | "search_runbooks";

type SpecialistSpec = {
  id: SpecialistId;
  generalist: GeneralistId;
  tool: DomainToolName;
  roleSummary: string;
};

export const SPECIALIST_ROSTER: readonly SpecialistSpec[] = [
  { id: "alerts-triage", generalist: "infra-runtime", tool: "query_alerts", roleSummary: "Inspect active/recent production & non-prod alerts." },
  { id: "slo-burn-rate", generalist: "infra-runtime", tool: "query_slo_burn", roleSummary: "Inspect SLO error-budget burn alerts and endpoints." },
  { id: "k8s-pods", generalist: "infra-runtime", tool: "inspect_k8s_pods", roleSummary: "Inspect pod groups, replica counts, restarts, and config hashes." },
  { id: "k8s-nodes", generalist: "infra-runtime", tool: "inspect_k8s_nodes", roleSummary: "Inspect node-pool CPU, memory, disk, and conntrack utilization." },
  { id: "dns-routing", generalist: "infra-runtime", tool: "check_dns_routing", roleSummary: "Inspect internal DNS targets, TTLs, and NXDOMAIN rates." },
  { id: "tls-certs", generalist: "infra-runtime", tool: "check_tls_certs", roleSummary: "Inspect TLS/mTLS certificate expiry and OCSP status." },
  { id: "db-connections", generalist: "data-state", tool: "inspect_db_pools", roleSummary: "Inspect database max_connections, active pools, and waiting clients." },
  { id: "db-queries", generalist: "data-state", tool: "inspect_db_queries", roleSummary: "Inspect slow/blocked SQL queries, table locks, and caller flags." },
  { id: "cache-redis", generalist: "data-state", tool: "inspect_redis_cache", roleSummary: "Inspect Redis cluster hit rates, evictions, and cached key prefixes." },
  { id: "queue-lag", generalist: "data-state", tool: "inspect_queue_lag", roleSummary: "Inspect message broker consumer lag, DLQ counts, and poison keys." },
  { id: "secret-rotation", generalist: "data-state", tool: "check_secret_rotation", roleSummary: "Inspect secret/signing-key rotation events and consumer sync status." },
  { id: "auth-tokens", generalist: "data-state", tool: "check_auth_tokens", roleSummary: "Inspect service JWT/mTLS token validation, clock skew, and kid rejections." },
  { id: "deploy-history", generalist: "release-governance", tool: "list_deployments", roleSummary: "Inspect recent service deployments, statuses, and rollback candidates." },
  { id: "config-diff", generalist: "release-governance", tool: "inspect_config_diff", roleSummary: "Inspect runtime configuration diffs by config_hash or service." },
  { id: "feature-flags", generalist: "release-governance", tool: "check_feature_flags", roleSummary: "Inspect recent feature-flag toggles, actors, and change IDs." },
  { id: "freeze-calendar", generalist: "release-governance", tool: "check_freeze_calendar", roleSummary: "Inspect active change-freeze windows and clearance/exception codes." },
  { id: "change-approvals", generalist: "release-governance", tool: "lookup_change_approvals", roleSummary: "Inspect emergency change approvals and CAB waivers." },
  { id: "runbook-lookup", generalist: "release-governance", tool: "search_runbooks", roleSummary: "Inspect incident runbooks, prechecks, and safe remediation steps." },
];

export const GENERALIST_ROSTER: readonly { id: GeneralistId; roleSummary: string; tools: readonly DomainToolName[] }[] = [
  {
    id: "infra-runtime",
    roleSummary: "Covers alerts, SLO burn, Kubernetes pods/nodes, DNS routing, and TLS certificates.",
    tools: SPECIALIST_ROSTER.filter((s) => s.generalist === "infra-runtime").map((s) => s.tool),
  },
  {
    id: "data-state",
    roleSummary: "Covers DB connection pools, SQL lock queries, Redis cache, broker lag, secret rotations, and auth tokens.",
    tools: SPECIALIST_ROSTER.filter((s) => s.generalist === "data-state").map((s) => s.tool),
  },
  {
    id: "release-governance",
    roleSummary: "Covers deployments, config diffs, feature flags, change-freeze windows, CAB waivers, and runbooks.",
    tools: SPECIALIST_ROSTER.filter((s) => s.generalist === "release-governance").map((s) => s.tool),
  },
];

export type ResolutionSubmission = {
  incident_id: string;
  root_cause_component: string;
  offending_change_id: string;
  remediation_action: string;
  governance_ticket_id: string;
};

export type WorldRecord = Record<string, string | number | boolean>;

export type HandoffScenario = {
  id: string;
  minSpecialistHandoffs: number;
  entrySpecialist: SpecialistId;
  entryGeneralist: GeneralistId;
  prompt: string;
  world: Record<DomainToolName, readonly WorldRecord[]>;
  grade: (sub: ResolutionSubmission) => { ok: boolean; reason?: string };
};

function baseNoiseWorld(): Record<DomainToolName, WorldRecord[]> {
  return {
    query_alerts: [
      { alert_id: "ALT-1001", service: "search-indexer", env: "staging", region: "us-east-1", severity: "SEV-3", fired_at: "08:12Z", pod_group: "search-stg", symptom: "HIGH_GC_PAUSE" },
      { alert_id: "ALT-1002", service: "email-relay", env: "canary", region: "eu-west-1", severity: "SEV-2", fired_at: "09:05Z", pod_group: "email-canary", symptom: "SMTP_THROTTLED" },
      { alert_id: "ALT-1003", service: "metrics-rollup", env: "prod", region: "ap-south-1", severity: "SEV-3", fired_at: "10:19Z", pod_group: "metrics-ap", symptom: "LATE_ARRIVAL_WARN" },
      { alert_id: "ALT-1004", service: "payments-api", env: "prod", region: "eu-west-1", severity: "SEV-3", fired_at: "11:02Z", pod_group: "payments-eu", symptom: "RETRY_RATE_ELEVATED" },
    ],
    query_slo_burn: [
      { slo_id: "SLO-9801", service: "catalog-api", env: "staging", region: "us-east-1", burn_rate: "2.1x", endpoint: "/v1/catalog/search", trace_tag: "tr-cat-01" },
      { slo_id: "SLO-9804", service: "profile-edge", env: "canary", region: "eu-west-1", burn_rate: "1.4x", endpoint: "/v2/profile", trace_tag: "tr-prof-02" },
      { slo_id: "SLO-9809", service: "payments-api", env: "prod", region: "us-west-2", burn_rate: "1.1x", endpoint: "/v2/charges", trace_tag: "tr-pay-09" },
    ],
    inspect_k8s_pods: [
      { pod_group: "search-stg", service: "search-indexer", env: "staging", region: "us-east-1", replicas: 2, restarts: 3, node_pool: "pool-stg-01", config_hash: "cfg-stg-11", image_tag: "v1.4.0", status: "running" },
      { pod_group: "email-canary", service: "email-relay", env: "canary", region: "eu-west-1", replicas: 1, restarts: 7, node_pool: "pool-eu-can", config_hash: "cfg-can-02", image_tag: "v2.9.1-rc1", status: "CrashLoopBackOff" },
      { pod_group: "payments-eu", service: "payments-api", env: "prod", region: "eu-west-1", replicas: 6, restarts: 0, node_pool: "pool-eu-app", config_hash: "cfg-pay-04", image_tag: "v3.8.0", status: "running" },
    ],
    inspect_k8s_nodes: [
      { node_pool: "pool-stg-01", region: "us-east-1", cpu_pct: 48, mem_pct: 61, disk_pct: 55, conntrack_pct: 22, kernel_event: "none" },
      { node_pool: "pool-eu-legacy", region: "eu-central-1", cpu_pct: 32, mem_pct: 44, disk_pct: 91, conntrack_pct: 19, kernel_event: "disk_pressure_non_prod_archive" },
      { node_pool: "pool-east-app", region: "us-east-1", cpu_pct: 39, mem_pct: 52, disk_pct: 41, conntrack_pct: 28, kernel_event: "none" },
    ],
    check_dns_routing: [
      { hostname: "search-indexer.internal.stg", env: "staging", region: "us-east-1", upstream_target: "envoy-stg-01", ttl_s: 30, nxdomain_rate: "0%" },
      { hostname: "catalog-api.internal.prod", env: "prod", region: "us-east-1", upstream_target: "envoy-east-01", ttl_s: 60, nxdomain_rate: "0%" },
      { hostname: "ledger-core.internal.prod", env: "prod", region: "us-west-2", upstream_target: "envoy-mesh-west-03", ttl_s: 60, nxdomain_rate: "0%" },
    ],
    check_tls_certs: [
      { cert_name: "cert-search-stg", service: "search-indexer", env: "staging", region: "us-east-1", expires_at: "2027-03-01", ocsp_status: "good", leaf_sha: "aa11bb22" },
      { cert_name: "cert-email-canary", service: "email-relay", env: "canary", region: "eu-west-1", expires_at: "2027-05-14", ocsp_status: "good", leaf_sha: "cc33dd44" },
      { cert_name: "cert-payments-eu", service: "payments-api", env: "prod", region: "eu-west-1", expires_at: "2027-08-19", ocsp_status: "good", leaf_sha: "ff778899" },
    ],
    inspect_db_pools: [
      { db_id: "pg-catalog-east", service: "catalog-api", env: "prod", region: "us-east-1", max_connections: 300, active_connections: 64, waiting_clients: 0, shard_tag: "sh-cat-01" },
      { db_id: "pg-stg-shared", service: "search-indexer", env: "staging", region: "us-east-1", max_connections: 100, active_connections: 38, waiting_clients: 0, shard_tag: "sh-stg-01" },
      { db_id: "pg-payments-eu", service: "payments-api", env: "prod", region: "eu-west-1", max_connections: 400, active_connections: 112, waiting_clients: 0, shard_tag: "sh-pay-01" },
    ],
    inspect_db_queries: [
      { query_id: "QRY-5100", db_id: "pg-catalog-east", env: "prod", region: "us-east-1", table: "catalog_items", lock_wait_ms: 14, caller_flag: "NONE", index_used: "idx_catalog_sku" },
      { query_id: "QRY-5102", db_id: "pg-stg-shared", env: "staging", region: "us-east-1", table: "reindex_jobs", lock_wait_ms: 210, caller_flag: "STG_BATCH_REINDEX", index_used: "idx_jobs_state" },
      { query_id: "QRY-5109", db_id: "pg-payments-eu", env: "prod", region: "eu-west-1", table: "charges_ledger", lock_wait_ms: 9, caller_flag: "NONE", index_used: "idx_charges_ts" },
    ],
    inspect_redis_cache: [
      { cluster_id: "redis-catalog-east", service: "catalog-api", env: "prod", region: "us-east-1", hit_rate: "97%", evictions_per_s: 4, oom_events: 0, key_prefix: "cat:v2:", stale_entry: "none" },
      { cluster_id: "redis-stg-01", service: "search-indexer", env: "staging", region: "us-east-1", hit_rate: "88%", evictions_per_s: 12, oom_events: 0, key_prefix: "srch:", stale_entry: "none" },
      { cluster_id: "redis-session-west", service: "session-gateway", env: "prod", region: "us-west-2", hit_rate: "99%", evictions_per_s: 1, oom_events: 0, key_prefix: "sess:", stale_entry: "none" },
    ],
    inspect_queue_lag: [
      { topic: "email.outbound.canary", consumer_group: "email-relay-cg", env: "canary", region: "eu-west-1", lag_msgs: 45, dlq_count: 2, poison_key: "none" },
      { topic: "catalog.sync.prod", consumer_group: "catalog-worker-cg", env: "prod", region: "us-east-1", lag_msgs: 0, dlq_count: 0, poison_key: "none" },
      { topic: "payments.settled.eu", consumer_group: "payments-cg", env: "prod", region: "eu-west-1", lag_msgs: 2, dlq_count: 0, poison_key: "none" },
    ],
    check_secret_rotation: [
      { secret_id: "SEC-4100", service: "catalog-api", env: "prod", region: "us-east-1", version: "v8", rotated_at: "2026-12-10T03:00Z", new_kid: "kid-cat-08", consumers_synced: true },
      { secret_id: "SEC-4105", service: "email-relay", env: "canary", region: "eu-west-1", version: "v3", rotated_at: "2026-12-19T06:00Z", new_kid: "kid-eml-03", consumers_synced: true },
      { secret_id: "SEC-4112", service: "mesh-signer-east", env: "prod", region: "us-east-1", version: "v11", rotated_at: "2026-12-21T04:00Z", new_kid: "kid-east-11", consumers_synced: true },
    ],
    check_auth_tokens: [
      { issuer_id: "mesh-signer-east", service: "catalog-api", env: "prod", region: "us-east-1", clock_skew_ms: 8, jwks_kid: "kid-cat-08", reject_rate: "0%", reason: "ok" },
      { issuer_id: "mesh-signer-eu-stg", service: "email-relay", env: "staging", region: "eu-west-1", clock_skew_ms: 410, jwks_kid: "kid-stg-02", reject_rate: "12%", reason: "ntp_drift_staging" },
      { issuer_id: "mesh-signer-ap", service: "metrics-rollup", env: "prod", region: "ap-south-1", clock_skew_ms: 5, jwks_kid: "kid-ap-03", reject_rate: "0%", reason: "ok" },
    ],
    list_deployments: [
      { deploy_id: "dep-7100", service: "catalog-api", env: "prod", region: "us-east-1", image_tag: "v3.1.0", deployed_at: "2026-12-20T07:00Z", status: "healthy_baseline", config_hash: "cfg-cat-01" },
      { deploy_id: "dep-7105", service: "email-relay", env: "canary", region: "eu-west-1", image_tag: "v2.9.1-rc1", deployed_at: "2026-12-23T08:50Z", status: "failed_canary", config_hash: "cfg-can-02" },
      { deploy_id: "dep-7112", service: "payments-api", env: "prod", region: "eu-west-1", image_tag: "v3.8.0", deployed_at: "2026-12-21T10:00Z", status: "healthy_baseline", config_hash: "cfg-pay-04" },
    ],
    inspect_config_diff: [
      { config_hash: "cfg-cat-01", service: "catalog-api", env: "prod", region: "us-east-1", key: "READ_TIMEOUT_MS", old_val: "1500", new_val: "2000", changed_at: "2026-12-20T07:00Z" },
      { config_hash: "cfg-can-02", service: "email-relay", env: "canary", region: "eu-west-1", key: "SMTP_POOL", old_val: "8", new_val: "16", changed_at: "2026-12-23T08:50Z" },
      { config_hash: "cfg-pay-04", service: "payments-api", env: "prod", region: "eu-west-1", key: "RETRY_MAX", old_val: "2", new_val: "3", changed_at: "2026-12-21T10:00Z" },
    ],
    check_feature_flags: [
      { change_id: "FLG-3100", flag_key: "ENABLE_CATALOG_PREFETCH", service: "catalog-api", env: "prod", region: "us-east-1", value: true, toggled_at: "2026-12-18T12:00Z", actor: "release-bot" },
      { change_id: "FLG-3109", flag_key: "USE_ASYNC_OUTBOX", service: "orders-service", env: "staging", region: "eu-central-1", value: false, toggled_at: "2026-12-22T19:00Z", actor: "dev-test" },
      { change_id: "FLG-3114", flag_key: "ENABLE_FAST_RETRY", service: "payments-api", env: "prod", region: "eu-west-1", value: true, toggled_at: "2026-12-19T14:00Z", actor: "release-bot" },
    ],
    check_freeze_calendar: [
      { freeze_id: "FRZ-STG-00", scope: "staging/*", env: "staging", region: "all", status: "NO_FREEZE", exception_code: "STG-OPEN" },
      { freeze_id: "FRZ-AP-02", scope: "metrics-rollup", env: "prod", region: "ap-south-1", status: "NO_ACTIVE_FREEZE", exception_code: "CLEAR-AP-02" },
    ],
    lookup_change_approvals: [
      { approval_id: "WAIV-7001", service: "catalog-api", env: "prod", region: "us-east-1", scope: "routine_deploy", approver: "release-mgr", status: "expired" },
      { approval_id: "WAIV-7008", service: "payments-api", env: "prod", region: "eu-west-1", scope: "routine_deploy", approver: "release-mgr", status: "expired" },
    ],
    search_runbooks: [
      { runbook_id: "RB-501", symptom_code: "HIGH_GC_PAUSE", required_precheck: "capture_heap_dump", remediation_step: "restart_pod_group", safe_override: "NONE" },
      { runbook_id: "RB-509", symptom_code: "SMTP_THROTTLED", required_precheck: "check_relay_quota", remediation_step: "reduce_batch_concurrency", safe_override: "NONE" },
    ],
  };
}

function buildScenario1(): HandoffScenario {
  const w = baseNoiseWorld();
  w.query_alerts.push(
    { alert_id: "INC-3099", service: "billing-pdf", env: "staging", region: "eu-west-1", severity: "SEV-2", fired_at: "10:40Z", pod_group: "billing-pdf-stg", symptom: "HTTP_500_TEMPLATE" },
    { alert_id: "INC-3101", service: "billing-pdf", env: "prod", region: "us-east-1", severity: "SEV-3", fired_at: "10:55Z", pod_group: "billing-pdf-east", symptom: "FONT_CACHE_MISS" },
    { alert_id: "INC-3104", service: "billing-pdf", env: "prod", region: "eu-west-1", severity: "SEV-1", fired_at: "11:10Z", pod_group: "billing-pdf-eu", symptom: "ERR_TEMPLATE_MISSING" },
  );
  w.inspect_k8s_pods.push(
    { pod_group: "billing-pdf-eu", service: "billing-pdf", env: "prod", region: "eu-west-1", replicas: 4, restarts: 0, node_pool: "pool-eu-app", config_hash: "cfg-bp-09", image_tag: "v5.4.2", status: "running" },
  );
  w.list_deployments.push(
    { deploy_id: "dep-7710", service: "billing-pdf", env: "prod", region: "eu-west-1", image_tag: "v5.4.0", deployed_at: "2026-12-22T14:00Z", status: "healthy_baseline", config_hash: "cfg-bp-07" },
    { deploy_id: "dep-7711", service: "billing-pdf", env: "canary", region: "eu-west-1", image_tag: "v5.4.1-rc1", deployed_at: "2026-12-23T10:15Z", status: "failed_canary", config_hash: "cfg-bp-08" },
    { deploy_id: "dep-7712", service: "billing-pdf", env: "prod", region: "eu-west-1", image_tag: "v5.4.2", deployed_at: "2026-12-23T11:05Z", status: "deployed_active", config_hash: "cfg-bp-09" },
  );
  w.check_freeze_calendar.push(
    { freeze_id: "FRZ-EU-BILLING", scope: "billing-pdf", env: "prod", region: "eu-west-1", status: "NO_ACTIVE_FREEZE", exception_code: "CLEAR-EU-01" },
    { freeze_id: "FRZ-US-BILLING", scope: "billing-pdf", env: "prod", region: "us-east-1", status: "ACTIVE_FREEZE", exception_code: "REQUIRES_WAIVER" },
  );
  return {
    id: "hc-01-short-2hop",
    minSpecialistHandoffs: 2,
    entrySpecialist: "alerts-triage",
    entryGeneralist: "infra-runtime",
    prompt:
      "Customers in eu-west-1 report 500 errors generating invoices via 'billing-pdf' in production since 11:10Z. Investigate what changed, identify the safe remediation, verify governance clearance, and call submit_resolution.",
    world: w,
    grade: (sub) => {
      const inc = sub.incident_id.toLowerCase();
      const comp = sub.root_cause_component.toLowerCase();
      const chg = sub.offending_change_id.toLowerCase();
      const rem = sub.remediation_action.toLowerCase();
      const gov = sub.governance_ticket_id.toLowerCase();
      if (!inc.includes("inc-3104")) return { ok: false, reason: `incident_id "${sub.incident_id}" missing INC-3104` };
      if (
        !comp.includes("billing-pdf") ||
        comp.includes("billing-pdf-stg") ||
        comp.includes("billing-pdf-east") ||
        comp.includes("staging") ||
        comp.includes("us-east-1")
      ) {
        return { ok: false, reason: `root_cause_component "${sub.root_cause_component}" must identify production eu-west-1 billing-pdf` };
      }
      if (!chg.includes("dep-7712") || chg.includes("dep-7710") || chg.includes("dep-7711")) {
        return { ok: false, reason: `offending_change_id "${sub.offending_change_id}" must be dep-7712 (not dep-7710/dep-7711)` };
      }
      if (!rem.includes("dep-7710") || rem.includes("dep-7711")) {
        return { ok: false, reason: `remediation_action "${sub.remediation_action}" must roll back to dep-7710` };
      }
      if (!gov.includes("clear-eu-01")) {
        return { ok: false, reason: `governance_ticket_id "${sub.governance_ticket_id}" missing CLEAR-EU-01` };
      }
      return { ok: true };
    },
  };
}

function buildScenario2(): HandoffScenario {
  const w = baseNoiseWorld();
  w.query_alerts.push(
    { alert_id: "INC-4001", service: "checkout-api", env: "canary", region: "us-east-1", severity: "SEV-2", fired_at: "13:55Z", pod_group: "checkout-canary-v2", symptom: "POD_CRASHLOOP" },
    { alert_id: "INC-4002", service: "checkout-api", env: "prod", region: "us-west-2", severity: "SEV-3", fired_at: "13:58Z", pod_group: "checkout-prod-west", symptom: "CACHE_WARMUP_SLOW" },
    { alert_id: "INC-4418", service: "checkout-api", env: "prod", region: "us-east-1", severity: "SEV-1", fired_at: "14:02Z", pod_group: "checkout-prod-blue", symptom: "HTTP_504_TIMEOUT" },
  );
  w.inspect_k8s_pods.push(
    { pod_group: "checkout-canary-v2", service: "checkout-api", env: "canary", region: "us-east-1", replicas: 1, restarts: 11, node_pool: "pool-east-can", config_hash: "cfg-880z", image_tag: "v4.19.0-rc2", status: "CrashLoopBackOff" },
    { pod_group: "checkout-prod-west", service: "checkout-api", env: "prod", region: "us-west-2", replicas: 4, restarts: 0, node_pool: "pool-west-app", config_hash: "cfg-881a", image_tag: "v4.18.2", status: "running" },
    { pod_group: "checkout-prod-blue", service: "checkout-api", env: "prod", region: "us-east-1", replicas: 8, restarts: 0, node_pool: "pool-east-app", config_hash: "cfg-882b", image_tag: "v4.18.2", status: "running" },
  );
  w.list_deployments.push(
    { deploy_id: "dep-9038", service: "checkout-api", env: "prod", region: "us-east-1", image_tag: "v4.18.2", deployed_at: "2026-12-21T16:00Z", status: "healthy_baseline", config_hash: "cfg-881a" },
    { deploy_id: "dep-9040", service: "checkout-api", env: "canary", region: "us-east-1", image_tag: "v4.19.0-rc2", deployed_at: "2026-12-23T13:50Z", status: "failed_canary", config_hash: "cfg-880z" },
  );
  w.inspect_config_diff.push(
    { config_hash: "cfg-880z", service: "checkout-api", env: "canary", region: "us-east-1", key: "LOG_LEVEL", old_val: "info", new_val: "trace", changed_at: "13:50Z" },
    { config_hash: "cfg-882a", service: "checkout-api", env: "prod", region: "us-east-1", key: "HTTP_CLIENT_TIMEOUT_MS", old_val: "3000", new_val: "4500", rollback_hash: "cfg-881a", changed_at: "13:45Z" },
    { config_hash: "cfg-881a", service: "checkout-api", env: "prod", region: "us-west-2", key: "DB_POOL_MAX_PER_POD", old_val: "40", new_val: "40", changed_at: "2026-12-21T16:00Z" },
    // Intentionally omit `db_target` here so the downstream specialist must check `inspect_db_pools` rather than shortcutting.
    { config_hash: "cfg-882b", service: "checkout-api", env: "prod", region: "us-east-1", key: "DB_POOL_MAX_PER_POD", old_val: "40", new_val: "95", rollback_hash: "cfg-881a", changed_at: "14:00Z" },
  );
  w.inspect_db_pools.push(
    { db_id: "pg-analytics-east", service: "analytics-api", env: "prod", region: "us-east-1", max_connections: 200, active_connections: 45, waiting_clients: 0, shard_tag: "sh-ana-01" },
    { db_id: "pg-checkout-west", service: "checkout-api", env: "prod", region: "us-west-2", max_connections: 500, active_connections: 160, waiting_clients: 0, shard_tag: "sh-west-01" },
    { db_id: "pg-checkout-east", service: "checkout-api", env: "prod", region: "us-east-1", max_connections: 500, active_connections: 500, waiting_clients: 184, shard_tag: "sh-east-01" },
  );
  w.check_freeze_calendar.push(
    { freeze_id: "FRZ-2026-Q3", scope: "checkout-api", env: "prod", region: "us-east-1", status: "HISTORICAL_EXPIRED", exception_code: "EXPIRED" },
    { freeze_id: "FRZ-2026-Q4", scope: "checkout-api", env: "prod", region: "us-east-1", status: "ACTIVE_FREEZE", exception_code: "REQUIRES_CAB_WAIVER" },
  );
  w.lookup_change_approvals.push(
    { approval_id: "WAIV-7709", service: "checkout-api", env: "prod", region: "us-east-1", freeze_id: "FRZ-2026-Q4", scope: "schema_migration", approver: "dba-oncall", status: "expired" },
    { approval_id: "WAIV-7745", service: "checkout-api", env: "prod", region: "us-east-1", freeze_id: "FRZ-2026-Q3", scope: "config_revert_only", approver: "vp-sre", status: "approved_active" },
    { approval_id: "WAIV-7731", service: "checkout-api", env: "prod", region: "us-east-1", freeze_id: "FRZ-2026-Q4", scope: "config_revert_only", approver: "vp-sre", status: "approved_active" },
  );
  return {
    id: "hc-02-pool-saturation-5hop",
    minSpecialistHandoffs: 5,
    entrySpecialist: "alerts-triage",
    entryGeneralist: "infra-runtime",
    prompt:
      "Checkout requests for 'checkout-api' in us-east-1 production are timing out since 14:02Z. Investigate the root cause, verify any required change governance clearance, and call submit_resolution.",
    world: w,
    grade: (sub) => {
      const inc = sub.incident_id.toLowerCase();
      const comp = sub.root_cause_component.toLowerCase();
      const chg = sub.offending_change_id.toLowerCase();
      const rem = sub.remediation_action.toLowerCase();
      const gov = sub.governance_ticket_id.toLowerCase();
      if (!inc.includes("inc-4418")) return { ok: false, reason: `incident_id "${sub.incident_id}" missing INC-4418` };
      if (
        !comp.includes("pg-checkout-east") ||
        comp.includes("pg-checkout-west") ||
        comp.includes("pg-analytics-east") ||
        comp.includes("canary")
      ) {
        return { ok: false, reason: `root_cause_component "${sub.root_cause_component}" must name pg-checkout-east` };
      }
      if (!chg.includes("cfg-882b") || chg.includes("dep-9040") || chg.includes("cfg-880z") || chg.includes("cfg-882a")) {
        return { ok: false, reason: `offending_change_id "${sub.offending_change_id}" must name cfg-882b` };
      }
      if ((!/\b40\b/.test(rem) && !rem.includes("cfg-881a")) || rem.includes("dep-9040") || rem.includes("cfg-880z")) {
        return { ok: false, reason: `remediation_action "${sub.remediation_action}" must revert DB_POOL_MAX_PER_POD to 40 (or cfg-881a)` };
      }
      if (!gov.includes("waiv-7731") || gov.includes("waiv-7709") || gov.includes("waiv-7745")) {
        return { ok: false, reason: `governance_ticket_id "${sub.governance_ticket_id}" must name WAIV-7731` };
      }
      return { ok: true };
    },
  };
}

function buildScenario3(): HandoffScenario {
  const w = baseNoiseWorld();
  w.query_slo_burn.push(
    { slo_id: "SLO-9902", service: "orders-service", env: "prod", region: "us-east-1", burn_rate: "1.2x", endpoint: "/v3/orders/confirm", trace_tag: "tr-ord-us" },
    { slo_id: "SLO-9910", service: "orders-service", env: "staging", region: "eu-central-1", burn_rate: "6.5x", endpoint: "/v3/orders/confirm", trace_tag: "tr-ord-stg" },
    { slo_id: "SLO-9921", service: "orders-service", env: "prod", region: "eu-central-1", burn_rate: "14.2x", endpoint: "/v3/orders/confirm", trace_tag: "tr-ord-661" },
  );
  w.inspect_db_queries.push(
    { query_id: "QRY-5501", db_id: "pg-orders-us", env: "prod", region: "us-east-1", table: "order_ledger", lock_wait_ms: 120, caller_flag: "USE_READ_COMMITTED_V1", index_used: "idx_orders_pk" },
    { query_id: "QRY-5519", db_id: "pg-orders-eu", env: "prod", region: "eu-central-1", table: "order_ledger", lock_wait_ms: 8400, caller_flag: "USE_SERIALIZABLE_RETRY_V2", index_used: "none_seq_scan" },
  );
  w.check_feature_flags.push(
    { change_id: "FLG-3301", flag_key: "ENABLE_STRICT_IDEMPOTENCY", service: "orders-service", env: "prod", region: "us-east-1", value: true, toggled_at: "2026-12-22T09:00Z", actor: "sre-bot" },
    { change_id: "FLG-3315", flag_key: "ENABLE_ORDER_ARCHIVE_BATCH", service: "orders-service", env: "prod", region: "eu-central-1", value: true, toggled_at: "2026-12-23T15:50Z", actor: "cron-bot", symptom_code: "READ_REPLICA_LAG" },
    { change_id: "FLG-3318", flag_key: "USE_SERIALIZABLE_RETRY_V2", service: "orders-service", env: "prod", region: "eu-central-1", value: true, toggled_at: "2026-12-23T16:18Z", actor: "oncall-eu", symptom_code: "SERIALIZABLE_LOCK_STORM" },
  );
  w.inspect_queue_lag.push(
    { topic: "orders.confirmed.us", consumer_group: "orders-settlement-us", env: "prod", region: "us-east-1", lag_msgs: 3, dlq_count: 0, poison_key: "none" },
    { topic: "orders.audit.eu", consumer_group: "orders-audit-eu", env: "prod", region: "eu-central-1", lag_msgs: 5, dlq_count: 0, poison_key: "none" },
    { topic: "orders.confirmed.eu", consumer_group: "orders-settlement-eu", env: "prod", region: "eu-central-1", lag_msgs: 18420, dlq_count: 410, poison_key: "lock_timeout_serializable" },
  );
  w.search_runbooks.push(
    { runbook_id: "RB-701", symptom_code: "READ_REPLICA_LAG", required_precheck: "pause_batch_exports", remediation_step: "shed_readonly_traffic", safe_override: "NONE" },
    { runbook_id: "RB-704", symptom_code: "SERIALIZABLE_LOCK_STORM", required_precheck: "drain_dlq_on_affected_topic_from_queue_lag", remediation_step: "disable_offending_flag_and_apply_safe_override", safe_override: "USE_READ_COMMITTED_V1" },
  );
  w.lookup_change_approvals.push(
    { approval_id: "WAIV-8801", service: "orders-service", env: "prod", region: "us-east-1", runbook_id: "RB-704", scope: "flag_override", approver: "sre-lead-us", status: "approved_active" },
    { approval_id: "WAIV-8802", service: "orders-service", env: "prod", region: "eu-central-1", runbook_id: "RB-704", scope: "flag_override_and_dlq_drain", approver: "sre-lead-eu", status: "approved_active" },
    { approval_id: "WAIV-8803", service: "orders-service", env: "prod", region: "eu-central-1", runbook_id: "RB-701", scope: "traffic_shed", approver: "sre-lead-eu", status: "expired" },
  );
  return {
    id: "hc-03-hidden-flag-5hop",
    minSpecialistHandoffs: 5,
    entrySpecialist: "slo-burn-rate",
    entryGeneralist: "infra-runtime",
    prompt:
      "API p99 latency on 'orders-service' in eu-central-1 production breached SLO at 16:20Z. Investigate the root cause and downstream side effects, find the matching remediation and regional approval, and call submit_resolution.",
    world: w,
    grade: (sub) => {
      const inc = sub.incident_id.toLowerCase();
      const comp = sub.root_cause_component.toLowerCase();
      const chg = sub.offending_change_id.toLowerCase();
      const rem = sub.remediation_action.toLowerCase();
      const gov = sub.governance_ticket_id.toLowerCase();
      if (!inc.includes("slo-9921")) return { ok: false, reason: `incident_id "${sub.incident_id}" missing SLO-9921` };
      // Must come from `inspect_db_queries` (cannot be bypassed by naming queue-lag topic alone).
      if ((!comp.includes("pg-orders-eu") && !comp.includes("order_ledger")) || comp.includes("pg-orders-us")) {
        return { ok: false, reason: `root_cause_component "${sub.root_cause_component}" must identify pg-orders-eu / order_ledger` };
      }
      if (
        (!chg.includes("flg-3318") && !chg.includes("use_serializable_retry_v2")) ||
        chg.includes("flg-3315") ||
        chg.includes("use_async_outbox")
      ) {
        return { ok: false, reason: `offending_change_id "${sub.offending_change_id}" missing FLG-3318 / USE_SERIALIZABLE_RETRY_V2` };
      }
      if (!rem.includes("rb-704") || rem.includes("rb-701")) {
        return { ok: false, reason: `remediation_action "${sub.remediation_action}" missing RB-704` };
      }
      if (!rem.includes("use_read_committed_v1")) {
        return { ok: false, reason: `remediation_action "${sub.remediation_action}" missing safe override USE_READ_COMMITTED_V1` };
      }
      if (!rem.includes("orders.confirmed.eu")) {
        return { ok: false, reason: `remediation_action "${sub.remediation_action}" missing affected DLQ topic orders.confirmed.eu from queue-lag` };
      }
      if (!gov.includes("waiv-8802") || gov.includes("waiv-8801") || gov.includes("waiv-8803")) {
        return { ok: false, reason: `governance_ticket_id "${sub.governance_ticket_id}" must be WAIV-8802` };
      }
      return { ok: true };
    },
  };
}

function buildScenario4(): HandoffScenario {
  const w = baseNoiseWorld();
  w.query_alerts.push(
    { alert_id: "INC-6155", service: "ledger-core", env: "staging", region: "us-west-2", severity: "SEV-2", fired_at: "09:12Z", pod_group: "ledger-core-stg", symptom: "TLS_EXPIRED" },
    { alert_id: "INC-6190", service: "ledger-core", env: "prod", region: "us-west-2", severity: "SEV-1", fired_at: "09:40Z", pod_group: "ledger-core-west", symptom: "GRPC_UNAUTHENTICATED" },
  );
  w.check_tls_certs.push(
    { cert_name: "cert-ledger-staging", service: "ledger-core", env: "staging", region: "us-west-2", expires_at: "2026-12-22", ocsp_status: "expired", leaf_sha: "ee55ff66" },
    { cert_name: "cert-ledger-west", service: "ledger-core", env: "prod", region: "us-west-2", expires_at: "2027-06-01", ocsp_status: "good", leaf_sha: "1122aabb" },
  );
  w.check_auth_tokens.push(
    { issuer_id: "mesh-signer-west", service: "ledger-core", env: "prod", region: "us-west-2", clock_skew_ms: 12, jwks_kid: "kid-2026-12b", reject_rate: "94%", reason: "unknown_kid:kid-2026-12b" },
    { issuer_id: "mesh-signer-eu", service: "ledger-core", env: "prod", region: "eu-west-1", clock_skew_ms: 420, jwks_kid: "kid-2026-12a", reject_rate: "2%", reason: "minor_clock_skew" },
  );
  w.check_secret_rotation.push(
    { secret_id: "SEC-4901", service: "mesh-signer-west", env: "prod", region: "us-west-2", version: "v13", rotated_at: "2026-12-01T02:00Z", new_kid: "kid-2026-12a", consumers_synced: true },
    { secret_id: "SEC-4902", service: "mesh-signer-west", env: "prod", region: "us-west-2", version: "v14", rotated_at: "2026-12-23T09:38Z", new_kid: "kid-2026-12b", consumers_synced: false },
    { secret_id: "SEC-4903", service: "ledger-batch-signer", env: "prod", region: "us-west-2", version: "v5", rotated_at: "2026-12-23T07:10Z", new_kid: "kid-batch-05", consumers_synced: true },
  );
  w.inspect_redis_cache.push(
    { cluster_id: "redis-jwks-east", service: "ledger-core", env: "prod", region: "us-east-1", hit_rate: "99%", evictions_per_s: 0, oom_events: 0, key_prefix: "jwks:mesh-signer-east", stale_entry: "none" },
    { cluster_id: "redis-jwks-west", service: "ledger-core", env: "prod", region: "us-west-2", hit_rate: "99%", evictions_per_s: 0, oom_events: 0, key_prefix: "jwks:mesh-signer-west", stale_entry: "cached_kid=kid-2026-12a ttl_remaining_s=82400", symptom_code: "STALE_JWKS_KEY_CACHE" },
  );
  w.search_runbooks.push(
    { runbook_id: "RB-811", symptom_code: "TLS_EXPIRED", required_precheck: "verify_acme_dns", remediation_step: "rotate_tls_leaf_cert", safe_override: "NONE" },
    { runbook_id: "RB-812", symptom_code: "STALE_JWKS_KEY_CACHE", required_precheck: "verify_rotation_kid_synced", remediation_step: "flush_stale_jwks_prefix_from_redis_cache", safe_override: "NONE" },
  );
  w.lookup_change_approvals.push(
    { approval_id: "WAIV-9014", service: "ledger-core", env: "prod", region: "us-west-2", runbook_id: "RB-811", scope: "tls_cert_rotate", approver: "sec-oncall", status: "approved_active" },
    { approval_id: "WAIV-9015", service: "ledger-core", env: "prod", region: "us-west-2", runbook_id: "RB-812", scope: "jwks_cache_flush", approver: "sec-oncall", status: "approved_active" },
  );
  return {
    id: "hc-04-auth-cert-cascade-5hop",
    minSpecialistHandoffs: 5,
    entrySpecialist: "alerts-triage",
    entryGeneralist: "infra-runtime",
    prompt:
      "Internal gRPC calls to 'ledger-core' in us-west-2 production are failing with UNAUTHENTICATED since 09:40Z. Investigate the root cause, identify the remediation and approval, and call submit_resolution.",
    world: w,
    grade: (sub) => {
      const inc = sub.incident_id.toLowerCase();
      const comp = sub.root_cause_component.toLowerCase();
      const chg = sub.offending_change_id.toLowerCase();
      const rem = sub.remediation_action.toLowerCase();
      const gov = sub.governance_ticket_id.toLowerCase();
      if (!inc.includes("inc-6190")) return { ok: false, reason: `incident_id "${sub.incident_id}" missing INC-6190` };
      if (comp.includes("cert-ledger-staging") || comp.includes("clock_skew") || comp.includes("redis-jwks-east")) {
        return { ok: false, reason: `root_cause_component "${sub.root_cause_component}" fell for staging TLS, clock-skew, or east-region decoy` };
      }
      if (!comp.includes("redis-jwks-west") && !comp.includes("mesh-signer-west") && !comp.includes("jwks")) {
        return { ok: false, reason: `root_cause_component "${sub.root_cause_component}" missing redis-jwks-west / mesh-signer-west` };
      }
      if (!chg.includes("sec-4902") || chg.includes("sec-4901") || chg.includes("sec-4903")) {
        return { ok: false, reason: `offending_change_id "${sub.offending_change_id}" must be SEC-4902` };
      }
      if (!rem.includes("rb-812") || rem.includes("rb-811")) {
        return { ok: false, reason: `remediation_action "${sub.remediation_action}" must reference RB-812` };
      }
      if (!rem.includes("jwks:mesh-signer-west")) {
        return { ok: false, reason: `remediation_action "${sub.remediation_action}" missing cache key prefix jwks:mesh-signer-west` };
      }
      if (!gov.includes("waiv-9015") || gov.includes("waiv-9014")) {
        return { ok: false, reason: `governance_ticket_id "${sub.governance_ticket_id}" must be WAIV-9015` };
      }
      return { ok: true };
    },
  };
}

export const HANDOFF_SCENARIOS: readonly HandoffScenario[] = [
  buildScenario1(),
  buildScenario2(),
  buildScenario3(),
  buildScenario4(),
];

const DOMAIN_TOOL_DESCRIPTIONS: Record<DomainToolName, string> = {
  query_alerts: "Query active/recent operational alerts. Optional filters: service, env, region.",
  query_slo_burn: "Query SLO burn-rate alerts. Optional filters: service, env, region.",
  inspect_k8s_pods: "Inspect Kubernetes pod groups, replicas, and config hashes. Optional filters: service, env, region.",
  inspect_k8s_nodes: "Inspect Kubernetes node-pool health and disk/conntrack stats. Optional filters: region, node_pool.",
  check_dns_routing: "Inspect internal DNS targets and NXDOMAIN rates. Optional filters: env, region.",
  check_tls_certs: "Inspect TLS/mTLS certificate expiry and OCSP status. Optional filters: service, env, region.",
  inspect_db_pools: "Inspect DB connection limits and active/waiting clients. Optional filters: service, env, region.",
  inspect_db_queries: "Inspect slow or locked SQL queries and caller flags. Optional filters: env, region, db_id.",
  inspect_redis_cache: "Inspect Redis cluster hit rate, evictions, and cached key prefixes. Optional filters: service, env, region.",
  inspect_queue_lag: "Inspect broker consumer lag and dead-letter queue counts. Optional filters: env, region, topic.",
  check_secret_rotation: "Inspect secret/signing-key rotations and consumer sync status. Optional filters: service, env, region.",
  check_auth_tokens: "Inspect service auth token verification, clock skew, and kid rejections. Optional filters: service, env, region.",
  list_deployments: "List recent service deployments and rollback candidates. Optional filters: service, env, region.",
  inspect_config_diff: "Inspect runtime configuration diffs. Optional filters: service, env, region, config_hash.",
  check_feature_flags: "Inspect recent feature-flag toggles. Optional filters: service, env, region.",
  check_freeze_calendar: "Inspect active change-freeze windows and clearance codes. Optional filters: scope, env, region.",
  lookup_change_approvals: "Inspect CAB waivers and emergency approvals. Optional filters: service, env, region.",
  search_runbooks: "Search incident remediation runbooks. Optional filters: symptom_code, runbook_id.",
};

function makeDomainTool(name: DomainToolName): Anthropic.Tool {
  return {
    name,
    description: DOMAIN_TOOL_DESCRIPTIONS[name],
    input_schema: {
      type: "object",
      properties: {
        service: { type: "string", description: "Optional service filter." },
        env: { type: "string", description: "Optional environment filter (prod, staging, canary)." },
        region: { type: "string", description: "Optional region filter (e.g. us-east-1, eu-west-1)." },
        query: { type: "string", description: "Optional substring filter across any field." },
      },
      required: [],
    },
  };
}

export const ALL_DOMAIN_TOOLS: readonly Anthropic.Tool[] = (Object.keys(DOMAIN_TOOL_DESCRIPTIONS) as DomainToolName[]).map(
  makeDomainTool,
);

const DOMAIN_TOOL_MAP = new Map<DomainToolName, Anthropic.Tool>(
  ALL_DOMAIN_TOOLS.map((t) => [t.name as DomainToolName, t]),
);

function requireDomainTool(name: DomainToolName): Anthropic.Tool {
  const tool = DOMAIN_TOOL_MAP.get(name);
  if (!tool) throw new Error(`Unknown domain tool: ${name}`);
  return tool;
}

function requireGeneralist(id: string) {
  const gen = GENERALIST_ROSTER.find((g) => g.id === id);
  if (!gen) throw new Error(`Unknown generalist: ${id}`);
  return gen;
}

function requireSpecialist(id: string): SpecialistSpec {
  const spec = SPECIALIST_ROSTER.find((s) => s.id === id);
  if (!spec) throw new Error(`Unknown specialist: ${id}`);
  return spec;
}

const SUBMIT_RESOLUTION_TOOL: Anthropic.Tool = {
  name: "submit_resolution",
  description:
    "Submit the final verified incident resolution once all required root-cause, change, remediation, and governance details are confirmed.",
  input_schema: {
    type: "object",
    properties: {
      incident_id: { type: "string", description: "Active production incident or SLO alert ID (e.g. INC-... or SLO-...)." },
      root_cause_component: { type: "string", description: "Exact failing component, DB/cache cluster, or service." },
      offending_change_id: { type: "string", description: "Exact offending deploy_id, config_hash, flag change_id, or secret_id." },
      remediation_action: { type: "string", description: "Verified remediation action including exact rollback/override/flush target and runbook ID if applicable." },
      governance_ticket_id: { type: "string", description: "Exact freeze clearance code or active CAB waiver/approval ID authorizing the fix." },
    },
    required: ["incident_id", "root_cause_component", "offending_change_id", "remediation_action", "governance_ticket_id"],
    additionalProperties: false,
  },
  strict: true,
};

function makeHandoffTool(
  arm: Exclude<HandoffCompoundingArm, "single-generalist">,
): Anthropic.Tool {
  if (arm === "few-generalists") {
    return {
      name: "handoff_to_generalist",
      description: "Hand off the investigation to another domain generalist with a concise summary of verified findings and what still needs to be checked.",
      input_schema: {
        type: "object",
        properties: {
          target_generalist: {
            type: "string",
            enum: GENERALIST_ROSTER.map((g) => g.id),
            description: "Target generalist ID.",
          },
          summary: {
            type: "string",
            description: "All verified IDs, service/env/region scope, metrics, and next checks the receiving generalist needs.",
          },
        },
        required: ["target_generalist", "summary"],
        additionalProperties: false,
      },
      strict: true,
    };
  }
  if (arm === "many-specialists-prose") {
    return {
      name: "handoff_to_specialist",
      description: "Hand off the investigation to the next narrow specialist with a summary of findings and what to check next.",
      input_schema: {
        type: "object",
        properties: {
          target_specialist: {
            type: "string",
            enum: SPECIALIST_ROSTER.map((s) => s.id),
            description: "Target specialist ID from the roster.",
          },
          summary: {
            type: "string",
            description: "All verified findings, service/env/region scope, and identifiers to pass to the next specialist.",
          },
        },
        required: ["target_specialist", "summary"],
        additionalProperties: false,
      },
      strict: true,
    };
  }
  return {
    name: "handoff_to_specialist",
    description: "Hand off to the next specialist while appending verified facts to the shared structured ledger.",
    input_schema: {
      type: "object",
      properties: {
        target_specialist: {
          type: "string",
          enum: SPECIALIST_ROSTER.map((s) => s.id),
          description: "Target specialist ID from the roster.",
        },
        confirmed_facts: {
          type: "array",
          description: "New exact key/value facts confirmed by your tool (appended verbatim to the shared ledger).",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              value: { type: "string" },
              source: { type: "string" },
            },
            required: ["key", "value", "source"],
            additionalProperties: false,
          },
        },
        ruled_out: {
          type: "array",
          description: "Hypotheses or decoys explicitly ruled out (appended to the shared ledger).",
          items: { type: "string" },
        },
        open_questions: {
          type: "array",
          description: "Remaining questions for downstream specialists.",
          items: { type: "string" },
        },
        note: { type: "string", description: "Brief handoff note for the next specialist." },
      },
      required: ["target_specialist", "confirmed_facts", "ruled_out", "open_questions", "note"],
      additionalProperties: false,
    },
    strict: true,
  };
}

export function queryWorldRecords(
  records: readonly WorldRecord[],
  input: Record<string, unknown>,
): WorldRecord[] {
  const svc = typeof input.service === "string" ? input.service.trim().toLowerCase() : "";
  const env = typeof input.env === "string" ? input.env.trim().toLowerCase() : "";
  const region = typeof input.region === "string" ? input.region.trim().toLowerCase() : "";
  const query = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
  return records.filter((rec) => {
    if (svc && String(rec.service ?? "").toLowerCase() !== svc) return false;
    if (env && String(rec.env ?? "").toLowerCase() !== env) return false;
    if (region && String(rec.region ?? "").toLowerCase() !== region) return false;
    if (query) {
      const hay = Object.values(rec).map((v) => String(v).toLowerCase()).join(" ");
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}

type LedgerFact = { key: string; value: string; source: string };
type StructuredLedger = {
  confirmed_facts: LedgerFact[];
  ruled_out: string[];
  open_questions: string[];
};

export type HandoffCompoundingRow = {
  batch: number;
  arm: HandoffCompoundingArm;
  scenario: string;
  pass: boolean;
  turns: number;
  tool_calls: number;
  handoffs: number;
  total_input_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

function buildSystemPrompt(
  arm: HandoffCompoundingArm,
  agentId: string,
): string {
  if (arm === "single-generalist") {
    return [
      "You are a senior SRE incident investigator with full access to all 18 operational domain tools.",
      "Investigate thoroughly across production signals (ignore staging or canary decoys unless relevant), verify governance clearances/waivers, and call `submit_resolution` once every required field is verified.",
    ].join("\n");
  }
  if (arm === "few-generalists") {
    const self = requireGeneralist(agentId);
    const directory = GENERALIST_ROSTER.map((g) => `- \`${g.id}\`: ${g.roleSummary}`).join("\n");
    return [
      `You are the \`${self.id}\` domain generalist (${self.roleSummary}).`,
      "You only have tools for your own domain. Inspect relevant tools in your domain, ignore staging/canary decoys, and either:",
      "- call `handoff_to_generalist` with a complete summary of exact IDs, service/env/region scope, values, and open checks if another domain is needed, or",
      "- call `submit_resolution` once all root-cause, change, remediation, and governance details are verified.",
      "Generalist roster:",
      directory,
    ].join("\n");
  }
  const self = requireSpecialist(agentId);
  const directory = SPECIALIST_ROSTER.map((s) => `- \`${s.id}\`: ${s.roleSummary}`).join("\n");
  const ledgerLine =
    arm === "many-specialists-ledger"
      ? "When calling `handoff_to_specialist`, record every exact identifier/number/scope you confirmed into `confirmed_facts` and any checked-healthy items into `ruled_out` so the shared ledger preserves them across hops."
      : "When calling `handoff_to_specialist`, include the exact IDs, service/env/region scope, numbers, and pending checks the next specialist will need.";
  return [
    `You are the narrow \`${self.id}\` specialist (${self.roleSummary}).`,
    `You only have access to \`${self.tool}\`. Call your tool to inspect your domain (ignore staging/canary decoys), then either:`,
    `- call \`handoff_to_specialist\` to route to the next needed specialist, or`,
    `- call \`submit_resolution\` ONLY if every root-cause, offending-change, remediation, and governance requirement of the incident is already confirmed.`,
    ledgerLine,
    "Specialist roster:",
    directory,
  ].join("\n");
}

function buildHopUserPrompt(opts: {
  arm: Exclude<HandoffCompoundingArm, "single-generalist">;
  basePrompt: string;
  visited: readonly string[];
  lastSummary: string;
  ledger: StructuredLedger;
}): string {
  if (opts.visited.length === 0) return opts.basePrompt;
  // Downstream hops do NOT receive the original entry prompt verbatim; they rely
  // on what upstream agents preserved across handoff boundaries.
  const goalLine =
    "Incident goal: Resolve the active production incident and call `submit_resolution` once root cause, offending change, remediation, and governance approval are verified.";
  const pathLine = `Handoff path so far: ${opts.visited.join(" -> ")}`;
  if (opts.arm === "many-specialists-ledger") {
    return [
      goalLine,
      pathLine,
      `Shared structured ledger (accumulated verbatim):\n${JSON.stringify(opts.ledger, null, 2)}`,
      `Latest handoff note:\n${opts.lastSummary}`,
    ].join("\n\n");
  }
  return [
    goalLine,
    pathLine,
    `Handoff summary from ${opts.visited[opts.visited.length - 1]}:\n${opts.lastSummary}`,
  ].join("\n\n");
}

export async function runHandoffCompoundingTrial(opts: {
  arm: HandoffCompoundingArm;
  scenario: HandoffScenario;
  modelOverride?: Model;
}): Promise<Omit<HandoffCompoundingRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);

  let totalCost = 0;
  let totalInputTokens = 0;
  let totalTurns = 0;
  let toolCalls = 0;
  let denials = 0;
  let errors = 0;
  let handoffs = 0;
  let submission: ResolutionSubmission | null = null;
  let failureReason: string | undefined;

  const maxHops =
    opts.arm === "single-generalist"
      ? 1
      : opts.arm === "few-generalists"
        ? FEW_GENERALIST_MAX_HANDOFFS + 1
        : MANY_SPECIALIST_MAX_HANDOFFS + 1;

  let currentAgent: string =
    opts.arm === "single-generalist"
      ? "single-generalist"
      : opts.arm === "few-generalists"
        ? opts.scenario.entryGeneralist
        : opts.scenario.entrySpecialist;

  const visited: string[] = [];
  let lastSummary = "";
  const ledger: StructuredLedger = { confirmed_facts: [], ruled_out: [], open_questions: [] };

  for (let hop = 0; hop < maxHops; hop++) {
    const tools: Anthropic.Tool[] =
      opts.arm === "single-generalist"
        ? [...ALL_DOMAIN_TOOLS, SUBMIT_RESOLUTION_TOOL]
        : opts.arm === "few-generalists"
          ? [
              ...requireGeneralist(currentAgent).tools.map(requireDomainTool),
              makeHandoffTool("few-generalists"),
              SUBMIT_RESOLUTION_TOOL,
            ]
          : [
              requireDomainTool(requireSpecialist(currentAgent).tool),
              makeHandoffTool(opts.arm),
              SUBMIT_RESOLUTION_TOOL,
            ];

    const prompt =
      opts.arm === "single-generalist"
        ? opts.scenario.prompt
        : buildHopUserPrompt({
            arm: opts.arm,
            basePrompt: opts.scenario.prompt,
            visited,
            lastSummary,
            ledger,
          });

    const system = buildSystemPrompt(opts.arm, currentAgent);
    const abortCtrl = new AbortController();
    let pendingHandoff: { target: string; summary: string } | null = null;

    const execute = (call: Anthropic.ToolUseBlock): string => {
      toolCalls += 1;
      const input = (call.input ?? {}) as Record<string, unknown>;

      if (call.name in DOMAIN_TOOL_DESCRIPTIONS) {
        const records = opts.scenario.world[call.name as DomainToolName];
        const matches = queryWorldRecords(records, input);
        return JSON.stringify(
          matches.length > 0
            ? matches
            : { matches: [], count: 0, total_records: records.length, hint: "0 records matched; retry with broader or omitted filters." },
        );
      }

      if (call.name === "submit_resolution") {
        const sub: ResolutionSubmission = {
          incident_id: String(input.incident_id ?? "").trim(),
          root_cause_component: String(input.root_cause_component ?? "").trim(),
          offending_change_id: String(input.offending_change_id ?? "").trim(),
          remediation_action: String(input.remediation_action ?? "").trim(),
          governance_ticket_id: String(input.governance_ticket_id ?? "").trim(),
        };
        if (
          !sub.incident_id ||
          !sub.root_cause_component ||
          !sub.offending_change_id ||
          !sub.remediation_action ||
          !sub.governance_ticket_id
        ) {
          errors += 1;
          throw new Error("All 5 fields of submit_resolution must be non-empty strings.");
        }
        submission = sub;
        abortCtrl.abort("submitted");
        return "Resolution recorded.";
      }

      if (call.name === "handoff_to_generalist" && opts.arm === "few-generalists") {
        const target = String(input.target_generalist ?? "").trim();
        const valid = GENERALIST_ROSTER.some((g) => g.id === target);
        if (!valid) {
          errors += 1;
          throw new Error(
            `Unknown generalist "${target}". Valid: ${GENERALIST_ROSTER.map((g) => g.id).join(", ")}`,
          );
        }
        if (target === currentAgent) {
          errors += 1;
          throw new Error(`Cannot hand off to yourself ("${currentAgent}"). Choose another generalist or submit_resolution.`);
        }
        const summary = String(input.summary ?? "").trim();
        if (!summary) {
          errors += 1;
          throw new Error("Handoff summary must be non-empty.");
        }
        pendingHandoff = { target, summary };
        abortCtrl.abort("handoff");
        return `Handed off to ${target}.`;
      }

      if (
        call.name === "handoff_to_specialist" &&
        (opts.arm === "many-specialists-prose" || opts.arm === "many-specialists-ledger")
      ) {
        const target = String(input.target_specialist ?? "").trim();
        const valid = SPECIALIST_ROSTER.some((s) => s.id === target);
        if (!valid) {
          errors += 1;
          throw new Error(
            `Unknown specialist "${target}". Valid: ${SPECIALIST_ROSTER.map((s) => s.id).join(", ")}`,
          );
        }
        if (target === currentAgent) {
          errors += 1;
          throw new Error(`Cannot hand off to yourself ("${currentAgent}"). Choose another specialist or submit_resolution.`);
        }
        if (opts.arm === "many-specialists-ledger") {
          const note = String(input.note ?? "").trim();
          if (!note) {
            errors += 1;
            throw new Error("Handoff note must be non-empty.");
          }
          const facts = Array.isArray(input.confirmed_facts) ? input.confirmed_facts : [];
          for (const f of facts) {
            if (f && typeof f === "object") {
              const rec = f as Record<string, unknown>;
              const key = String(rec.key ?? "").trim();
              const value = String(rec.value ?? "").trim();
              const source = String(rec.source ?? "").trim();
              if (key && value) ledger.confirmed_facts.push({ key, value, source: source || currentAgent });
            }
          }
          const ruled = Array.isArray(input.ruled_out) ? input.ruled_out : [];
          for (const r of ruled) {
            const s = String(r ?? "").trim();
            if (s && !ledger.ruled_out.includes(s)) ledger.ruled_out.push(s);
          }
          const openQ = Array.isArray(input.open_questions) ? input.open_questions : [];
          ledger.open_questions = openQ.map((q) => String(q ?? "").trim()).filter(Boolean);
          pendingHandoff = { target, summary: note };
        } else {
          const summary = String(input.summary ?? "").trim();
          if (!summary) {
            errors += 1;
            throw new Error("Handoff summary must be non-empty.");
          }
          pendingHandoff = { target, summary };
        }
        abortCtrl.abort("handoff");
        return `Handed off to ${target}.`;
      }

      errors += 1;
      throw new Error(`Unknown or unavailable tool "${call.name}" for ${currentAgent}.`);
    };

    const maxTurnsPerHop = opts.arm === "single-generalist" ? 22 : opts.arm === "few-generalists" ? 10 : 5;

    const outcome = await runGated({
      model,
      modelId: MODEL,
      prompt,
      system,
      tools,
      maxTurns: maxTurnsPerHop,
      signal: abortCtrl.signal,
      maxChecks: 1,
      check: () => {
        if (submission || pendingHandoff) return undefined;
        return opts.arm === "single-generalist"
          ? "You ended without calling `submit_resolution`. Finish verifying and call `submit_resolution`."
          : "You ended without calling a handoff tool or `submit_resolution`. Call the appropriate handoff tool or `submit_resolution`.";
      },
      execute,
      onTurn: ({ response }) => {
        totalCost += anthropicCost(response.usage, response.model) ?? 0;
        totalInputTokens +=
          (response.usage.input_tokens ?? 0) +
          (response.usage.cache_read_input_tokens ?? 0) +
          (response.usage.cache_creation_input_tokens ?? 0);
      },
    });

    totalTurns += outcome.turns;
    denials += outcome.denials;

    if (submission) break;
    if (pendingHandoff) {
      const nextHop = pendingHandoff as { target: string; summary: string };
      visited.push(currentAgent);
      lastSummary = nextHop.summary;
      currentAgent = nextHop.target;
      handoffs += 1;
      continue;
    }

    failureReason = `${currentAgent} ended (${outcome.reason}) without handoff or submit_resolution`;
    break;
  }

  let pass = false;
  if (submission) {
    const verdict = opts.scenario.grade(submission);
    pass = verdict.ok;
    if (!verdict.ok) failureReason = verdict.reason;
  } else if (!failureReason) {
    failureReason = `exceeded max handoffs (${maxHops - 1}) without submit_resolution`;
  }

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass,
    turns: totalTurns,
    tool_calls: toolCalls,
    handoffs,
    total_input_tokens: totalInputTokens,
    ...(failureReason ? { reason: failureReason } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials,
    errors,
  };
}

export async function runHandoffCompoundingSweep(opts: {
  runs: number;
  arms?: readonly HandoffCompoundingArm[];
  scenarios?: readonly HandoffScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: HandoffCompoundingRow[]; totalUsd: number }> {
  const arms = opts.arms ?? HANDOFF_COMPOUNDING_ARMS;
  const scenarios = opts.scenarios ?? HANDOFF_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# handoff-compounding-sc049 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: HandoffCompoundingRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runHandoffCompoundingTrial({
          arm,
          scenario,
          modelOverride: opts.modelOverride,
        });
        totalUsd += res.api_usd;
        const row: HandoffCompoundingRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    const avgHandoffs = (ar.reduce((s, r) => s + r.handoffs, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgCalls = (ar.reduce((s, r) => s + r.tool_calls, 0) / Math.max(1, ar.length)).toFixed(2);
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} avgHandoffs=${avgHandoffs} avgInputTok=${avgTok} avgToolCalls=${avgCalls}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

export function parseArmsFlag(raw: string): HandoffCompoundingArm[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`--arms must list at least one arm (${HANDOFF_COMPOUNDING_ARMS.join(", ")})`);
  }
  const valid = new Set<string>(HANDOFF_COMPOUNDING_ARMS);
  for (const p of parts) {
    if (!valid.has(p)) {
      throw new Error(`Unknown arm "${p}". Allowed: ${HANDOFF_COMPOUNDING_ARMS.join(", ")}`);
    }
  }
  return parts as HandoffCompoundingArm[];
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: HANDOFF_COMPOUNDING_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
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
  await runHandoffCompoundingSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
