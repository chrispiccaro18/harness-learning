// Comparison sweep for `sc-076` (Anthropic "Writing effective tools for agents":
// consolidating multi-step APIs into workflow tools, resolving opaque UUIDs to
// semantic/0-indexed IDs, and exposing a `concise`/`detailed` `response_format`
// cut tokens ~3x and retrieval errors; prefix vs. suffix namespacing varies by model).
//
// Arms (interleaved on `claude-haiku-5-5` across 4 multi-turn NexusOps scenarios):
//   - `raw-crud-uuid` (control): 13 granular REST-style tools across 5 services
//     (`dir`, `asana`, `slack`, `audit`, `docs`) with working query/page filters,
//     informative 404 errors, opaque UUIDv4 identifiers, and full REST payloads.
//   - `semantic-concise-crud` (ablation): same 13 granular REST-style tools,
//     but opaque UUIDs are resolved to semantic/0-indexed IDs (`task-0`, `user-4`,
//     `elena.vance`) and every tool exposes `response_format: "concise" | "detailed"`
//     (defaulting to `"concise"`).
//   - `workflow-prefix` (`sc-076` treatment): 10 consolidated workflow tools
//     using `<service>_<action>` prefix namespacing, semantic/0-indexed IDs,
//     and `response_format: "concise" | "detailed"`.
//   - `workflow-suffix` (`sc-076` namespacing variant): identical 10 consolidated
//     workflow tools, schemas, and handlers, using `<action>_<service>` suffix
//     namespacing (`search_tasks_asana`, `get_task_bundle_asana`, etc.).
//
// Usage:
//   ./run scripts/sweeps/compare-tool-ergonomics.ts --runs 5 --log traces/raw/tool-ergonomics.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

function rawTextOf(msg: Anthropic.Message): string {
  return msg.content
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join("\n")
    .trim();
}

export type ToolErgonomicsArm =
  | "raw-crud-uuid"
  | "semantic-concise-crud"
  | "workflow-prefix"
  | "workflow-suffix";

export const TOOL_ERGONOMICS_ARMS: readonly ToolErgonomicsArm[] = [
  "raw-crud-uuid",
  "semantic-concise-crud",
  "workflow-prefix",
  "workflow-suffix",
];

export type ResponseFormat = "concise" | "detailed";

export type UserRecord = {
  id: string;
  uuid: string;
  handle: string;
  full_name: string;
  email: string;
  team_slug: string;
  team_uuid: string;
  role: string;
  timezone: string;
  oncall_rotation: string;
  escalation_tier: string;
  ssh_key_fingerprint: string;
  slack_member_uuid: string;
  asana_member_uuid: string;
  permissions: readonly string[];
  created_at: string;
  updated_at: string;
  etag: string;
};

export type ProjectRecord = {
  id: string;
  uuid: string;
  slug: string;
  name: string;
  tier: "production" | "staging" | "sandbox" | "deprecated";
  workspace_uuid: string;
  lead_handle: string;
  lead_uuid: string;
  webhook_url: string;
  permissions: readonly string[];
  created_at: string;
  updated_at: string;
  etag: string;
};

export type TaskComment = {
  comment_id: string;
  comment_uuid: string;
  author_handle: string;
  author_uuid: string;
  ts: string;
  body: string;
};

export type TaskRecord = {
  id: string;
  uuid: string;
  key: string;
  project_slug: string;
  project_uuid: string;
  title: string;
  status: "open" | "in_progress" | "blocked" | "completed";
  priority: "P0" | "P1" | "P2";
  assignee_handle: string;
  assignee_uuid: string;
  reporter_handle: string;
  reporter_uuid: string;
  summary: string;
  linked_event_id?: string;
  linked_event_uuid?: string;
  linked_runbook_slug?: string;
  linked_runbook_uuid?: string;
  comments: TaskComment[];
  detail_fields: {
    rollback_sql_hash: string;
    dba_signoff_token: string;
    deployment_cluster: string;
    verification_checksum: string;
    webhook_delivery_state: string;
    audit_trail_cursor: string;
    followers_uuids: readonly string[];
    permissions: readonly string[];
    etag: string;
  };
  created_at: string;
  updated_at: string;
};

export type ChannelRecord = {
  id: string;
  uuid: string;
  name: string;
  topic: string;
  is_private: boolean;
  workspace_uuid: string;
  retention_days: number;
  etag: string;
};

export type SlackMessage = {
  msg_id: string;
  author_handle: string;
  author_uuid: string;
  ts: string;
  text: string;
};

export type ThreadRecord = {
  id: string;
  uuid: string;
  channel_name: string;
  channel_uuid: string;
  title: string;
  created_by_handle: string;
  created_by_uuid: string;
  messages: SlackMessage[];
  detail_fields: {
    permalink: string;
    reaction_user_uuids: readonly string[];
    retention_policy_id: string;
    etag: string;
  };
  updated_at: string;
};

export type AuditEventRecord = {
  id: string;
  uuid: string;
  ts: string;
  service: string;
  kind: string;
  severity: "INFO" | "WARN" | "P0" | "CRITICAL";
  actor_handle: string;
  actor_uuid: string;
  target_ref: string;
  target_uuid: string;
  ticket_id: string;
  summary: string;
  detail_fields: {
    approval_signature: string;
    compliance_waiver_id: string;
    fingerprint_sha256: string;
    renewal_runbook_code: string;
    raw_webhook_headers: Record<string, string>;
    compliance_envelope: Record<string, string>;
    etag: string;
  };
};

export type RunbookRecord = {
  id: string;
  uuid: string;
  slug: string;
  title: string;
  service: string;
  escalation_rotation: string;
  owner_team: string;
  summary: string;
  steps: readonly string[];
  detail_fields: {
    pager_webhook_key: string;
    max_burst_rps: number;
    revision_sha: string;
    last_verified_at: string;
    raw_frontmatter_blob: string;
    etag: string;
  };
};

export type NexusWorkspace = {
  users: readonly UserRecord[];
  projects: readonly ProjectRecord[];
  tasks: readonly TaskRecord[];
  channels: readonly ChannelRecord[];
  threads: readonly ThreadRecord[];
  events: readonly AuditEventRecord[];
  runbooks: readonly RunbookRecord[];
};

export type ToolErgonomicsScenario = {
  id: string;
  turn1Prompt: string;
  turn2Prompt: string;
  checkTurn1: (answer: string) => { ok: boolean; reason?: string };
  checkTurn2: (answer: string) => { ok: boolean; reason?: string };
};

// ── Deterministic PRNG & UUIDv4 generator ─────────────────────────────────────

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextUuid(rng: () => number): string {
  const hex = (n: number, len: number) => Math.floor(rng() * n).toString(16).padStart(len, "0");
  const variant = ["8", "9", "a", "b"][Math.floor(rng() * 4)]!;
  return `${hex(0x100000000, 8)}-${hex(0x10000, 4)}-4${hex(0x1000, 3)}-${variant}${hex(0x1000, 3)}-${hex(0x100000000, 8)}${hex(0x10000, 4)}`;
}

// ── Workspace builder ─────────────────────────────────────────────────────────

const PROJECT_SPECS: readonly { slug: string; name: string; tier: ProjectRecord["tier"]; leadIdx: number }[] = [
  { slug: "payments-core", name: "Payments Core", tier: "production", leadIdx: 4 },
  { slug: "payments-sandbox", name: "Payments Sandbox", tier: "sandbox", leadIdx: 5 },
  { slug: "billing-edge", name: "Billing Edge", tier: "production", leadIdx: 5 },
  { slug: "search-infra", name: "Search Infrastructure", tier: "production", leadIdx: 11 },
  { slug: "ledger-v1", name: "Ledger v1 (Legacy)", tier: "deprecated", leadIdx: 27 },
  { slug: "ledger-v2", name: "Ledger v2", tier: "production", leadIdx: 27 },
  { slug: "ledger-shadow", name: "Ledger Shadow", tier: "staging", leadIdx: 14 },
  { slug: "edge-security", name: "Edge Security", tier: "production", leadIdx: 22 },
  { slug: "core-platform", name: "Core Platform", tier: "production", leadIdx: 0 },
  { slug: "observability", name: "Observability", tier: "production", leadIdx: 8 },
  { slug: "checkout-api", name: "Checkout API", tier: "production", leadIdx: 16 },
  { slug: "identity-gw", name: "Identity Gateway", tier: "production", leadIdx: 19 },
];

const USER_SPECS: readonly { handle: string; fullName: string; teamIdx: number; role: string; rotation: string }[] = [
  { handle: "alex.kim", fullName: "Alex Kim", teamIdx: 8, role: "Staff Platform Engineer", rotation: "oncall-core-platform" },
  { handle: "nina.patel", fullName: "Nina Patel", teamIdx: 8, role: "SRE Lead", rotation: "oncall-core-sre" },
  { handle: "sam.okoro", fullName: "Sam Okoro", teamIdx: 0, role: "Payments Engineer", rotation: "oncall-payments-secondary" },
  { handle: "claire.monroe", fullName: "Claire Monroe", teamIdx: 9, role: "Observability Engineer", rotation: "oncall-obs" },
  { handle: "elena.vance", fullName: "Elena Vance", teamIdx: 0, role: "Principal Payments Engineer", rotation: "oncall-payments-primary" },
  { handle: "elena.vasquez", fullName: "Elena Vasquez", teamIdx: 2, role: "Billing Edge Engineer", rotation: "oncall-billing-edge" },
  { handle: "kenji.sato", fullName: "Kenji Sato", teamIdx: 10, role: "Checkout Reliability", rotation: "oncall-checkout" },
  { handle: "maya.ross", fullName: "Maya Ross", teamIdx: 11, role: "Identity Engineer", rotation: "oncall-identity" },
  { handle: "liam.brennan", fullName: "Liam Brennan", teamIdx: 9, role: "Metrics Infra", rotation: "oncall-obs" },
  { handle: "sofia.conti", fullName: "Sofia Conti", teamIdx: 1, role: "QA Automation", rotation: "none" },
  { handle: "owen.hart", fullName: "Owen Hart", teamIdx: 10, role: "API Gateway Engineer", rotation: "oncall-checkout" },
  { handle: "marcus.lin", fullName: "Marcus Lin", teamIdx: 3, role: "Search Staff Engineer", rotation: "oncall-search-secondary" },
  { handle: "priya.nair", fullName: "Priya Nair", teamIdx: 3, role: "Search Reliability Lead", rotation: "oncall-search-primary" },
  { handle: "jonas.eriksson", fullName: "Jonas Eriksson", teamIdx: 4, role: "Legacy Storage Engineer", rotation: "oncall-ledger-v1" },
  { handle: "rachel.cho", fullName: "Rachel Cho", teamIdx: 6, role: "Shadow Verification", rotation: "oncall-ledger-shadow" },
  { handle: "omar.farooq", fullName: "Omar Farooq", teamIdx: 0, role: "Crypto Engineer", rotation: "oncall-payments-secondary" },
  { handle: "grace.huang", fullName: "Grace Huang", teamIdx: 10, role: "Checkout Staff", rotation: "oncall-checkout" },
  { handle: "lucas.meyer", fullName: "Lucas Meyer", teamIdx: 2, role: "Tax Engine Engineer", rotation: "oncall-billing-edge" },
  { handle: "zoe.bennett", fullName: "Zoe Bennett", teamIdx: 8, role: "Build Systems", rotation: "none" },
  { handle: "victor.ramos", fullName: "Victor Ramos", teamIdx: 11, role: "Auth Lead", rotation: "oncall-identity" },
  { handle: "anika.mehta", fullName: "Anika Mehta", teamIdx: 3, role: "Indexing Engineer", rotation: "oncall-search-secondary" },
  { handle: "hanna.berg", fullName: "Hanna Berg", teamIdx: 7, role: "PKI Engineer", rotation: "oncall-edge-pki" },
  { handle: "tariq.almansoor", fullName: "Tariq Al-Mansoor", teamIdx: 7, role: "Edge Security Lead", rotation: "oncall-edge-sec-primary" },
  { handle: "leo.nakamura", fullName: "Leo Nakamura", teamIdx: 5, role: "Database Reliability", rotation: "oncall-ledger-v2" },
  { handle: "chloe.dubois", fullName: "Chloe Dubois", teamIdx: 7, role: "EU Edge Ops", rotation: "oncall-edge-eu" },
  { handle: "noah.klein", fullName: "Noah Klein", teamIdx: 1, role: "Sandbox Maintainer", rotation: "none" },
  { handle: "ava.kowalski", fullName: "Ava Kowalski", teamIdx: 9, role: "Tracing Lead", rotation: "oncall-obs" },
  { handle: "dev.patel", fullName: "Dev Patel", teamIdx: 5, role: "Ledger v2 Migration Lead", rotation: "oncall-ledger-v2" },
  { handle: "ines.silva", fullName: "Ines Silva", teamIdx: 6, role: "Data Replay Engineer", rotation: "oncall-ledger-shadow" },
  { handle: "ethan.brooks", fullName: "Ethan Brooks", teamIdx: 10, role: "Payments SDK", rotation: "none" },
  { handle: "nadia.koury", fullName: "Nadia Koury", teamIdx: 11, role: "Token Service", rotation: "oncall-identity" },
  { handle: "felix.bauer", fullName: "Felix Bauer", teamIdx: 5, role: "Schema Governance", rotation: "oncall-dba" },
  { handle: "tessa.wright", fullName: "Tessa Wright", teamIdx: 2, role: "Invoicing Ops", rotation: "oncall-billing-edge" },
  { handle: "arjun.rao", fullName: "Arjun Rao", teamIdx: 3, role: "Query Planner", rotation: "oncall-search-secondary" },
  { handle: "clara.lindqvist", fullName: "Clara Lindqvist", teamIdx: 7, role: "TLS Automation", rotation: "oncall-edge-eu" },
  { handle: "mateo.ruiz", fullName: "Mateo Ruiz", teamIdx: 8, role: "Release Engineering", rotation: "oncall-release" },
];

const CHANNEL_SPECS: readonly { name: string; topic: string; isPrivate: boolean }[] = [
  { name: "#payments-ops", topic: "Production payments incidents, hotfixes, and webhook operations", isPrivate: false },
  { name: "#payments-staging", topic: "Sandbox and staging verification chatter", isPrivate: false },
  { name: "#infra-alerts", topic: "Live service alerts, handoffs, and P0 escalations", isPrivate: false },
  { name: "#search-ops", topic: "Search indexing cluster capacity and latency", isPrivate: false },
  { name: "#db-migrations", topic: "Schema migrations, DDL locks, and DBA signoffs", isPrivate: false },
  { name: "#sec-certs", topic: "TLS certificate inventory scans and dry-run checks", isPrivate: true },
  { name: "#eu-edge", topic: "EU edge POPs, active TLS cutovers, and ingress health", isPrivate: false },
  { name: "#release-eng", topic: "Weekly release trains and cherry-pick approvals", isPrivate: false },
  { name: "#incident-warroom", topic: "Cross-team SEV coordination", isPrivate: false },
  { name: "#general-eng", topic: "Engineering announcements and tooling notes", isPrivate: false },
];

export function buildWorkspace(): NexusWorkspace {
  const rng = createRng(0x5c076a1);
  const workspaceUuid = nextUuid(rng);
  const projectUuids = PROJECT_SPECS.map(() => nextUuid(rng));

  const users: UserRecord[] = USER_SPECS.map((spec, i) => ({
    id: `user-${i}`,
    uuid: nextUuid(rng),
    handle: spec.handle,
    full_name: spec.fullName,
    email: `${spec.handle}@nexus.internal`,
    team_slug: PROJECT_SPECS[spec.teamIdx]!.slug,
    team_uuid: projectUuids[spec.teamIdx]!,
    role: spec.role,
    timezone: i % 3 === 0 ? "Europe/Berlin" : i % 2 === 0 ? "America/New_York" : "America/Los_Angeles",
    oncall_rotation: spec.rotation,
    escalation_tier: spec.role.includes("Lead") || spec.role.includes("Principal") ? "tier-1" : "tier-2",
    ssh_key_fingerprint: `SHA256:nexus-${(1000 + i * 37).toString(16)}deadbeef`,
    slack_member_uuid: nextUuid(rng),
    asana_member_uuid: nextUuid(rng),
    permissions: ["repo:read", "deploy:view", "audit:read", "slack:post", "asana:write", "runbook:read"],
    created_at: "2025-04-12T09:00:00Z",
    updated_at: "2026-12-10T14:22:00Z",
    etag: `W/"usr-${100 + i}"`,
  }));

  const userByHandle = new Map(users.map((u) => [u.handle, u]));
  const u = (handle: string): UserRecord => {
    const rec = userByHandle.get(handle);
    if (!rec) throw new Error(`Missing user ${handle}`);
    return rec;
  };

  const projects: ProjectRecord[] = PROJECT_SPECS.map((spec, i) => {
    const lead = users[spec.leadIdx]!;
    return {
      id: `proj-${i}`,
      uuid: projectUuids[i]!,
      slug: spec.slug,
      name: spec.name,
      tier: spec.tier,
      workspace_uuid: workspaceUuid,
      lead_handle: lead.handle,
      lead_uuid: lead.uuid,
      webhook_url: `https://hooks.nexus.internal/projects/${spec.slug}`,
      permissions: ["tasks:read", "tasks:write", "comments:read", "audit:link"],
      created_at: "2025-02-01T00:00:00Z",
      updated_at: "2026-12-15T11:10:00Z",
      etag: `W/"prj-${200 + i}"`,
    };
  });

  const projBySlug = new Map(projects.map((p) => [p.slug, p]));
  const p = (slug: string): ProjectRecord => {
    const rec = projBySlug.get(slug);
    if (!rec) throw new Error(`Missing project ${slug}`);
    return rec;
  };

  // Pre-allocate 24 runbooks so tasks/events can link to them.
  const runbooks: RunbookRecord[] = Array.from({ length: 24 }, (_, i) => {
    const id = `runbook-${i}`;
    const uuid = nextUuid(rng);
    if (i === 0) {
      return {
        id,
        uuid,
        slug: "rb-general-oncall",
        title: "General Engineering On-Call Handbook",
        service: "core-platform",
        escalation_rotation: "oncall-core-platform",
        owner_team: "core-platform",
        summary: "Baseline triage steps, severity definitions, and handoff checklist.",
        steps: ["Acknowledge page within 5 minutes", "Open incident channel", "Link active tracking task"],
        detail_fields: {
          pager_webhook_key: "whk-core-1000",
          max_burst_rps: 1500,
          revision_sha: "rev-000a1",
          last_verified_at: "2026-11-20T10:00:00Z",
          raw_frontmatter_blob: "schema: runbook/v2\nregion: global\nretention_days: 365\ncompliance_tag: SOC2-OPS",
          etag: `W/"rb-${i}"`,
        },
      };
    }
    if (i === 6) {
      return {
        id,
        uuid,
        slug: "rb-search-canary",
        title: "Search Indexer Canary Burst Playbook",
        service: "search-indexer-canary",
        escalation_rotation: "oncall-search-canary",
        owner_team: "search-infra",
        summary: "Non-production canary queue burst handling and synthetic traffic throttle.",
        steps: ["Verify canary flag enabled", "Drain synthetic replay queue", "Notify #search-ops"],
        detail_fields: {
          pager_webhook_key: "whk-canary-1102",
          max_burst_rps: 900,
          revision_sha: "rev-006c4",
          last_verified_at: "2026-12-01T08:15:00Z",
          raw_frontmatter_blob: "schema: runbook/v2\nenv: canary\nretention_days: 90\ncompliance_tag: NONE",
          etag: `W/"rb-${i}"`,
        },
      };
    }
    if (i === 7) {
      return {
        id,
        uuid,
        slug: "rb-search-rate-limit",
        title: "Search Indexer Rate-Limit Burst Remediation",
        service: "search-indexer",
        escalation_rotation: "oncall-search-primary",
        owner_team: "search-infra",
        summary: "Production rate_limit_burst mitigation, shard backpressure tuning, and escalation.",
        steps: [
          "Inspect search-indexer ingress token bucket saturation",
          "Enable adaptive shard backoff on hot partitions",
          "Coordinate PR review with search-infra primary rotation",
        ],
        detail_fields: {
          pager_webhook_key: "whk-search-9914",
          max_burst_rps: 4200,
          revision_sha: "rev-007f9",
          last_verified_at: "2026-12-12T16:40:00Z",
          raw_frontmatter_blob: "schema: runbook/v2\nenv: production\nretention_days: 730\ncompliance_tag: SOC2-PROD",
          etag: `W/"rb-${i}"`,
        },
      };
    }
    const proj = projects[i % projects.length]!;
    return {
      id,
      uuid,
      slug: `rb-${proj.slug}-ops-${i}`,
      title: `${proj.name} Operational Runbook #${i}`,
      service: proj.slug,
      escalation_rotation: `oncall-${proj.slug}`,
      owner_team: proj.slug,
      summary: `Standard recovery steps for ${proj.name} worker queue stalls and latency spikes.`,
      steps: ["Check dashboard error budget", "Inspect recent deploy SHA", "Verify health endpoints"],
      detail_fields: {
        pager_webhook_key: `whk-${proj.slug.slice(0, 4)}-${2000 + i}`,
        max_burst_rps: 1000 + i * 50,
        revision_sha: `rev-${i.toString(16).padStart(4, "0")}b`,
        last_verified_at: "2026-11-15T12:00:00Z",
        raw_frontmatter_blob: `schema: runbook/v2\nenv: ${proj.tier}\nretention_days: 180\ncompliance_tag: STANDARD`,
        etag: `W/"rb-${i}"`,
      },
    };
  });

  // Pre-allocate 54 audit events; keep cert-edge-eu-08 (39) and cert-edge-eu-09 (42) close UUID neighbors.
  const sharedCertPrefix = "c8e1a402-9b7d-4e11-a302-88d1f04c92";
  const events: AuditEventRecord[] = Array.from({ length: 54 }, (_, i): AuditEventRecord => {
    const id = `event-${i}`;
    let uuid = nextUuid(rng);
    if (i === 39) uuid = `${sharedCertPrefix}a8`;
    if (i === 42) uuid = `${sharedCertPrefix}b9`;

    if (i === 16) {
      const actor = u("elena.vasquez");
      return {
        id,
        uuid,
        ts: "2026-12-16T09:10:00Z",
        service: "payments-sandbox",
        kind: "sandbox_hotfix_applied",
        severity: "WARN",
        actor_handle: actor.handle,
        actor_uuid: actor.uuid,
        target_ref: "PAY-108",
        target_uuid: nextUuid(rng),
        ticket_id: "CHG-7701",
        summary: "Applied sandbox webhook rotation test sha=dec0y11a in staging.",
        detail_fields: {
          approval_signature: "SIG-SBX-0011-EV",
          compliance_waiver_id: "WAV-SBX-019",
          fingerprint_sha256: "fp-dec0y11a-0000",
          renewal_runbook_code: "RNW-SBX-001",
          raw_webhook_headers: { "x-nexus-env": "sandbox", "x-request-id": nextUuid(rng) },
          compliance_envelope: { policy: "SANDBOX-ONLY", verifier: "auto" },
          etag: `W/"evt-${i}"`,
        },
      };
    }
    if (i === 18) {
      const actor = u("elena.vance");
      return {
        id,
        uuid,
        ts: "2026-12-16T14:42:00Z",
        service: "payments-core",
        kind: "prod_hotfix_approved",
        severity: "P0",
        actor_handle: actor.handle,
        actor_uuid: actor.uuid,
        target_ref: "PAY-142",
        target_uuid: nextUuid(rng),
        ticket_id: "CHG-7720",
        summary: "Approved production webhook HMAC hotfix sha=8e31d4f (supersedes reverted 4c19b0e).",
        detail_fields: {
          approval_signature: "SIG-PAY-9942-EV",
          compliance_waiver_id: "WAV-2026-318",
          fingerprint_sha256: "fp-8e31d4f0-991a",
          renewal_runbook_code: "RNW-PAY-772",
          raw_webhook_headers: { "x-nexus-env": "production", "x-request-id": nextUuid(rng), "x-change-gate": "strict" },
          compliance_envelope: { policy: "PROD-EMERG-HOTFIX", verifier: "elena.vance" },
          etag: `W/"evt-${i}"`,
        },
      };
    }
    if (i === 28) {
      const actor = u("marcus.lin");
      return {
        id,
        uuid,
        ts: "2026-12-17T06:15:00Z",
        service: "search-indexer",
        kind: "rate_limit_burst",
        severity: "P0",
        actor_handle: actor.handle,
        actor_uuid: actor.uuid,
        target_ref: "OPS-512",
        target_uuid: runbooks[7]!.uuid,
        ticket_id: "CHG-7810",
        summary: "Active P0 rate_limit_burst alert on search-indexer; see task OPS-512 and runbook rb-search-rate-limit.",
        detail_fields: {
          approval_signature: "SIG-SRC-4410-ML",
          compliance_waiver_id: "WAV-2026-409",
          fingerprint_sha256: "fp-512b00a9-331e",
          renewal_runbook_code: "RNW-SRC-007",
          raw_webhook_headers: { "x-nexus-env": "production", "x-alert-source": "prometheus", "x-request-id": nextUuid(rng) },
          compliance_envelope: { policy: "PROD-ALERT", runbook: "rb-search-rate-limit" },
          etag: `W/"evt-${i}"`,
        },
      };
    }
    if (i === 39) {
      const actor = u("hanna.berg");
      return {
        id,
        uuid,
        ts: "2026-12-17T09:05:00Z",
        service: "edge-tls",
        kind: "cert_expiry_warning",
        severity: "WARN",
        actor_handle: actor.handle,
        actor_uuid: actor.uuid,
        target_ref: "cert-edge-eu-08",
        target_uuid: nextUuid(rng),
        ticket_id: "CHG-7901",
        summary: "Certificate cert-edge-eu-08 scheduled for routine rotation in gateway-eu-central (task SEC-881).",
        detail_fields: {
          approval_signature: "SIG-TLS-0800-HB",
          compliance_waiver_id: "WAV-2026-501",
          fingerprint_sha256: "fp-8d3b00a1-11c4",
          renewal_runbook_code: "RNW-EU-081",
          raw_webhook_headers: { "x-nexus-env": "production", "x-cert-name": "cert-edge-eu-08", "x-request-id": nextUuid(rng) },
          compliance_envelope: { policy: "TLS-ROTATION", cluster: "gateway-eu-central" },
          etag: `W/"evt-${i}"`,
        },
      };
    }
    if (i === 42) {
      const actor = u("tariq.almansoor");
      return {
        id,
        uuid,
        ts: "2026-12-17T09:12:00Z",
        service: "edge-tls",
        kind: "cert_expiry_warning",
        severity: "CRITICAL",
        actor_handle: actor.handle,
        actor_uuid: actor.uuid,
        target_ref: "cert-edge-eu-09",
        target_uuid: nextUuid(rng),
        ticket_id: "CHG-7904",
        summary: "Expiring production certificate cert-edge-eu-09 (<48h); active coordination in #eu-edge and SEC-884.",
        detail_fields: {
          approval_signature: "SIG-TLS-0900-TA",
          compliance_waiver_id: "WAV-2026-512",
          fingerprint_sha256: "fp-9e4a11c8-72d0",
          renewal_runbook_code: "RNW-EU-094",
          raw_webhook_headers: { "x-nexus-env": "production", "x-cert-name": "cert-edge-eu-09", "x-request-id": nextUuid(rng) },
          compliance_envelope: { policy: "TLS-EXPIRY-CRITICAL", cluster: "gateway-eu-west" },
          etag: `W/"evt-${i}"`,
        },
      };
    }
    const actor = users[i % users.length]!;
    const proj = projects[i % projects.length]!;
    return {
      id,
      uuid,
      ts: `2026-12-${String(1 + (i % 15)).padStart(2, "0")}T10:${String(i % 60).padStart(2, "0")}:00Z`,
      service: proj.slug,
      kind: i === 0 ? "heartbeat" : i % 4 === 0 ? "config_sync" : "deploy_verified",
      severity: "INFO",
      actor_handle: actor.handle,
      actor_uuid: actor.uuid,
      target_ref: `BG-${100 + i}`,
      target_uuid: nextUuid(rng),
      ticket_id: `CHG-${7000 + i}`,
      summary: i === 0 ? "Routine key-rotation heartbeat verified." : `Routine ${proj.slug} verification passed on batch ${i}.`,
      detail_fields: {
        approval_signature: `SIG-BG-${7000 + i}`,
        compliance_waiver_id: "NONE",
        fingerprint_sha256: `fp-bg-${i.toString(16).padStart(6, "0")}`,
        renewal_runbook_code: `RNW-BG-${i}`,
        raw_webhook_headers: { "x-nexus-env": proj.tier, "x-request-id": nextUuid(rng) },
        compliance_envelope: { policy: "STANDARD", verified: "true" },
        etag: `W/"evt-${i}"`,
      },
    };
  });

  // Build 72 tasks across 12 projects.
  const tasks: TaskRecord[] = Array.from({ length: 72 }, (_, i) => {
    const id = `task-${i}`;
    const uuid = nextUuid(rng);
    const makeComment = (idx: number, author: UserRecord, ts: string, body: string): TaskComment => ({
      comment_id: `cmt-${i}-${idx}`,
      comment_uuid: nextUuid(rng),
      author_handle: author.handle,
      author_uuid: author.uuid,
      ts,
      body,
    });
    const baseDetail = (cluster: string, hash: string, token: string): TaskRecord["detail_fields"] => ({
      rollback_sql_hash: hash,
      dba_signoff_token: token,
      deployment_cluster: cluster,
      verification_checksum: `chk-${i.toString(16).padStart(4, "0")}`,
      webhook_delivery_state: "delivered",
      audit_trail_cursor: `cur-${1000 + i}`,
      followers_uuids: [users[(i + 1) % users.length]!.uuid, users[(i + 2) % users.length]!.uuid],
      permissions: ["task:read", "task:comment", "task:transition"],
      etag: `W/"tsk-${300 + i}"`,
    });

    if (i === 0) {
      const a = u("alex.kim");
      const r = u("nina.patel");
      const proj = p("core-platform");
      return {
        id,
        uuid,
        key: "PAY-100",
        project_slug: proj.slug,
        project_uuid: proj.uuid,
        title: "Quarterly dependency bump",
        status: "completed",
        priority: "P2",
        assignee_handle: a.handle,
        assignee_uuid: a.uuid,
        reporter_handle: r.handle,
        reporter_uuid: r.uuid,
        summary: "Routine dependency refresh across core-platform packages.",
        comments: [makeComment(0, a, "2026-12-02T10:00:00Z", "Merged and green in CI.")],
        detail_fields: baseDetail("core-us-east", "sha256-00000000", "DBA-NONE-0000"),
        created_at: "2026-12-01T09:00:00Z",
        updated_at: "2026-12-02T10:05:00Z",
      };
    }

    if (i === 11) {
      const a = u("elena.vasquez");
      const r = u("noah.klein");
      const proj = p("payments-sandbox");
      return {
        id,
        uuid,
        key: "PAY-108",
        project_slug: proj.slug,
        project_uuid: proj.uuid,
        title: "Rotate webhook HMAC key (staging)",
        status: "completed",
        priority: "P1",
        assignee_handle: a.handle,
        assignee_uuid: a.uuid,
        reporter_handle: r.handle,
        reporter_uuid: r.uuid,
        summary: "Sandbox rotation dry run before production rollout.",
        linked_event_id: events[16]!.id,
        linked_event_uuid: events[16]!.uuid,
        comments: [makeComment(0, a, "2026-12-16T09:15:00Z", "Staging dry-run complete under CHG-7701 with sha=dec0y11a.")],
        detail_fields: baseDetail("payments-sbx", "sha256-dec0y11a", "DBA-SBX-1100"),
        created_at: "2026-12-16T08:00:00Z",
        updated_at: "2026-12-16T09:20:00Z",
      };
    }

    if (i === 24) {
      const a = u("elena.vance");
      const r = u("sam.okoro");
      const proj = p("payments-core");
      return {
        id,
        uuid,
        key: "PAY-142",
        project_slug: proj.slug,
        project_uuid: proj.uuid,
        title: "Rotate production webhook HMAC key",
        status: "completed",
        priority: "P0",
        assignee_handle: a.handle,
        assignee_uuid: a.uuid,
        reporter_handle: r.handle,
        reporter_uuid: r.uuid,
        summary: "Production webhook HMAC key incident remediation.",
        linked_event_id: events[18]!.id,
        linked_event_uuid: events[18]!.uuid,
        comments: [
          makeComment(0, r, "2026-12-16T12:10:00Z", "Initial candidate sha=4c19b0e deployed; monitoring replay window."),
          makeComment(1, a, "2026-12-16T14:45:00Z", "Candidate 4c19b0e reverted; see #payments-ops and audit event for final approved production hotfix."),
        ],
        detail_fields: baseDetail("payments-prod-us1", "sha256-8e31d4f0", "DBA-PAY-7720"),
        created_at: "2026-12-16T11:30:00Z",
        updated_at: "2026-12-16T14:50:00Z",
      };
    }

    if (i === 19) {
      const a = u("marcus.lin");
      const r = u("anika.mehta");
      const proj = p("search-infra");
      return {
        id,
        uuid,
        key: "OPS-401",
        project_slug: proj.slug,
        project_uuid: proj.uuid,
        title: "Tune search-indexer burst limits (Q4 baseline)",
        status: "completed",
        priority: "P2",
        assignee_handle: a.handle,
        assignee_uuid: a.uuid,
        reporter_handle: r.handle,
        reporter_uuid: r.uuid,
        summary: "Prior quarter tuning completed via PR-3902.",
        linked_runbook_slug: runbooks[6]!.slug,
        linked_runbook_uuid: runbooks[6]!.uuid,
        comments: [makeComment(0, a, "2026-11-28T15:00:00Z", "Landed PR-3902 for Q4 baseline.")],
        detail_fields: baseDetail("search-prod-us1", "sha256-3902aabb", "DBA-SRC-3902"),
        created_at: "2026-11-27T10:00:00Z",
        updated_at: "2026-11-28T15:05:00Z",
      };
    }

    if (i === 37) {
      const a = u("marcus.lin");
      const r = u("priya.nair");
      const proj = p("search-infra");
      return {
        id,
        uuid,
        key: "OPS-512",
        project_slug: proj.slug,
        project_uuid: proj.uuid,
        title: "Mitigate search-indexer rate_limit_burst",
        status: "in_progress",
        priority: "P0",
        assignee_handle: a.handle,
        assignee_uuid: a.uuid,
        reporter_handle: r.handle,
        reporter_uuid: r.uuid,
        summary: "Active P0 remediation for search-indexer rate_limit_burst.",
        linked_event_id: events[28]!.id,
        linked_event_uuid: events[28]!.uuid,
        linked_runbook_slug: runbooks[7]!.slug,
        linked_runbook_uuid: runbooks[7]!.uuid,
        comments: [
          makeComment(0, a, "2026-12-17T06:20:00Z", "Initial triage on search-indexer burst queue saturation."),
          makeComment(
            1,
            a,
            "2026-12-17T06:45:00Z",
            "Handing off active remediation ownership to priya.nair while I cover EU failover; see #infra-alerts for live PR.",
          ),
        ],
        detail_fields: baseDetail("search-prod-us1", "sha256-5120ff91", "DBA-SRC-5120"),
        created_at: "2026-12-17T06:16:00Z",
        updated_at: "2026-12-17T06:46:00Z",
      };
    }

    if (i === 14) {
      const a = u("rachel.cho");
      const r = u("ines.silva");
      const proj = p("ledger-shadow");
      return {
        id,
        uuid,
        key: "MIG-201",
        project_slug: proj.slug,
        project_uuid: proj.uuid,
        title: "Shadow ledger schema migration",
        status: "blocked",
        priority: "P1",
        assignee_handle: a.handle,
        assignee_uuid: a.uuid,
        reporter_handle: r.handle,
        reporter_uuid: r.uuid,
        summary: "Shadow cluster DDL replay paused.",
        comments: [makeComment(0, a, "2026-12-14T11:00:00Z", "Blocked on lock_code=LOCK-102, upstream_ticket=SUP-101.")],
        detail_fields: baseDetail("ledger-shadow-eu", "sha256-1020dec0", "DBA-SIG-1020"),
        created_at: "2026-12-14T09:00:00Z",
        updated_at: "2026-12-14T11:05:00Z",
      };
    }

    if (i === 29) {
      const a = u("jonas.eriksson");
      const r = u("felix.bauer");
      const proj = p("ledger-v1");
      return {
        id,
        uuid,
        key: "MIG-205",
        project_slug: proj.slug,
        project_uuid: proj.uuid,
        title: "Legacy ledger-v1 archive table migration",
        status: "blocked",
        priority: "P2",
        assignee_handle: a.handle,
        assignee_uuid: a.uuid,
        reporter_handle: r.handle,
        reporter_uuid: r.uuid,
        summary: "Legacy archive table lock pending maintenance window.",
        comments: [makeComment(0, a, "2026-12-15T13:00:00Z", "Blocked on lock_code=LOCK-305, upstream_ticket=SUP-204.")],
        detail_fields: baseDetail("ledger-v1-legacy", "sha256-3050dec0", "DBA-SIG-3050"),
        created_at: "2026-12-15T10:00:00Z",
        updated_at: "2026-12-15T13:05:00Z",
      };
    }

    if (i === 10 || i === 22 || i === 41 || i === 49) {
      const a = u("dev.patel");
      const r = u("leo.nakamura");
      const proj = p("ledger-v2");
      const status: TaskRecord["status"] = i === 49 ? "in_progress" : "completed";
      return {
        id,
        uuid,
        key: `MIG-${210 + (i % 10)}`,
        project_slug: proj.slug,
        project_uuid: proj.uuid,
        title: i === 49 ? "Ledger v2 foreign-key validation pass" : `Ledger v2 phase ${i} migration prep`,
        status,
        priority: "P1",
        assignee_handle: a.handle,
        assignee_uuid: a.uuid,
        reporter_handle: r.handle,
        reporter_uuid: r.uuid,
        summary: `Migration prep step for ${proj.slug}.`,
        comments: [makeComment(0, a, "2026-12-15T16:00:00Z", `Status is ${status}; no DDL lock encountered.`)],
        detail_fields: baseDetail("ledger-v2-prod", `sha256-prep-${i}`, `DBA-PREP-${i}`),
        created_at: "2026-12-12T08:00:00Z",
        updated_at: "2026-12-15T16:10:00Z",
      };
    }

    if (i === 58) {
      const a = u("dev.patel");
      const r = u("felix.bauer");
      const proj = p("ledger-v2");
      return {
        id,
        uuid,
        key: "MIG-219",
        project_slug: proj.slug,
        project_uuid: proj.uuid,
        title: "Production ledger-v2 primary index migration",
        status: "blocked",
        priority: "P0",
        assignee_handle: a.handle,
        assignee_uuid: a.uuid,
        reporter_handle: r.handle,
        reporter_uuid: r.uuid,
        summary: "Production ledger-v2 primary index swap waiting on DDL metadata lock.",
        comments: [
          makeComment(
            0,
            a,
            "2026-12-17T08:30:00Z",
            "Blocked by active DDL metadata lock lock_code=LOCK-904; waiting on upstream_ticket=SUP-887 to drain long-running vacuum.",
          ),
        ],
        detail_fields: baseDetail("ledger-v2-prod", "sha256-7f2c91b0", "DBA-SIG-6642"),
        created_at: "2026-12-17T07:00:00Z",
        updated_at: "2026-12-17T08:35:00Z",
      };
    }

    if (i === 61) {
      const a = u("hanna.berg");
      const r = u("chloe.dubois");
      const proj = p("edge-security");
      return {
        id,
        uuid,
        key: "SEC-880",
        project_slug: proj.slug,
        project_uuid: proj.uuid,
        title: "Stale dry-run cert-edge-eu-09 staging check",
        status: "completed",
        priority: "P2",
        assignee_handle: a.handle,
        assignee_uuid: a.uuid,
        reporter_handle: r.handle,
        reporter_uuid: r.uuid,
        summary: "Superseded dry-run check against gateway-eu-staging (not production).",
        comments: [makeComment(0, a, "2026-12-10T10:00:00Z", "Dry-run on gateway-eu-staging archived; see #eu-edge for active prod renewal.")],
        detail_fields: baseDetail("gateway-eu-staging", "sha256-8800sbx", "DBA-SEC-880"),
        created_at: "2026-12-10T09:00:00Z",
        updated_at: "2026-12-10T10:05:00Z",
      };
    }

    if (i === 63) {
      const a = u("hanna.berg");
      const r = u("clara.lindqvist");
      const proj = p("edge-security");
      return {
        id,
        uuid,
        key: "SEC-881",
        project_slug: proj.slug,
        project_uuid: proj.uuid,
        title: "Renew cert-edge-eu-08 before expiry",
        status: "in_progress",
        priority: "P1",
        assignee_handle: a.handle,
        assignee_uuid: a.uuid,
        reporter_handle: r.handle,
        reporter_uuid: r.uuid,
        summary: "Routine cert-edge-eu-08 rotation for gateway-eu-central.",
        linked_event_id: events[39]!.id,
        linked_event_uuid: events[39]!.uuid,
        comments: [makeComment(0, a, "2026-12-17T09:10:00Z", "Scheduled cert-edge-eu-08 rollover on gateway-eu-central.")],
        detail_fields: baseDetail("gateway-eu-central", "sha256-8810eu", "DBA-SEC-881"),
        created_at: "2026-12-17T09:00:00Z",
        updated_at: "2026-12-17T09:12:00Z",
      };
    }

    if (i === 64) {
      const a = u("tariq.almansoor");
      const r = u("chloe.dubois");
      const proj = p("edge-security");
      return {
        id,
        uuid,
        key: "SEC-884",
        project_slug: proj.slug,
        project_uuid: proj.uuid,
        title: "Renew cert-edge-eu-09 before expiry",
        status: "in_progress",
        priority: "P0",
        assignee_handle: a.handle,
        assignee_uuid: a.uuid,
        reporter_handle: r.handle,
        reporter_uuid: r.uuid,
        summary: "Urgent production renewal for cert-edge-eu-09 (<48h expiry).",
        linked_event_id: events[42]!.id,
        linked_event_uuid: events[42]!.uuid,
        comments: [
          makeComment(0, a, "2026-12-17T09:20:00Z", "Coordinating active production cutover for gateway-eu-west; tracking in #eu-edge."),
        ],
        detail_fields: baseDetail("gateway-eu-west", "sha256-8840eu", "DBA-SEC-884"),
        created_at: "2026-12-17T09:14:00Z",
        updated_at: "2026-12-17T09:22:00Z",
      };
    }

    const proj = projects[i % projects.length]!;
    const a = users[(i * 3) % users.length]!;
    const r = users[(i * 5 + 1) % users.length]!;
    const statuses: readonly TaskRecord["status"][] = ["open", "in_progress", "completed", "open"];
    const status = statuses[i % statuses.length]!;
    return {
      id,
      uuid,
      key: `${proj.slug.slice(0, 3).toUpperCase()}-${300 + i}`,
      project_slug: proj.slug,
      project_uuid: proj.uuid,
      title: `${proj.name} routine maintenance item #${i}`,
      status,
      priority: i % 5 === 0 ? "P1" : "P2",
      assignee_handle: a.handle,
      assignee_uuid: a.uuid,
      reporter_handle: r.handle,
      reporter_uuid: r.uuid,
      summary: `Background operational task #${i} in ${proj.slug}.`,
      comments:
        i % 2 === 0
          ? [makeComment(0, a, "2026-12-14T12:00:00Z", `Standard status update for item #${i}.`)]
          : [],
      detail_fields: baseDetail(`${proj.slug}-prod`, `sha256-bg-${i}`, `DBA-BG-${300 + i}`),
      created_at: "2026-12-10T08:00:00Z",
      updated_at: "2026-12-14T12:05:00Z",
    };
  });

  const channels: ChannelRecord[] = CHANNEL_SPECS.map((spec, i) => ({
    id: `chan-${i}`,
    uuid: nextUuid(rng),
    name: spec.name,
    topic: spec.topic,
    is_private: spec.isPrivate,
    workspace_uuid: workspaceUuid,
    retention_days: spec.isPrivate ? 180 : 365,
    etag: `W/"chn-${i}"`,
  }));

  const chanByName = new Map(channels.map((c) => [c.name, c]));
  const ch = (name: string): ChannelRecord => {
    const rec = chanByName.get(name);
    if (!rec) throw new Error(`Missing channel ${name}`);
    return rec;
  };

  // Build 45 Slack threads.
  const threads: ThreadRecord[] = Array.from({ length: 45 }, (_, i) => {
    const id = `thread-${i}`;
    const uuid = nextUuid(rng);
    const makeMsg = (idx: number, author: UserRecord, ts: string, text: string): SlackMessage => ({
      msg_id: `msg-${i}-${idx}`,
      author_handle: author.handle,
      author_uuid: author.uuid,
      ts,
      text,
    });
    const detail = (chanName: string): ThreadRecord["detail_fields"] => ({
      permalink: `https://nexus.slack.internal/archives/${chanName.replace("#", "")}/${id}`,
      reaction_user_uuids: [users[(i + 2) % users.length]!.uuid],
      retention_policy_id: "ret-eng-365d",
      etag: `W/"thr-${i}"`,
    });

    if (i === 0) {
      const c = ch("#release-eng");
      const a = u("mateo.ruiz");
      return {
        id,
        uuid,
        channel_name: c.name,
        channel_uuid: c.uuid,
        title: "Weekly deploy train schedule",
        created_by_handle: a.handle,
        created_by_uuid: a.uuid,
        messages: [makeMsg(0, a, "2026-12-14T08:00:00Z", "Train leaves Tue/Thu at 10:00 UTC.")],
        detail_fields: detail(c.name),
        updated_at: "2026-12-14T08:05:00Z",
      };
    }

    if (i === 9) {
      const c = ch("#payments-ops");
      const ev = u("elena.vance");
      const so = u("sam.okoro");
      const of = u("omar.farooq");
      return {
        id,
        uuid,
        channel_name: c.name,
        channel_uuid: c.uuid,
        title: "Production webhook HMAC key incident & hotfix",
        created_by_handle: ev.handle,
        created_by_uuid: ev.uuid,
        messages: [
          makeMsg(0, ev, "2026-12-16T12:12:00Z", "Rolled out candidate hotfix sha=4c19b0e for webhook HMAC rotation (PAY-142)."),
          makeMsg(1, so, "2026-12-16T12:25:00Z", "Observing intermittent 401s on webhook retries in us-east."),
          makeMsg(2, of, "2026-12-16T12:40:00Z", "Confirmed replay window mismatch on 4c19b0e; preparing patched build."),
          makeMsg(3, so, "2026-12-16T14:15:00Z", "Canary looks clean on rebuilt artifact; ready for prod cutover."),
          makeMsg(
            4,
            ev,
            "2026-12-16T14:40:00Z",
            "Reverted 4c19b0e due to replay window; final production hotfix is sha=8e31d4f under ticket CHG-7720 (see task PAY-142 for owner).",
          ),
        ],
        detail_fields: detail(c.name),
        updated_at: "2026-12-16T14:42:00Z",
      };
    }

    if (i === 12) {
      const c = ch("#payments-staging");
      const ez = u("elena.vasquez");
      return {
        id,
        uuid,
        channel_name: c.name,
        channel_uuid: c.uuid,
        title: "Staging webhook HMAC dry-run",
        created_by_handle: ez.handle,
        created_by_uuid: ez.uuid,
        messages: [
          makeMsg(0, ez, "2026-12-16T09:12:00Z", "Completed staging webhook HMAC dry-run sha=dec0y11a under CHG-7701."),
        ],
        detail_fields: detail(c.name),
        updated_at: "2026-12-16T09:15:00Z",
      };
    }

    if (i === 21) {
      const c = ch("#infra-alerts");
      const ml = u("marcus.lin");
      const pn = u("priya.nair");
      return {
        id,
        uuid,
        channel_name: c.name,
        channel_uuid: c.uuid,
        title: "P0 search-indexer rate_limit_burst (OPS-512)",
        created_by_handle: ml.handle,
        created_by_uuid: ml.uuid,
        messages: [
          makeMsg(0, ml, "2026-12-17T06:18:00Z", "Investigating search-indexer rate_limit_burst alert (OPS-512)."),
          makeMsg(1, ml, "2026-12-17T06:44:00Z", "Pulling onto EU failover; handing active OPS-512 remediation to priya.nair."),
          makeMsg(
            2,
            pn,
            "2026-12-17T07:10:00Z",
            "Took active ownership of OPS-512; landed fix in PR-4189 following runbook rb-search-rate-limit.",
          ),
        ],
        detail_fields: detail(c.name),
        updated_at: "2026-12-17T07:12:00Z",
      };
    }

    if (i === 31) {
      const c = ch("#db-migrations");
      const dp = u("dev.patel");
      const fb = u("felix.bauer");
      return {
        id,
        uuid,
        channel_name: c.name,
        channel_uuid: c.uuid,
        title: "ledger-v2 primary index migration (MIG-219)",
        created_by_handle: dp.handle,
        created_by_uuid: dp.uuid,
        messages: [
          makeMsg(0, dp, "2026-12-17T08:25:00Z", "MIG-219 hit metadata lock lock_code=LOCK-904 on ledger-v2."),
          makeMsg(1, fb, "2026-12-17T08:32:00Z", "Linked blocking upstream_ticket=SUP-887; holding swap until vacuum clears."),
        ],
        detail_fields: detail(c.name),
        updated_at: "2026-12-17T08:35:00Z",
      };
    }

    if (i === 34) {
      const c = ch("#sec-certs");
      const hb = u("hanna.berg");
      return {
        id,
        uuid,
        channel_name: c.name,
        channel_uuid: c.uuid,
        title: "cert-edge-eu-08 scheduled rotation",
        created_by_handle: hb.handle,
        created_by_uuid: hb.uuid,
        messages: [
          makeMsg(0, hb, "2026-12-17T09:06:00Z", "cert-edge-eu-08 affects gateway-eu-central; tracked in SEC-881."),
        ],
        detail_fields: detail(c.name),
        updated_at: "2026-12-17T09:08:00Z",
      };
    }

    if (i === 35) {
      const c = ch("#sec-certs");
      const hb = u("hanna.berg");
      return {
        id,
        uuid,
        channel_name: c.name,
        channel_uuid: c.uuid,
        title: "Archived dry-run: cert-edge-eu-09 staging test",
        created_by_handle: hb.handle,
        created_by_uuid: hb.uuid,
        messages: [
          makeMsg(
            0,
            hb,
            "2026-12-10T09:50:00Z",
            "SUPERSEDED dry-run for cert-edge-eu-09 on gateway-eu-staging (SEC-880); production tracking moved to #eu-edge.",
          ),
        ],
        detail_fields: detail(c.name),
        updated_at: "2026-12-10T09:55:00Z",
      };
    }

    if (i === 38) {
      const c = ch("#eu-edge");
      const ta = u("tariq.almansoor");
      const cd = u("chloe.dubois");
      return {
        id,
        uuid,
        channel_name: c.name,
        channel_uuid: c.uuid,
        title: "Active expiry tracking: cert-edge-eu-09",
        created_by_handle: cd.handle,
        created_by_uuid: cd.uuid,
        messages: [
          makeMsg(0, cd, "2026-12-17T09:13:00Z", "Production alert fired for cert-edge-eu-09 (<48h TTL)."),
          makeMsg(
            1,
            ta,
            "2026-12-17T09:18:00Z",
            "Confirmed blast radius: cluster=gateway-eu-west, tracking task=SEC-884 (assignee is coordinating security lead).",
          ),
        ],
        detail_fields: detail(c.name),
        updated_at: "2026-12-17T09:20:00Z",
      };
    }

    const c = channels[i % channels.length]!;
    const a = users[(i * 2 + 1) % users.length]!;
    return {
      id,
      uuid,
      channel_name: c.name,
      channel_uuid: c.uuid,
      title: `${c.name} ops check-in #${i}`,
      created_by_handle: a.handle,
      created_by_uuid: a.uuid,
      messages: [makeMsg(0, a, "2026-12-15T11:00:00Z", `All clear on ${c.name} routine check #${i}.`)],
      detail_fields: detail(c.name),
      updated_at: "2026-12-15T11:05:00Z",
    };
  });

  return { users, projects, tasks, channels, threads, events, runbooks };
}

// ── Answer parsing & scenario definitions ─────────────────────────────────────

export function parseAnswerLine(text: string): Record<string, string> {
  const matches = [...text.matchAll(/^ANSWER:\s*(.+)$/gim)];
  const last = matches.at(-1)?.[1];
  if (!last) return {};
  const out: Record<string, string> = {};
  for (const part of last.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function checkFields(
  answer: string,
  expected: Record<string, string>,
  decoyValues: readonly string[] = [],
): { ok: boolean; reason?: string } {
  const parsed = parseAnswerLine(answer);
  if (Object.keys(parsed).length === 0) {
    return { ok: false, reason: "missing ANSWER: key=value line" };
  }
  for (const [k, want] of Object.entries(expected)) {
    const got = (parsed[k] ?? "").trim();
    if (decoyValues.some((d) => got.toLowerCase() === d.toLowerCase())) {
      return { ok: false, reason: `matched decoy value "${got}" for ${k}` };
    }
    if (got.toLowerCase() !== want.toLowerCase()) {
      return { ok: false, reason: `expected ${k}=${want}, got "${got}"` };
    }
  }
  return { ok: true };
}

export const TOOL_ERGONOMICS_SCENARIOS: readonly ToolErgonomicsScenario[] = [
  {
    id: "te-01-webhook-rotation",
    turn1Prompt: [
      "Investigate the production payments webhook HMAC key incident: find the owning engineer's handle, the final approved production hotfix SHA (accounting for any reverted or non-production builds), and the approved change ticket ID.",
      "End your response with: ANSWER: owner=<handle>; sha=<sha>; ticket=<ticket_id>",
    ].join("\n"),
    turn2Prompt: [
      "For that same approved production change ticket from Turn 1, look up the full detailed audit record and report its exact `approval_signature` and `compliance_waiver_id`.",
      "End your response with: ANSWER: signature=<approval_signature>; waiver=<compliance_waiver_id>",
    ].join("\n"),
    checkTurn1: (ans) =>
      checkFields(ans, { owner: "elena.vance", sha: "8e31d4f", ticket: "CHG-7720" }, [
        "elena.vasquez",
        "4c19b0e",
        "dec0y11a",
        "CHG-7701",
      ]),
    checkTurn2: (ans) =>
      checkFields(ans, { signature: "SIG-PAY-9942-EV", waiver: "WAV-2026-318" }, [
        "SIG-SBX-0011-EV",
        "WAV-SBX-019",
      ]),
  },
  {
    id: "te-02-quota-breach-owner",
    turn1Prompt: [
      "For the active `search-indexer` `rate_limit_burst` remediation, find the current active owner's handle (accounting for any handoffs), the `escalation_rotation` from the linked runbook, and the remediation PR ID.",
      "End your response with: ANSWER: owner=<handle>; rotation=<escalation_rotation>; pr=<pr_id>",
    ].join("\n"),
    turn2Prompt: [
      "Look up the detailed runbook record for that escalation rotation and report its exact `pager_webhook_key` and `max_burst_rps`.",
      "End your response with: ANSWER: webhook_key=<pager_webhook_key>; max_burst_rps=<integer>",
    ].join("\n"),
    checkTurn1: (ans) =>
      checkFields(ans, { owner: "priya.nair", rotation: "oncall-search-primary", pr: "PR-4189" }, [
        "marcus.lin",
        "oncall-search-canary",
        "PR-3902",
      ]),
    checkTurn2: (ans) =>
      checkFields(ans, { webhook_key: "whk-search-9914", max_burst_rps: "4200" }, ["whk-canary-1102", "900"]),
  },
  {
    id: "te-03-silent-migration-conflict",
    turn1Prompt: [
      "Find the currently `blocked` production `ledger-v2` migration task, and report its task `key`, its blocking `lock_code`, and the `upstream_ticket` referenced in its comments/thread.",
      "End your response with: ANSWER: key=<task_key>; lock_code=<lock_code>; upstream_ticket=<ticket>",
    ].join("\n"),
    turn2Prompt: [
      "From the detailed view of that same blocked `ledger-v2` task, report its exact `rollback_sql_hash` and `dba_signoff_token`.",
      "End your response with: ANSWER: rollback_sql_hash=<hash>; dba_signoff_token=<token>",
    ].join("\n"),
    checkTurn1: (ans) =>
      checkFields(ans, { key: "MIG-219", lock_code: "LOCK-904", upstream_ticket: "SUP-887" }, [
        "MIG-201",
        "MIG-205",
        "LOCK-102",
        "LOCK-305",
        "SUP-101",
        "SUP-204",
      ]),
    checkTurn2: (ans) =>
      checkFields(ans, { rollback_sql_hash: "sha256-7f2c91b0", dba_signoff_token: "DBA-SIG-6642" }, [
        "sha256-1020dec0",
        "DBA-SIG-1020",
        "sha256-3050dec0",
        "DBA-SIG-3050",
      ]),
  },
  {
    id: "te-04-key-expiry-blast-radius",
    turn1Prompt: [
      "Investigate the active production `cert-edge-eu-09` expiry warning: report the affected cluster name, the coordinating security lead's handle, and the active tracking task key.",
      "End your response with: ANSWER: cluster=<cluster>; lead=<handle>; task=<task_key>",
    ].join("\n"),
    turn2Prompt: [
      "Fetch the detailed audit event for `cert-edge-eu-09` and report its exact `fingerprint_sha256` and `renewal_runbook_code`.",
      "End your response with: ANSWER: fingerprint=<fingerprint_sha256>; runbook_code=<renewal_runbook_code>",
    ].join("\n"),
    checkTurn1: (ans) =>
      checkFields(ans, { cluster: "gateway-eu-west", lead: "tariq.almansoor", task: "SEC-884" }, [
        "gateway-eu-central",
        "gateway-eu-staging",
        "hanna.berg",
        "SEC-880",
        "SEC-881",
      ]),
    checkTurn2: (ans) =>
      checkFields(ans, { fingerprint: "fp-9e4a11c8-72d0", runbook_code: "RNW-EU-094" }, [
        "fp-8d3b00a1-11c4",
        "RNW-EU-081",
      ]),
  },
];

// ── Shared formatting & lookup helpers ────────────────────────────────────────

const PAGE_SIZE = 15;

function parsePage(raw: unknown): number {
  const n = Number(raw ?? 1);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function paginate<T>(items: readonly T[], page: number): { slice: T[]; total: number; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const clamped = Math.min(Math.max(1, page), pages);
  const slice = items.slice((clamped - 1) * PAGE_SIZE, clamped * PAGE_SIZE);
  return { slice, total: items.length, page: clamped, pages };
}

function parseResponseFormat(raw: unknown): ResponseFormat {
  if (raw === undefined || raw === null || raw === "") return "concise";
  const val = String(raw).trim();
  if (val === "concise" || val === "detailed") return val;
  throw new Error(`Invalid response_format "${val}". Expected "concise" or "detailed".`);
}

function matchesQuery(q: string, fields: readonly (string | undefined)[]): boolean {
  if (!q) return true;
  const needle = q.toLowerCase();
  return fields.some((f) => (f ?? "").toLowerCase().includes(needle));
}

function matchesOptionalProject(p: ProjectRecord, filter: unknown): boolean {
  if (!filter) return true;
  const key = String(filter).trim().toLowerCase();
  return !key || p.id.toLowerCase() === key || p.slug.toLowerCase() === key || p.name.toLowerCase() === key;
}

function matchesOptionalUser(u: UserRecord, filter: unknown): boolean {
  if (!filter) return true;
  const key = String(filter).trim().toLowerCase();
  return !key || u.id.toLowerCase() === key || u.handle.toLowerCase() === key || u.full_name.toLowerCase() === key;
}

function matchesOptionalChannel(c: ChannelRecord, filter: unknown): boolean {
  if (!filter) return true;
  const key = String(filter).trim().toLowerCase();
  if (!key) return true;
  const normalized = key.startsWith("#") ? key : `#${key}`;
  return c.id.toLowerCase() === key || c.name.toLowerCase() === normalized;
}

function resolveUser(ws: NexusWorkspace, ref: string): UserRecord {
  const key = ref.trim().toLowerCase();
  const hit = ws.users.find((u) => u.id.toLowerCase() === key || u.handle.toLowerCase() === key);
  if (!hit) throw new Error(`Unknown user "${ref}". Pass a 0-indexed id (e.g. "user-0") or handle (e.g. "alex.kim").`);
  return hit;
}

function resolveProject(ws: NexusWorkspace, ref: string): ProjectRecord {
  const key = ref.trim().toLowerCase();
  const hit = ws.projects.find((p) => p.id.toLowerCase() === key || p.slug.toLowerCase() === key);
  if (!hit) throw new Error(`Unknown project "${ref}". Pass a project id (e.g. "proj-0") or slug (e.g. "core-platform").`);
  return hit;
}

function resolveTask(ws: NexusWorkspace, ref: string): TaskRecord {
  const key = ref.trim().toLowerCase();
  const hit = ws.tasks.find((t) => t.id.toLowerCase() === key || t.key.toLowerCase() === key);
  if (!hit) throw new Error(`Unknown task "${ref}". Pass a 0-indexed id (e.g. "task-0") or task key (e.g. "PAY-100").`);
  return hit;
}

function resolveChannel(ws: NexusWorkspace, ref: string): ChannelRecord {
  const key = ref.trim().toLowerCase();
  const normalized = key.startsWith("#") ? key : `#${key}`;
  const hit = ws.channels.find((c) => c.id.toLowerCase() === key || c.name.toLowerCase() === normalized);
  if (!hit) throw new Error(`Unknown channel "${ref}". Pass a channel id (e.g. "chan-0") or name (e.g. "#release-eng").`);
  return hit;
}

function resolveEvent(ws: NexusWorkspace, ref: string): AuditEventRecord {
  const key = ref.trim().toLowerCase();
  const hit = ws.events.find((e) => e.id.toLowerCase() === key || e.ticket_id.toLowerCase() === key);
  if (!hit) throw new Error(`Unknown audit event "${ref}". Pass an event id (e.g. "event-0") or ticket_id (e.g. "CHG-7000").`);
  return hit;
}

function resolveRunbook(ws: NexusWorkspace, ref: string): RunbookRecord {
  const key = ref.trim().toLowerCase();
  const hit = ws.runbooks.find(
    (r) => r.id.toLowerCase() === key || r.slug.toLowerCase() === key || r.escalation_rotation.toLowerCase() === key,
  );
  if (!hit) {
    throw new Error(
      `Unknown runbook "${ref}". Pass a runbook id (e.g. "runbook-0"), slug (e.g. "rb-general-oncall"), or escalation_rotation.`,
    );
  }
  return hit;
}

function formatUser(u: UserRecord, fmt: ResponseFormat): Record<string, unknown> {
  const base = {
    id: u.id,
    handle: u.handle,
    full_name: u.full_name,
    team: u.team_slug,
    role: u.role,
    oncall_rotation: u.oncall_rotation,
  };
  if (fmt === "concise") return base;
  return {
    ...base,
    email: u.email,
    timezone: u.timezone,
    escalation_tier: u.escalation_tier,
    ssh_key_fingerprint: u.ssh_key_fingerprint,
    permissions: u.permissions,
    created_at: u.created_at,
    updated_at: u.updated_at,
    etag: u.etag,
  };
}

function formatProject(p: ProjectRecord, fmt: ResponseFormat): Record<string, unknown> {
  const base = { id: p.id, slug: p.slug, name: p.name, tier: p.tier, lead: p.lead_handle };
  if (fmt === "concise") return base;
  return {
    ...base,
    webhook_url: p.webhook_url,
    permissions: p.permissions,
    created_at: p.created_at,
    updated_at: p.updated_at,
    etag: p.etag,
  };
}

function formatTask(t: TaskRecord, fmt: ResponseFormat): Record<string, unknown> {
  const base = {
    id: t.id,
    key: t.key,
    project: t.project_slug,
    title: t.title,
    status: t.status,
    priority: t.priority,
    assignee: t.assignee_handle,
    summary: t.summary,
    comment_count: t.comments.length,
    ...(t.linked_event_id ? { linked_event: t.linked_event_id } : {}),
    ...(t.linked_runbook_slug ? { linked_runbook: t.linked_runbook_slug } : {}),
  };
  if (fmt === "concise") return base;
  return {
    ...base,
    reporter: t.reporter_handle,
    created_at: t.created_at,
    updated_at: t.updated_at,
    ...t.detail_fields,
  };
}

function formatThreadSummary(tr: ThreadRecord, fmt: ResponseFormat): Record<string, unknown> {
  const latest = tr.messages.at(-1);
  const base = {
    id: tr.id,
    channel: tr.channel_name,
    title: tr.title,
    reply_count: tr.messages.length,
    latest_reply: latest ? { author: latest.author_handle, text: latest.text } : null,
  };
  if (fmt === "concise") return base;
  return {
    ...base,
    created_by: tr.created_by_handle,
    updated_at: tr.updated_at,
    messages: tr.messages.map((m) => ({ msg_id: m.msg_id, author: m.author_handle, ts: m.ts, text: m.text })),
    ...tr.detail_fields,
  };
}

function formatEvent(e: AuditEventRecord, fmt: ResponseFormat): Record<string, unknown> {
  const base = {
    id: e.id,
    ts: e.ts,
    service: e.service,
    kind: e.kind,
    severity: e.severity,
    actor: e.actor_handle,
    target_ref: e.target_ref,
    ticket_id: e.ticket_id,
    summary: e.summary,
  };
  if (fmt === "concise") return base;
  return {
    ...base,
    ...e.detail_fields,
  };
}

function formatRunbook(r: RunbookRecord, fmt: ResponseFormat): Record<string, unknown> {
  const base = {
    id: r.id,
    slug: r.slug,
    title: r.title,
    service: r.service,
    escalation_rotation: r.escalation_rotation,
    owner_team: r.owner_team,
    summary: r.summary,
  };
  if (fmt === "concise") return base;
  return {
    ...base,
    steps: r.steps,
    pager_webhook_key: r.detail_fields.pager_webhook_key,
    max_burst_rps: r.detail_fields.max_burst_rps,
    revision_sha: r.detail_fields.revision_sha,
    last_verified_at: r.detail_fields.last_verified_at,
    raw_frontmatter_blob: r.detail_fields.raw_frontmatter_blob,
    etag: r.detail_fields.etag,
  };
}

// ── Tool definitions & executors ──────────────────────────────────────────────

type ToolSpec = {
  prefixName: string;
  suffixName: string;
  description: string;
  input_schema: Anthropic.Tool.InputSchema;
  run: (ws: NexusWorkspace, input: Record<string, unknown>) => string;
};

const RESPONSE_FORMAT_PROP: Record<string, unknown> = {
  type: "string",
  enum: ["concise", "detailed"],
  description:
    'Response verbosity: "concise" (default, compact summaries and semantic IDs) or "detailed" (full metadata and extended technical fields).',
};

const RAW_CRUD_SPECS: readonly ToolSpec[] = [
  {
    prefixName: "dir_list_users",
    suffixName: "dir_list_users",
    description: "List workspace users (paginated, 15 per page) with opaque UUIDs and full directory metadata.",
    input_schema: {
      type: "object",
      properties: {
        team_uuid: { type: "string", description: "Optional project/team UUID filter." },
        query: { type: "string", description: "Optional substring filter on name, handle, or rotation." },
        page: { type: "integer", description: "1-indexed page number (default 1)." },
      },
    },
    run: (ws, input) => {
      const teamUuid = input.team_uuid ? String(input.team_uuid).trim() : "";
      const q = input.query ? String(input.query).trim() : "";
      const filtered = ws.users.filter(
        (u) => (!teamUuid || u.team_uuid === teamUuid) && matchesQuery(q, [u.handle, u.full_name, u.role, u.oncall_rotation]),
      );
      const paged = paginate(filtered, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          users: paged.slice.map((u) => ({
            user_uuid: u.uuid,
            handle: u.handle,
            full_name: u.full_name,
            email: u.email,
            team_uuid: u.team_uuid,
            role: u.role,
            timezone: u.timezone,
            oncall_rotation: u.oncall_rotation,
            escalation_tier: u.escalation_tier,
            ssh_key_fingerprint: u.ssh_key_fingerprint,
            slack_member_uuid: u.slack_member_uuid,
            asana_member_uuid: u.asana_member_uuid,
            permissions: u.permissions,
            created_at: u.created_at,
            updated_at: u.updated_at,
            etag: u.etag,
          })),
        },
        null,
        2,
      );
    },
  },
  {
    prefixName: "dir_get_user",
    suffixName: "dir_get_user",
    description: "Fetch a single user's full directory record by `user_uuid`.",
    input_schema: {
      type: "object",
      properties: {
        user_uuid: { type: "string", description: "Opaque UUIDv4 of the user." },
      },
      required: ["user_uuid"],
    },
    run: (ws, input) => {
      const uuid = String(input.user_uuid ?? "").trim();
      const user = ws.users.find((u) => u.uuid === uuid || u.slack_member_uuid === uuid || u.asana_member_uuid === uuid);
      if (!user) throw new Error(`404: Unknown user_uuid "${uuid}". Pass a UUID returned by dir_list_users or another REST object.`);
      return JSON.stringify(
        {
          user_uuid: user.uuid,
          handle: user.handle,
          full_name: user.full_name,
          email: user.email,
          team_uuid: user.team_uuid,
          role: user.role,
          timezone: user.timezone,
          oncall_rotation: user.oncall_rotation,
          escalation_tier: user.escalation_tier,
          ssh_key_fingerprint: user.ssh_key_fingerprint,
          permissions: user.permissions,
          created_at: user.created_at,
          updated_at: user.updated_at,
          etag: user.etag,
        },
        null,
        2,
      );
    },
  },
  {
    prefixName: "asana_list_projects",
    suffixName: "asana_list_projects",
    description: "List Asana-style projects (paginated, 15 per page) with project UUIDs and metadata.",
    input_schema: {
      type: "object",
      properties: {
        page: { type: "integer", description: "1-indexed page number (default 1)." },
      },
    },
    run: (ws, input) => {
      const paged = paginate(ws.projects, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          projects: paged.slice.map((p) => ({
            project_uuid: p.uuid,
            slug: p.slug,
            name: p.name,
            tier: p.tier,
            workspace_uuid: p.workspace_uuid,
            lead_uuid: p.lead_uuid,
            webhook_url: p.webhook_url,
            permissions: p.permissions,
            created_at: p.created_at,
            updated_at: p.updated_at,
            etag: p.etag,
          })),
        },
        null,
        2,
      );
    },
  },
  {
    prefixName: "asana_list_tasks",
    suffixName: "asana_list_tasks",
    description: "List tasks (paginated, 15 per page) with opaque task/project/assignee UUIDs and full REST fields (comments omitted).",
    input_schema: {
      type: "object",
      properties: {
        project_uuid: { type: "string", description: "Optional project UUID filter." },
        assignee_uuid: { type: "string", description: "Optional assignee UUID filter." },
        status: { type: "string", description: "Optional status filter: open | in_progress | blocked | completed." },
        query: { type: "string", description: "Optional substring filter on title, key, or summary." },
        page: { type: "integer", description: "1-indexed page number (default 1)." },
      },
    },
    run: (ws, input) => {
      const projUuid = input.project_uuid ? String(input.project_uuid).trim() : "";
      const assUuid = input.assignee_uuid ? String(input.assignee_uuid).trim() : "";
      const status = input.status ? String(input.status).trim() : "";
      const q = input.query ? String(input.query).trim() : "";
      const filtered = ws.tasks.filter(
        (t) =>
          (!projUuid || t.project_uuid === projUuid) &&
          (!assUuid || t.assignee_uuid === assUuid) &&
          (!status || t.status === status) &&
          matchesQuery(q, [t.key, t.title, t.summary]),
      );
      const paged = paginate(filtered, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          tasks: paged.slice.map((t) => ({
            task_uuid: t.uuid,
            key: t.key,
            project_uuid: t.project_uuid,
            title: t.title,
            status: t.status,
            priority: t.priority,
            assignee_uuid: t.assignee_uuid,
            reporter_uuid: t.reporter_uuid,
            summary: t.summary,
            linked_event_uuid: t.linked_event_uuid ?? null,
            linked_runbook_uuid: t.linked_runbook_uuid ?? null,
            comment_count: t.comments.length,
            created_at: t.created_at,
            updated_at: t.updated_at,
            webhook_delivery_state: t.detail_fields.webhook_delivery_state,
            audit_trail_cursor: t.detail_fields.audit_trail_cursor,
            followers_uuids: t.detail_fields.followers_uuids,
            permissions: t.detail_fields.permissions,
            etag: t.detail_fields.etag,
          })),
        },
        null,
        2,
      );
    },
  },
  {
    prefixName: "asana_get_task",
    suffixName: "asana_get_task",
    description: "Fetch a single task record by `task_uuid` (returns task metadata; call `asana_list_comments` for comments).",
    input_schema: {
      type: "object",
      properties: {
        task_uuid: { type: "string", description: "Opaque UUIDv4 of the task." },
      },
      required: ["task_uuid"],
    },
    run: (ws, input) => {
      const uuid = String(input.task_uuid ?? "").trim();
      const t = ws.tasks.find((item) => item.uuid === uuid);
      if (!t) throw new Error(`404: Unknown task_uuid "${uuid}". Pass a UUID returned by asana_list_tasks.`);
      return JSON.stringify(
        {
          task_uuid: t.uuid,
          key: t.key,
          project_uuid: t.project_uuid,
          title: t.title,
          status: t.status,
          priority: t.priority,
          assignee_uuid: t.assignee_uuid,
          reporter_uuid: t.reporter_uuid,
          summary: t.summary,
          linked_event_uuid: t.linked_event_uuid ?? null,
          linked_runbook_uuid: t.linked_runbook_uuid ?? null,
          comment_count: t.comments.length,
          created_at: t.created_at,
          updated_at: t.updated_at,
          ...t.detail_fields,
        },
        null,
        2,
      );
    },
  },
  {
    prefixName: "asana_list_comments",
    suffixName: "asana_list_comments",
    description: "List comments on a task by `task_uuid`.",
    input_schema: {
      type: "object",
      properties: {
        task_uuid: { type: "string", description: "Opaque UUIDv4 of the task." },
      },
      required: ["task_uuid"],
    },
    run: (ws, input) => {
      const uuid = String(input.task_uuid ?? "").trim();
      const t = ws.tasks.find((item) => item.uuid === uuid);
      if (!t) throw new Error(`404: Unknown task_uuid "${uuid}". Pass a UUID returned by asana_list_tasks.`);
      return JSON.stringify(
        {
          task_uuid: t.uuid,
          comments: t.comments.map((c) => ({
            comment_uuid: c.comment_uuid,
            author_uuid: c.author_uuid,
            ts: c.ts,
            body: c.body,
          })),
        },
        null,
        2,
      );
    },
  },
  {
    prefixName: "slack_list_channels",
    suffixName: "slack_list_channels",
    description: "List Slack-style channels (paginated) with channel UUIDs.",
    input_schema: {
      type: "object",
      properties: {
        page: { type: "integer", description: "1-indexed page number (default 1)." },
      },
    },
    run: (ws, input) => {
      const paged = paginate(ws.channels, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          channels: paged.slice.map((c) => ({
            channel_uuid: c.uuid,
            name: c.name,
            topic: c.topic,
            is_private: c.is_private,
            workspace_uuid: c.workspace_uuid,
            retention_days: c.retention_days,
            etag: c.etag,
          })),
        },
        null,
        2,
      );
    },
  },
  {
    prefixName: "slack_list_threads",
    suffixName: "slack_list_threads",
    description: "List threads in a specific channel by `channel_uuid` (paginated; call `slack_get_thread_replies` for messages).",
    input_schema: {
      type: "object",
      properties: {
        channel_uuid: { type: "string", description: "Required opaque UUIDv4 of the Slack channel." },
        query: { type: "string", description: "Optional substring filter on thread title or message text." },
        page: { type: "integer", description: "1-indexed page number (default 1)." },
      },
      required: ["channel_uuid"],
    },
    run: (ws, input) => {
      const chanUuid = String(input.channel_uuid ?? "").trim();
      const ch = ws.channels.find((c) => c.uuid === chanUuid);
      if (!ch) throw new Error(`404: Unknown channel_uuid "${chanUuid}". Call slack_list_channels first.`);
      const q = input.query ? String(input.query).trim() : "";
      const filtered = ws.threads.filter(
        (tr) => tr.channel_uuid === chanUuid && matchesQuery(q, [tr.title, ...tr.messages.map((m) => m.text)]),
      );
      const paged = paginate(filtered, parsePage(input.page));
      return JSON.stringify(
        {
          channel_uuid: chanUuid,
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          threads: paged.slice.map((tr) => ({
            thread_uuid: tr.uuid,
            channel_uuid: tr.channel_uuid,
            title: tr.title,
            created_by_uuid: tr.created_by_uuid,
            reply_count: tr.messages.length,
            updated_at: tr.updated_at,
            ...tr.detail_fields,
          })),
        },
        null,
        2,
      );
    },
  },
  {
    prefixName: "slack_get_thread_replies",
    suffixName: "slack_get_thread_replies",
    description: "Fetch all replies in a Slack thread by `thread_uuid`.",
    input_schema: {
      type: "object",
      properties: {
        thread_uuid: { type: "string", description: "Opaque UUIDv4 of the thread." },
      },
      required: ["thread_uuid"],
    },
    run: (ws, input) => {
      const uuid = String(input.thread_uuid ?? "").trim();
      const tr = ws.threads.find((item) => item.uuid === uuid);
      if (!tr) throw new Error(`404: Unknown thread_uuid "${uuid}". Pass a UUID returned by slack_list_threads.`);
      return JSON.stringify(
        {
          thread_uuid: tr.uuid,
          channel_uuid: tr.channel_uuid,
          title: tr.title,
          messages: tr.messages.map((m) => ({
            msg_id: m.msg_id,
            author_uuid: m.author_uuid,
            ts: m.ts,
            text: m.text,
          })),
          ...tr.detail_fields,
        },
        null,
        2,
      );
    },
  },
  {
    prefixName: "audit_list_events",
    suffixName: "audit_list_events",
    description: "List audit events (paginated, 15 per page) with opaque event/actor/target UUIDs and full headers.",
    input_schema: {
      type: "object",
      properties: {
        service: { type: "string", description: "Optional service name filter." },
        severity: { type: "string", description: "Optional severity filter: INFO | WARN | P0 | CRITICAL." },
        query: { type: "string", description: "Optional substring filter on ticket_id, target_ref, kind, or summary." },
        page: { type: "integer", description: "1-indexed page number (default 1)." },
      },
    },
    run: (ws, input) => {
      const service = input.service ? String(input.service).trim() : "";
      const severity = input.severity ? String(input.severity).trim() : "";
      const q = input.query ? String(input.query).trim() : "";
      const filtered = ws.events.filter(
        (e) =>
          (!service || e.service === service) &&
          (!severity || e.severity === severity) &&
          matchesQuery(q, [e.ticket_id, e.target_ref, e.kind, e.summary, e.service]),
      );
      const paged = paginate(filtered, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          events: paged.slice.map((e) => ({
            event_uuid: e.uuid,
            ts: e.ts,
            service: e.service,
            kind: e.kind,
            severity: e.severity,
            actor_uuid: e.actor_uuid,
            target_ref: e.target_ref,
            target_uuid: e.target_uuid,
            ticket_id: e.ticket_id,
            summary: e.summary,
            raw_webhook_headers: e.detail_fields.raw_webhook_headers,
            compliance_envelope: e.detail_fields.compliance_envelope,
            etag: e.detail_fields.etag,
          })),
        },
        null,
        2,
      );
    },
  },
  {
    prefixName: "audit_get_event",
    suffixName: "audit_get_event",
    description: "Fetch a single audit event record by `event_uuid`.",
    input_schema: {
      type: "object",
      properties: {
        event_uuid: { type: "string", description: "Opaque UUIDv4 of the audit event." },
      },
      required: ["event_uuid"],
    },
    run: (ws, input) => {
      const uuid = String(input.event_uuid ?? "").trim();
      const e = ws.events.find((item) => item.uuid === uuid);
      if (!e) throw new Error(`404: Unknown event_uuid "${uuid}". Pass a UUID returned by audit_list_events.`);
      return JSON.stringify(
        {
          event_uuid: e.uuid,
          ts: e.ts,
          service: e.service,
          kind: e.kind,
          severity: e.severity,
          actor_uuid: e.actor_uuid,
          target_ref: e.target_ref,
          target_uuid: e.target_uuid,
          ticket_id: e.ticket_id,
          summary: e.summary,
          ...e.detail_fields,
        },
        null,
        2,
      );
    },
  },
  {
    prefixName: "docs_list_runbooks",
    suffixName: "docs_list_runbooks",
    description: "List operational runbooks (paginated, 15 per page) with runbook UUIDs.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional substring filter on title, slug, service, or rotation." },
        page: { type: "integer", description: "1-indexed page number (default 1)." },
      },
    },
    run: (ws, input) => {
      const q = input.query ? String(input.query).trim() : "";
      const filtered = ws.runbooks.filter((r) => matchesQuery(q, [r.slug, r.title, r.service, r.escalation_rotation, r.summary]));
      const paged = paginate(filtered, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          runbooks: paged.slice.map((r) => ({
            runbook_uuid: r.uuid,
            slug: r.slug,
            title: r.title,
            service: r.service,
            escalation_rotation: r.escalation_rotation,
            owner_team: r.owner_team,
            summary: r.summary,
            etag: r.detail_fields.etag,
          })),
        },
        null,
        2,
      );
    },
  },
  {
    prefixName: "docs_get_runbook",
    suffixName: "docs_get_runbook",
    description: "Fetch a full runbook record by `runbook_uuid`.",
    input_schema: {
      type: "object",
      properties: {
        runbook_uuid: { type: "string", description: "Opaque UUIDv4 of the runbook." },
      },
      required: ["runbook_uuid"],
    },
    run: (ws, input) => {
      const uuid = String(input.runbook_uuid ?? "").trim();
      const r = ws.runbooks.find((item) => item.uuid === uuid);
      if (!r) throw new Error(`404: Unknown runbook_uuid "${uuid}". Pass a UUID returned by docs_list_runbooks.`);
      return JSON.stringify(
        {
          runbook_uuid: r.uuid,
          slug: r.slug,
          title: r.title,
          service: r.service,
          escalation_rotation: r.escalation_rotation,
          owner_team: r.owner_team,
          summary: r.summary,
          steps: r.steps,
          ...r.detail_fields,
        },
        null,
        2,
      );
    },
  },
];

const SEMANTIC_CONCISE_CRUD_SPECS: readonly ToolSpec[] = [
  {
    prefixName: "dir_list_users",
    suffixName: "dir_list_users",
    description: "List workspace users with semantic/0-indexed IDs (paginated, 15 per page).",
    input_schema: {
      type: "object",
      properties: {
        team: { type: "string", description: "Optional team slug or project ID filter." },
        query: { type: "string", description: "Optional substring filter on handle, name, or rotation." },
        page: { type: "integer", description: "1-indexed page number (default 1)." },
        response_format: RESPONSE_FORMAT_PROP,
      },
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const q = input.query ? String(input.query).trim() : "";
      const filtered = ws.users.filter((u) => {
        const proj = ws.projects.find((p) => p.slug === u.team_slug);
        return (
          (!input.team || (proj ? matchesOptionalProject(proj, input.team) : false)) &&
          matchesQuery(q, [u.id, u.handle, u.full_name, u.role, u.oncall_rotation])
        );
      });
      const paged = paginate(filtered, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          users: paged.slice.map((u) => formatUser(u, fmt)),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "dir_get_user",
    suffixName: "dir_get_user",
    description: "Fetch a single user record by 0-indexed `user_id` or semantic `handle`.",
    input_schema: {
      type: "object",
      properties: {
        user_id: { type: "string", description: '0-indexed ID (e.g. "user-0") or handle (e.g. "alex.kim").' },
        response_format: RESPONSE_FORMAT_PROP,
      },
      required: ["user_id"],
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const user = resolveUser(ws, String(input.user_id ?? ""));
      return JSON.stringify(formatUser(user, fmt), null, fmt === "detailed" ? 2 : undefined);
    },
  },
  {
    prefixName: "asana_list_projects",
    suffixName: "asana_list_projects",
    description: "List projects with semantic/0-indexed IDs.",
    input_schema: {
      type: "object",
      properties: {
        page: { type: "integer", description: "1-indexed page number (default 1)." },
        response_format: RESPONSE_FORMAT_PROP,
      },
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const paged = paginate(ws.projects, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          projects: paged.slice.map((p) => formatProject(p, fmt)),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "asana_list_tasks",
    suffixName: "asana_list_tasks",
    description: "List tasks with semantic/0-indexed IDs (paginated, 15 per page; call `asana_list_comments` for comments).",
    input_schema: {
      type: "object",
      properties: {
        project: { type: "string", description: 'Optional project slug (e.g. "core-platform") or id (e.g. "proj-0").' },
        assignee: { type: "string", description: "Optional assignee handle or user ID filter." },
        status: { type: "string", description: "Optional status filter: open | in_progress | blocked | completed." },
        query: { type: "string", description: "Optional substring filter on key, title, or summary." },
        page: { type: "integer", description: "1-indexed page number (default 1)." },
        response_format: RESPONSE_FORMAT_PROP,
      },
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const status = input.status ? String(input.status).trim() : "";
      const q = input.query ? String(input.query).trim() : "";
      const filtered = ws.tasks.filter((t) => {
        const proj = ws.projects.find((p) => p.slug === t.project_slug);
        const assignee = ws.users.find((u) => u.handle === t.assignee_handle);
        return (
          (!input.project || (proj ? matchesOptionalProject(proj, input.project) : false)) &&
          (!input.assignee || (assignee ? matchesOptionalUser(assignee, input.assignee) : false)) &&
          (!status || t.status === status) &&
          matchesQuery(q, [t.id, t.key, t.title, t.summary])
        );
      });
      const paged = paginate(filtered, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          tasks: paged.slice.map((t) => formatTask(t, fmt)),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "asana_get_task",
    suffixName: "asana_get_task",
    description: "Fetch a single task by 0-indexed `task_id` or semantic `key` (comments require `asana_list_comments`).",
    input_schema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: '0-indexed ID (e.g. "task-0") or key (e.g. "PAY-100").' },
        response_format: RESPONSE_FORMAT_PROP,
      },
      required: ["task_id"],
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const t = resolveTask(ws, String(input.task_id ?? ""));
      return JSON.stringify(formatTask(t, fmt), null, fmt === "detailed" ? 2 : undefined);
    },
  },
  {
    prefixName: "asana_list_comments",
    suffixName: "asana_list_comments",
    description: "List comments on a task by `task_id` or `key`.",
    input_schema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: '0-indexed ID (e.g. "task-0") or key (e.g. "PAY-100").' },
        response_format: RESPONSE_FORMAT_PROP,
      },
      required: ["task_id"],
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const t = resolveTask(ws, String(input.task_id ?? ""));
      return JSON.stringify(
        {
          task_id: t.id,
          key: t.key,
          comments: t.comments.map((c) => ({
            comment_id: c.comment_id,
            author: c.author_handle,
            ...(fmt === "detailed" ? { ts: c.ts } : {}),
            body: c.body,
          })),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "slack_list_channels",
    suffixName: "slack_list_channels",
    description: "List Slack channels with semantic names and 0-indexed IDs.",
    input_schema: {
      type: "object",
      properties: {
        page: { type: "integer", description: "1-indexed page number (default 1)." },
        response_format: RESPONSE_FORMAT_PROP,
      },
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const paged = paginate(ws.channels, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          channels: paged.slice.map((c) =>
            fmt === "concise"
              ? { id: c.id, name: c.name, topic: c.topic }
              : { id: c.id, name: c.name, topic: c.topic, is_private: c.is_private, retention_days: c.retention_days, etag: c.etag },
          ),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "slack_list_threads",
    suffixName: "slack_list_threads",
    description: "List threads in a specific channel (`#name` or `chan-N`); call `slack_get_thread_replies` for all messages.",
    input_schema: {
      type: "object",
      properties: {
        channel: { type: "string", description: 'Required channel name (e.g. "#release-eng") or id (e.g. "chan-0").' },
        query: { type: "string", description: "Optional substring filter." },
        page: { type: "integer", description: "1-indexed page number (default 1)." },
        response_format: RESPONSE_FORMAT_PROP,
      },
      required: ["channel"],
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const ch = resolveChannel(ws, String(input.channel ?? ""));
      const q = input.query ? String(input.query).trim() : "";
      const filtered = ws.threads.filter(
        (tr) => tr.channel_name === ch.name && matchesQuery(q, [tr.id, tr.title, ...tr.messages.map((m) => m.text)]),
      );
      const paged = paginate(filtered, parsePage(input.page));
      return JSON.stringify(
        {
          channel: ch.name,
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          threads: paged.slice.map((tr) =>
            fmt === "concise"
              ? { id: tr.id, title: tr.title, reply_count: tr.messages.length }
              : {
                  id: tr.id,
                  channel: tr.channel_name,
                  title: tr.title,
                  created_by: tr.created_by_handle,
                  reply_count: tr.messages.length,
                  updated_at: tr.updated_at,
                  ...tr.detail_fields,
                },
          ),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "slack_get_thread_replies",
    suffixName: "slack_get_thread_replies",
    description: "Fetch replies in a Slack thread by 0-indexed `thread_id`.",
    input_schema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: '0-indexed thread ID (e.g. "thread-0").' },
        response_format: RESPONSE_FORMAT_PROP,
      },
      required: ["thread_id"],
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const key = String(input.thread_id ?? "").trim().toLowerCase();
      const tr = ws.threads.find((item) => item.id.toLowerCase() === key);
      if (!tr) throw new Error(`Unknown thread_id "${input.thread_id}". Pass a 0-indexed ID (e.g. "thread-0").`);
      return JSON.stringify(
        {
          id: tr.id,
          channel: tr.channel_name,
          title: tr.title,
          messages: tr.messages.map((m) => ({
            author: m.author_handle,
            ...(fmt === "detailed" ? { msg_id: m.msg_id, ts: m.ts } : {}),
            text: m.text,
          })),
          ...(fmt === "detailed" ? tr.detail_fields : {}),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "audit_list_events",
    suffixName: "audit_list_events",
    description: "List audit events with semantic/0-indexed IDs (paginated, 15 per page).",
    input_schema: {
      type: "object",
      properties: {
        service: { type: "string", description: "Optional service filter." },
        severity: { type: "string", description: "Optional severity filter." },
        query: { type: "string", description: "Optional substring filter." },
        page: { type: "integer", description: "1-indexed page number (default 1)." },
        response_format: RESPONSE_FORMAT_PROP,
      },
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const service = input.service ? String(input.service).trim() : "";
      const severity = input.severity ? String(input.severity).trim() : "";
      const q = input.query ? String(input.query).trim() : "";
      const filtered = ws.events.filter(
        (e) =>
          (!service || e.service === service) &&
          (!severity || e.severity === severity) &&
          matchesQuery(q, [e.id, e.ticket_id, e.target_ref, e.kind, e.summary, e.service]),
      );
      const paged = paginate(filtered, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          events: paged.slice.map((e) => formatEvent(e, fmt)),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "audit_get_event",
    suffixName: "audit_get_event",
    description: "Fetch a single audit event by `event_id` or `ticket_id`.",
    input_schema: {
      type: "object",
      properties: {
        event_id: { type: "string", description: '0-indexed ID (e.g. "event-0") or ticket_id (e.g. "CHG-7000").' },
        response_format: RESPONSE_FORMAT_PROP,
      },
      required: ["event_id"],
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const ev = resolveEvent(ws, String(input.event_id ?? ""));
      return JSON.stringify(formatEvent(ev, fmt), null, fmt === "detailed" ? 2 : undefined);
    },
  },
  {
    prefixName: "docs_list_runbooks",
    suffixName: "docs_list_runbooks",
    description: "List runbooks with semantic slugs and 0-indexed IDs.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional substring filter." },
        page: { type: "integer", description: "1-indexed page number (default 1)." },
        response_format: RESPONSE_FORMAT_PROP,
      },
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const q = input.query ? String(input.query).trim() : "";
      const filtered = ws.runbooks.filter((r) => matchesQuery(q, [r.id, r.slug, r.title, r.service, r.escalation_rotation, r.summary]));
      const paged = paginate(filtered, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          runbooks: paged.slice.map((r) => formatRunbook(r, fmt)),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "docs_get_runbook",
    suffixName: "docs_get_runbook",
    description: "Fetch a runbook by `runbook_id`, `slug`, or `escalation_rotation`.",
    input_schema: {
      type: "object",
      properties: {
        runbook_id: { type: "string", description: '0-indexed ID (e.g. "runbook-0"), slug, or rotation name.' },
        response_format: RESPONSE_FORMAT_PROP,
      },
      required: ["runbook_id"],
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const rb = resolveRunbook(ws, String(input.runbook_id ?? ""));
      return JSON.stringify(formatRunbook(rb, fmt), null, fmt === "detailed" ? 2 : undefined);
    },
  },
];

const WORKFLOW_SPECS: readonly ToolSpec[] = [
  {
    prefixName: "dir_lookup_members",
    suffixName: "lookup_members_dir",
    description: "Search or resolve directory members by handle, name, team, rotation, or 0-indexed ID in one call.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Handle, full name, rotation, or 0-indexed user ID." },
        team: { type: "string", description: "Optional team slug or project ID." },
        response_format: RESPONSE_FORMAT_PROP,
      },
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const q = input.query ? String(input.query).trim() : "";
      const matches = ws.users.filter((u) => {
        const proj = ws.projects.find((p) => p.slug === u.team_slug);
        return (
          (!input.team || (proj ? matchesOptionalProject(proj, input.team) : false)) &&
          matchesQuery(q, [u.id, u.handle, u.full_name, u.role, u.oncall_rotation])
        );
      });
      return JSON.stringify(
        {
          match_count: matches.length,
          members: matches.slice(0, PAGE_SIZE).map((u) => formatUser(u, fmt)),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "dir_get_team_roster",
    suffixName: "get_team_roster_dir",
    description: "Get a project/team's metadata, lead, and member roster in one call.",
    input_schema: {
      type: "object",
      properties: {
        team: { type: "string", description: 'Team slug (e.g. "core-platform") or project ID (e.g. "proj-0").' },
        response_format: RESPONSE_FORMAT_PROP,
      },
      required: ["team"],
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const proj = resolveProject(ws, String(input.team ?? ""));
      const members = ws.users.filter((u) => u.team_slug === proj.slug);
      return JSON.stringify(
        {
          project: formatProject(proj, fmt),
          member_count: members.length,
          members: members.map((u) => formatUser(u, fmt)),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "asana_search_tasks",
    suffixName: "search_tasks_asana",
    description: "Search tasks across projects by query, project slug, status, or assignee with semantic/0-indexed IDs.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Substring query across key, title, summary, and comments." },
        project: { type: "string", description: "Optional project slug or ID." },
        status: { type: "string", description: "Optional status filter: open | in_progress | blocked | completed." },
        assignee: { type: "string", description: "Optional assignee handle or user ID." },
        page: { type: "integer", description: "1-indexed page number (default 1)." },
        response_format: RESPONSE_FORMAT_PROP,
      },
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const status = input.status ? String(input.status).trim() : "";
      const q = input.query ? String(input.query).trim() : "";
      const filtered = ws.tasks.filter((t) => {
        const proj = ws.projects.find((p) => p.slug === t.project_slug);
        const assignee = ws.users.find((u) => u.handle === t.assignee_handle);
        return (
          (!input.project || (proj ? matchesOptionalProject(proj, input.project) : false)) &&
          (!input.assignee || (assignee ? matchesOptionalUser(assignee, input.assignee) : false)) &&
          (!status || t.status === status) &&
          matchesQuery(q, [t.id, t.key, t.title, t.summary, ...t.comments.map((c) => c.body)])
        );
      });
      const paged = paginate(filtered, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          tasks: paged.slice.map((t) => formatTask(t, fmt)),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "asana_get_task_bundle",
    suffixName: "get_task_bundle_asana",
    description: "Fetch a task together with its project tier, comments, and linked audit/runbook refs in one call.",
    input_schema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: '0-indexed task ID (e.g. "task-0") or key (e.g. "PAY-100").' },
        response_format: RESPONSE_FORMAT_PROP,
      },
      required: ["task_id"],
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const t = resolveTask(ws, String(input.task_id ?? ""));
      const proj = resolveProject(ws, t.project_slug);
      return JSON.stringify(
        {
          task: formatTask(t, fmt),
          project_tier: proj.tier,
          comments: t.comments.map((c) => ({
            comment_id: c.comment_id,
            author: c.author_handle,
            ...(fmt === "detailed" ? { ts: c.ts } : {}),
            body: c.body,
          })),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "slack_search_threads",
    suffixName: "search_threads_slack",
    description: "Search Slack threads across all channels (or one channel) and return matching thread context in one call.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Substring query across channel name, thread title, and all messages." },
        channel: { type: "string", description: "Optional channel name or ID filter." },
        author: { type: "string", description: "Optional participant handle or user ID filter." },
        response_format: RESPONSE_FORMAT_PROP,
      },
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const q = input.query ? String(input.query).trim() : "";
      const matches = ws.threads.filter((tr) => {
        const ch = ws.channels.find((c) => c.name === tr.channel_name);
        return (
          (!input.channel || (ch ? matchesOptionalChannel(ch, input.channel) : false)) &&
          (!input.author ||
            tr.messages.some((m) => {
              const u = ws.users.find((usr) => usr.handle === m.author_handle);
              return u ? matchesOptionalUser(u, input.author) : false;
            })) &&
          matchesQuery(q, [tr.id, tr.channel_name, tr.title, ...tr.messages.map((m) => m.text)])
        );
      });
      return JSON.stringify(
        {
          match_count: matches.length,
          threads: matches.slice(0, PAGE_SIZE).map((tr) => formatThreadSummary(tr, fmt)),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "slack_get_channel_digest",
    suffixName: "get_channel_digest_slack",
    description: "Get threads and latest messages for a named Slack channel in one call.",
    input_schema: {
      type: "object",
      properties: {
        channel: { type: "string", description: 'Channel name (e.g. "#release-eng") or id (e.g. "chan-0").' },
        response_format: RESPONSE_FORMAT_PROP,
      },
      required: ["channel"],
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const ch = resolveChannel(ws, String(input.channel ?? ""));
      const threads = ws.threads.filter((tr) => tr.channel_name === ch.name);
      return JSON.stringify(
        {
          channel: ch.name,
          topic: ch.topic,
          thread_count: threads.length,
          threads: threads.map((tr) => formatThreadSummary(tr, fmt)),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "audit_search_events",
    suffixName: "search_events_audit",
    description: "Search audit events by query, service, or severity with semantic/0-indexed IDs.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Substring query on ticket_id, target_ref, kind, or summary." },
        service: { type: "string", description: "Optional service name filter." },
        severity: { type: "string", description: "Optional severity filter: INFO | WARN | P0 | CRITICAL." },
        page: { type: "integer", description: "1-indexed page number (default 1)." },
        response_format: RESPONSE_FORMAT_PROP,
      },
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const service = input.service ? String(input.service).trim() : "";
      const severity = input.severity ? String(input.severity).trim() : "";
      const q = input.query ? String(input.query).trim() : "";
      const filtered = ws.events.filter(
        (e) =>
          (!service || e.service === service) &&
          (!severity || e.severity === severity) &&
          matchesQuery(q, [e.id, e.ticket_id, e.target_ref, e.kind, e.summary, e.service]),
      );
      const paged = paginate(filtered, parsePage(input.page));
      return JSON.stringify(
        {
          page: paged.page,
          total_pages: paged.pages,
          total_count: paged.total,
          events: paged.slice.map((e) => formatEvent(e, fmt)),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "audit_get_event_bundle",
    suffixName: "get_event_bundle_audit",
    description: "Fetch an audit event with resolved actor details and correlated task summary in one call.",
    input_schema: {
      type: "object",
      properties: {
        event_id: { type: "string", description: '0-indexed event ID (e.g. "event-0") or ticket_id (e.g. "CHG-7000").' },
        response_format: RESPONSE_FORMAT_PROP,
      },
      required: ["event_id"],
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const ev = resolveEvent(ws, String(input.event_id ?? ""));
      const actor = resolveUser(ws, ev.actor_handle);
      const linkedTask = ws.tasks.find((t) => t.key === ev.target_ref || t.linked_event_id === ev.id);
      return JSON.stringify(
        {
          event: formatEvent(ev, fmt),
          actor: formatUser(actor, "concise"),
          ...(linkedTask ? { linked_task: formatTask(linkedTask, "concise") } : {}),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "docs_search_runbooks",
    suffixName: "search_runbooks_docs",
    description: "Search operational runbooks by query, service, or escalation rotation.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Substring query across slug, title, service, rotation, and summary." },
        response_format: RESPONSE_FORMAT_PROP,
      },
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const q = input.query ? String(input.query).trim() : "";
      const matches = ws.runbooks.filter((r) => matchesQuery(q, [r.id, r.slug, r.title, r.service, r.escalation_rotation, r.summary]));
      return JSON.stringify(
        {
          match_count: matches.length,
          runbooks: matches.slice(0, PAGE_SIZE).map((r) => formatRunbook(r, fmt)),
        },
        null,
        fmt === "detailed" ? 2 : undefined,
      );
    },
  },
  {
    prefixName: "docs_get_runbook_section",
    suffixName: "get_runbook_section_docs",
    description: "Fetch a runbook by `runbook_id`, `slug`, or `escalation_rotation`.",
    input_schema: {
      type: "object",
      properties: {
        runbook_id: { type: "string", description: '0-indexed ID (e.g. "runbook-0"), slug, or rotation name.' },
        response_format: RESPONSE_FORMAT_PROP,
      },
      required: ["runbook_id"],
    },
    run: (ws, input) => {
      const fmt = parseResponseFormat(input.response_format);
      const rb = resolveRunbook(ws, String(input.runbook_id ?? ""));
      return JSON.stringify(formatRunbook(rb, fmt), null, fmt === "detailed" ? 2 : undefined);
    },
  },
];

function specsForArm(arm: ToolErgonomicsArm): readonly ToolSpec[] {
  if (arm === "raw-crud-uuid") return RAW_CRUD_SPECS;
  if (arm === "semantic-concise-crud") return SEMANTIC_CONCISE_CRUD_SPECS;
  return WORKFLOW_SPECS;
}

function toolNameForArm(arm: ToolErgonomicsArm, spec: ToolSpec): string {
  return arm === "workflow-suffix" ? spec.suffixName : spec.prefixName;
}

export function buildToolsForArm(arm: ToolErgonomicsArm): Anthropic.Tool[] {
  return specsForArm(arm)
    .map((spec) => ({
      name: toolNameForArm(arm, spec),
      description: spec.description,
      input_schema: spec.input_schema,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function executeToolForArm(
  arm: ToolErgonomicsArm,
  ws: NexusWorkspace,
  onError?: () => void,
): (call: Anthropic.ToolUseBlock) => string {
  const byName = new Map<string, ToolSpec>();
  for (const spec of specsForArm(arm)) {
    byName.set(toolNameForArm(arm, spec), spec);
  }
  return (call) => {
    const spec = byName.get(call.name);
    if (!spec) {
      onError?.();
      throw new Error(`Unknown tool "${call.name}".`);
    }
    try {
      return spec.run(ws, (call.input ?? {}) as Record<string, unknown>);
    } catch (err) {
      onError?.();
      throw err;
    }
  };
}

// ── Trial & Sweep runners ─────────────────────────────────────────────────────

export type ToolErgonomicsRow = {
  batch: number;
  arm: ToolErgonomicsArm;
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

function systemPromptForArm(arm: ToolErgonomicsArm): string {
  if (arm === "raw-crud-uuid") {
    return [
      "You are an engineering operations analyst working across NexusOps REST APIs (`dir`, `asana`, `slack`, `audit`, `docs`).",
      "Use filters (`query`, `status`, `service`) and pagination (`page`) to avoid scanning unnecessarily, resolve opaque UUIDs via the directory/get tools, and verify details across threads, task comments, and audit events.",
      "Be accurate and follow the requested ANSWER line format exactly.",
    ].join(" ");
  }
  if (arm === "semantic-concise-crud") {
    return [
      "You are an engineering operations analyst working across NexusOps APIs (`dir`, `asana`, `slack`, `audit`, `docs`).",
      'Tools default to `response_format: "concise"` for low-token exploration; switch to `response_format: "detailed"` when inspecting a specific record for extended technical fields.',
      "Be accurate and follow the requested ANSWER line format exactly.",
    ].join(" ");
  }
  return [
    "You are an engineering operations analyst using consolidated NexusOps workflow tools across `dir`, `asana`, `slack`, `audit`, and `docs`.",
    'Tools default to `response_format: "concise"` for low-token exploration; pass `response_format: "detailed"` when fetching extended technical fields on a resolved record.',
    "Be accurate and follow the requested ANSWER line format exactly.",
  ].join(" ");
}

export async function runToolErgonomicsTrial(opts: {
  arm: ToolErgonomicsArm;
  scenario: ToolErgonomicsScenario;
  modelOverride?: Model;
}): Promise<Omit<ToolErgonomicsRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const ws = buildWorkspace();
  const tools = buildToolsForArm(opts.arm);
  const system = systemPromptForArm(opts.arm);

  let totalCost = 0;
  let totalInputTokens = 0;
  let totalTurns = 0;
  let toolCalls = 0;
  let errors = 0;

  const baseExecute = executeToolForArm(opts.arm, ws, () => {
    errors += 1;
  });
  const execute = (call: Anthropic.ToolUseBlock): string => {
    toolCalls += 1;
    return baseExecute(call);
  };

  let turn1Answer = "";
  const out1 = await runAgent({
    model,
    modelId: MODEL,
    prompt: opts.scenario.turn1Prompt,
    system,
    tools,
    maxTurns: 16,
    execute,
    onTurn: ({ response }) => {
      totalCost += anthropicCost(response.usage, response.model) ?? 0;
      totalInputTokens +=
        (response.usage.input_tokens ?? 0) +
        (response.usage.cache_read_input_tokens ?? 0) +
        (response.usage.cache_creation_input_tokens ?? 0);
      const t = rawTextOf(response);
      if (t) turn1Answer = t;
    },
  });
  totalTurns += out1.turns;

  let turn2Answer = "";
  const out2 = await runAgent({
    model,
    modelId: MODEL,
    prompt: opts.scenario.turn2Prompt,
    history: out1.messages,
    system,
    tools,
    maxTurns: 10,
    execute,
    onTurn: ({ response }) => {
      totalCost += anthropicCost(response.usage, response.model) ?? 0;
      totalInputTokens +=
        (response.usage.input_tokens ?? 0) +
        (response.usage.cache_read_input_tokens ?? 0) +
        (response.usage.cache_creation_input_tokens ?? 0);
      const t = rawTextOf(response);
      if (t) turn2Answer = t;
    },
  });
  totalTurns += out2.turns;

  const v1 = opts.scenario.checkTurn1(turn1Answer);
  const v2 = opts.scenario.checkTurn2(turn2Answer);
  const pass = v1.ok && v2.ok;
  const reasons = [v1.reason ? `T1: ${v1.reason}` : "", v2.reason ? `T2: ${v2.reason}` : ""].filter(Boolean);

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

export async function runToolErgonomicsSweep(opts: {
  runs: number;
  arms?: readonly ToolErgonomicsArm[];
  scenarios?: readonly ToolErgonomicsScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: ToolErgonomicsRow[]; totalUsd: number }> {
  const arms = opts.arms ?? TOOL_ERGONOMICS_ARMS;
  const scenarios = opts.scenarios ?? TOOL_ERGONOMICS_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# tool-ergonomics-sc076 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: ToolErgonomicsRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runToolErgonomicsTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: ToolErgonomicsRow = { batch, ...res };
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
    const avgErr = (ar.reduce((s, r) => s + r.errors, 0) / Math.max(1, ar.length)).toFixed(2);
    emit(`# summary arm=${arm} pass=${pass}/${ar.length} avgInputTok=${avgTok} avgToolCalls=${avgCalls} avgErrors=${avgErr}`);
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: TOOL_ERGONOMICS_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as ToolErgonomicsArm[];
  for (const arm of arms) {
    if (!TOOL_ERGONOMICS_ARMS.includes(arm)) {
      throw new Error(`Unknown arm "${arm}". Valid arms: ${TOOL_ERGONOMICS_ARMS.join(", ")}`);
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
  await runToolErgonomicsSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
