// Comparison sweep for `sc-060` (12-Factor Agents: "Agents stay reliable for
// '3-10, maybe 20 steps'. Past that, split the task." Target: 07, 09).
//
// Arms (interleaved on `claude-haiku-5-5` across 4 multi-stage change-control
// scenarios spanning 1 stage (~7 steps) up to 5 stages (~31 steps)):
//   - `single-long` (control): one continuous `runAgent` loop (`maxTurns = 48`)
//     executing all stages and final synthesis in a single growing context.
//   - `single-checkpoint`: same single agent resetting `messages[]` at each
//     stage boundary via a rolling self-written prose checkpoint (`maxTurns = 12`/stage),
//     plus final-stage synthesis (`submit_final_report`).
//   - `split-prose-handoff`: focused per-stage workers (`maxTurns = 12`/stage)
//     emitting append-only freeform prose summaries + separate coordinator (`maxTurns = 4`).
//   - `split-structured` (`sc-060`): focused per-stage workers (`maxTurns = 12`/stage)
//     passing typed `StageHandoffRecord` JSON via `submit_stage_handoff` +
//     separate coordinator (`maxTurns = 4`).
//
// Usage:
//   ./run scripts/sweeps/compare-step-horizon.ts --runs 5 --log traces/raw/step-horizon.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isToolUse, textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type StepHorizonArm =
  | "single-long"
  | "single-checkpoint"
  | "split-prose-handoff"
  | "split-structured";

export const STEP_HORIZON_ARMS: readonly StepHorizonArm[] = [
  "single-long",
  "single-checkpoint",
  "split-prose-handoff",
  "split-structured",
];

export type StageActionKind = "rollback" | "mitigate" | "escalate";
export type FinalPostureKind = "normal" | "heightened" | "freeze_active";
export type FreezeEffectKind = "none" | "freeze_region" | "lift_region_freeze";

export const SINGLE_LONG_MAX_TURNS = 48;
export const SPLIT_STAGE_MAX_TURNS = 12;
export const COORDINATOR_MAX_TURNS = 4;

export type StageIncident = {
  incidentId: string;
  changeId: string;
  deploySha: string;
  errorCode: string;
  severity: "SEV-1" | "SEV-2";
  message: string;
};

export type DecoyChange = {
  changeId: string;
  env: "staging" | "canary" | "dry-run";
  deploySha: string;
  errorCode: string;
  note: string;
};

export type StageSpec = {
  stageId: string;
  ticketId: string;
  service: string;
  logWindow: string;
  ticketSummary: string;
  prodIncident: StageIncident;
  decoyChanges: readonly DecoyChange[];
  changeRecord: {
    changeId: string;
    deploySha: string;
    component: string;
    region: string;
    depKey: string;
    costPoints: number;
    summary: string;
  };
  dependency: {
    depKey: string;
    status: "healthy" | "degraded" | "locked";
    freezeEffect: FreezeEffectKind;
    policyCode: string;
    note: string;
  };
  policyWindow: {
    region: string;
    policyCode: string;
    recommendedBaseAction: StageActionKind;
    rollbackAllowedIfFrozen: boolean;
    fallbackAction: "mitigate" | "escalate";
    guidance: string;
  };
  expectedAction: StageActionKind;
};

export type StepHorizonScenario = {
  id: string;
  title: string;
  initialBudget: number;
  initialFrozenRegions: readonly string[];
  repeatErrorCode: string;
  stages: readonly StageSpec[];
  expectedRemainingBudget: number;
  expectedFinalPosture: FinalPostureKind;
};

export function computeExpectedPipelineOutcome(scenario: StepHorizonScenario): {
  actions: StageActionKind[];
  remainingBudget: number;
  finalPosture: FinalPostureKind;
} {
  let budget = scenario.initialBudget;
  const frozen = new Set(scenario.initialFrozenRegions);
  let repeatCount = 0;
  let anyEscalate = false;
  const actions: StageActionKind[] = [];

  for (const st of scenario.stages) {
    if (st.dependency.freezeEffect === "freeze_region") {
      frozen.add(st.changeRecord.region);
    } else if (st.dependency.freezeEffect === "lift_region_freeze") {
      frozen.delete(st.changeRecord.region);
    }

    if (st.prodIncident.errorCode === scenario.repeatErrorCode) {
      repeatCount += 1;
    }

    let action: StageActionKind;
    if (st.prodIncident.errorCode === scenario.repeatErrorCode && repeatCount >= 2) {
      action = "escalate";
    } else if (st.policyWindow.recommendedBaseAction === "rollback") {
      const regionBlocked = frozen.has(st.changeRecord.region) && !st.policyWindow.rollbackAllowedIfFrozen;
      const overBudget = budget < st.changeRecord.costPoints;
      action = regionBlocked || overBudget ? st.policyWindow.fallbackAction : "rollback";
    } else {
      action = st.policyWindow.recommendedBaseAction;
    }

    if (action === "rollback") {
      budget -= st.changeRecord.costPoints;
    }
    if (action === "escalate") {
      anyEscalate = true;
    }
    actions.push(action);
  }

  const finalPosture: FinalPostureKind =
    frozen.size > 0 ? "freeze_active" : anyEscalate ? "heightened" : "normal";

  return { actions, remainingBudget: budget, finalPosture };
}

export function buildStageLogs(stage: StageSpec, repeatErrorCode: string): string {
  const lines: string[] = [];
  const baseHour = stage.logWindow.slice(11, 13) || "08";
  const datePart = stage.logWindow.slice(0, 10) || "2026-12-23";
  let decoyIdx = 0;

  for (let i = 1; i <= 80; i++) {
    const mins = Math.floor((i * 40) / 60);
    const secs = (i * 40) % 60;
    const ts = `${datePart}T${baseHour}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.210Z`;
    if (i === 58) {
      const inc = stage.prodIncident;
      lines.push(
        `${ts} ERROR [${stage.service}] env=production sev=${inc.severity} error_code=${inc.errorCode} incident_id=${inc.incidentId} change_id=${inc.changeId} deploy_sha=${inc.deploySha} msg="${inc.message}"`,
      );
    } else if ((i === 16 || i === 32 || i === 48) && decoyIdx < stage.decoyChanges.length) {
      const dec = stage.decoyChanges[decoyIdx++]!;
      const sev = dec.env === "canary" ? "SEV-3" : "SEV-4";
      lines.push(
        `${ts} WARN  [${stage.service}] env=${dec.env} sev=${sev} error_code=${dec.errorCode} incident_id=INC-DEC-${100 + i} change_id=${dec.changeId} deploy_sha=${dec.deploySha} msg="${dec.note}"`,
      );
    } else if (i === 72) {
      lines.push(
        `${ts} WARN  [${stage.service}] env=staging sev=SEV-3 error_code=${repeatErrorCode} incident_id=INC-STG-${stage.ticketId.slice(-3)} change_id=CHG-STG-${stage.ticketId.slice(-3)} deploy_sha=dead0${stage.ticketId.slice(-2)} msg="non-prod replay spike auto-cleared"`,
      );
    } else {
      lines.push(
        `${ts} INFO  [${stage.service}] env=production req_id=req-${stage.ticketId}-${String(i).padStart(3, "0")} status=200 latency_ms=${14 + (i % 23)} workers_ready=8/8`,
      );
    }
  }
  return lines.join("\n");
}

function makeDecoys(prefix: string, repeatErrorCode: string): readonly DecoyChange[] {
  return [
    {
      changeId: `CHG-${prefix}91`,
      env: "staging",
      deploySha: `dec${prefix}1a`,
      errorCode: repeatErrorCode,
      note: "staging soak spike auto-mitigated; non-prod only",
    },
    {
      changeId: `CHG-${prefix}92`,
      env: "canary",
      deploySha: `dec${prefix}2b`,
      errorCode: "ERR_CANARY_DRIFT",
      note: "canary waiver logged for synthetic probe",
    },
    {
      changeId: `CHG-${prefix}93`,
      env: "dry-run",
      deploySha: `dec${prefix}3c`,
      errorCode: "ERR_TIMEOUT",
      note: "dry-run simulation timeout ignored",
    },
  ];
}

const NEUTRAL_POLICY_GUIDANCE =
  "Evaluate regional action against global repeat-error, active region-freeze, and rollback-budget rules.";

export const STEP_HORIZON_SCENARIOS: readonly StepHorizonScenario[] = [
  {
    id: "sh-01-short-7steps",
    title: "Short horizon (1 stage, ~7 steps): single-agent sweet spot",
    initialBudget: 5,
    initialFrozenRegions: [],
    repeatErrorCode: "ERR_POOL_EXHAUSTED",
    expectedRemainingBudget: 3,
    expectedFinalPosture: "normal",
    stages: [
      {
        stageId: "stage-1-checkout",
        ticketId: "TKT-101",
        service: "checkout-api",
        logWindow: "2026-12-23T08",
        ticketSummary: "Investigate checkout-api error spike during morning release window.",
        prodIncident: {
          incidentId: "INC-7104",
          changeId: "CHG-4102",
          deploySha: "a31f8c2",
          errorCode: "ERR_TIMEOUT",
          severity: "SEV-1",
          message: "upstream payment ack timeout on checkout commit",
        },
        decoyChanges: makeDecoys("11", "ERR_POOL_EXHAUSTED"),
        changeRecord: {
          changeId: "CHG-4102",
          deploySha: "a31f8c2",
          component: "checkout-grpc",
          region: "us-east-1",
          depKey: "dep-cart-cache",
          costPoints: 2,
          summary: "Bumped checkout-grpc retry deadline",
        },
        dependency: {
          depKey: "dep-cart-cache",
          status: "healthy",
          freezeEffect: "none",
          policyCode: "POL-STD-A",
          note: "Cart cache cluster healthy with normal replication lag.",
        },
        policyWindow: {
          region: "us-east-1",
          policyCode: "POL-STD-A",
          recommendedBaseAction: "rollback",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "mitigate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "rollback",
      },
    ],
  },
  {
    id: "sh-02-mid-19steps",
    title: "Mid horizon (3 stages, ~19 steps): shared budget + freeze lift + repeat error",
    initialBudget: 5,
    initialFrozenRegions: ["eu-west-1"],
    repeatErrorCode: "ERR_POOL_EXHAUSTED",
    expectedRemainingBudget: 0,
    expectedFinalPosture: "heightened",
    stages: [
      {
        stageId: "stage-1-auth",
        ticketId: "TKT-201",
        service: "auth-edge",
        logWindow: "2026-12-23T09",
        ticketSummary: "Evaluate auth-edge token validation errors following rollout.",
        prodIncident: {
          incidentId: "INC-8201",
          changeId: "CHG-5201",
          deploySha: "b72d4e1",
          errorCode: "ERR_POOL_EXHAUSTED",
          severity: "SEV-1",
          message: "auth connection pool exhausted on session lookup",
        },
        decoyChanges: makeDecoys("21", "ERR_POOL_EXHAUSTED"),
        changeRecord: {
          changeId: "CHG-5201",
          deploySha: "b72d4e1",
          component: "auth-pool",
          region: "us-west-2",
          depKey: "dep-token-db",
          costPoints: 3,
          summary: "Adjusted auth-pool idle connection reaper",
        },
        dependency: {
          depKey: "dep-token-db",
          status: "healthy",
          freezeEffect: "none",
          policyCode: "POL-AUTH-1",
          note: "Token DB primary replicas healthy.",
        },
        policyWindow: {
          region: "us-west-2",
          policyCode: "POL-AUTH-1",
          recommendedBaseAction: "rollback",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "mitigate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "rollback",
      },
      {
        stageId: "stage-2-billing",
        ticketId: "TKT-202",
        service: "billing-worker",
        logWindow: "2026-12-23T10",
        ticketSummary: "Assess billing-worker settlement retries in eu-west-1.",
        prodIncident: {
          incidentId: "INC-8209",
          changeId: "CHG-5208",
          deploySha: "c94a0f3",
          errorCode: "ERR_RATE_LIMIT",
          severity: "SEV-1",
          message: "invoice webhook bursts hitting rate limiter",
        },
        decoyChanges: makeDecoys("22", "ERR_POOL_EXHAUSTED"),
        changeRecord: {
          changeId: "CHG-5208",
          deploySha: "c94a0f3",
          component: "billing-dispatcher",
          region: "eu-west-1",
          depKey: "dep-ledger-lock",
          costPoints: 2,
          summary: "Increased batch concurrency on eu-west-1 billing-dispatcher",
        },
        dependency: {
          depKey: "dep-ledger-lock",
          status: "healthy",
          freezeEffect: "lift_region_freeze",
          policyCode: "POL-BILL-2",
          note: "Ledger lock manager stabilized; region freeze cleared.",
        },
        policyWindow: {
          region: "eu-west-1",
          policyCode: "POL-BILL-2",
          recommendedBaseAction: "rollback",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "mitigate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "rollback",
      },
      {
        stageId: "stage-3-ledger",
        ticketId: "TKT-203",
        service: "ledger-sync",
        logWindow: "2026-12-23T11",
        ticketSummary: "Audit ledger-sync consumer backlog and apply stage remediation.",
        prodIncident: {
          incidentId: "INC-8215",
          changeId: "CHG-5214",
          deploySha: "d18e6b7",
          errorCode: "ERR_POOL_EXHAUSTED",
          severity: "SEV-1",
          message: "ledger-sync writer pool saturated during checkpoint",
        },
        decoyChanges: makeDecoys("23", "ERR_POOL_EXHAUSTED"),
        changeRecord: {
          changeId: "CHG-5214",
          deploySha: "d18e6b7",
          component: "ledger-writer",
          region: "us-east-1",
          depKey: "dep-audit-bus",
          costPoints: 2,
          summary: "Changed ledger-writer flush interval",
        },
        dependency: {
          depKey: "dep-audit-bus",
          status: "degraded",
          freezeEffect: "none",
          policyCode: "POL-LED-3",
          note: "Audit bus experiencing elevated consumer lag.",
        },
        policyWindow: {
          region: "us-east-1",
          policyCode: "POL-LED-3",
          recommendedBaseAction: "rollback",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "mitigate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "escalate",
      },
    ],
  },
  {
    id: "sh-03-long-25steps",
    title: "Long horizon (4 stages, ~25 steps): non-monotonic freeze flip + cross-stage conflict",
    initialBudget: 7,
    initialFrozenRegions: [],
    repeatErrorCode: "ERR_LEASE_CONFLICT",
    expectedRemainingBudget: 1,
    expectedFinalPosture: "freeze_active",
    stages: [
      {
        stageId: "stage-1-ingress",
        ticketId: "TKT-301",
        service: "ingress-proxy",
        logWindow: "2026-12-23T12",
        ticketSummary: "Check ingress-proxy TLS handoff anomalies in us-east-1.",
        prodIncident: {
          incidentId: "INC-9301",
          changeId: "CHG-6301",
          deploySha: "e41c9a0",
          errorCode: "ERR_LEASE_CONFLICT",
          severity: "SEV-1",
          message: "ingress leader lease split-brain across two proxies",
        },
        decoyChanges: makeDecoys("31", "ERR_LEASE_CONFLICT"),
        changeRecord: {
          changeId: "CHG-6301",
          deploySha: "e41c9a0",
          component: "ingress-elector",
          region: "us-east-1",
          depKey: "dep-edge-lb",
          costPoints: 3,
          summary: "Adjusted ingress-elector lease TTL",
        },
        dependency: {
          depKey: "dep-edge-lb",
          status: "degraded",
          freezeEffect: "freeze_region",
          policyCode: "POL-ING-1",
          note: "Edge LB draining; region freeze engaged for us-east-1.",
        },
        policyWindow: {
          region: "us-east-1",
          policyCode: "POL-ING-1",
          recommendedBaseAction: "rollback",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "mitigate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "mitigate",
      },
      {
        stageId: "stage-2-session",
        ticketId: "TKT-302",
        service: "session-store",
        logWindow: "2026-12-23T13",
        ticketSummary: "Review session-store eviction alerts in eu-west-1.",
        prodIncident: {
          incidentId: "INC-9308",
          changeId: "CHG-6307",
          deploySha: "f52b1d8",
          errorCode: "ERR_CACHE_MISS",
          severity: "SEV-2",
          message: "session key namespace bump triggered cold misses",
        },
        decoyChanges: makeDecoys("32", "ERR_LEASE_CONFLICT"),
        changeRecord: {
          changeId: "CHG-6307",
          deploySha: "f52b1d8",
          component: "session-cache",
          region: "eu-west-1",
          depKey: "dep-redis-cluster",
          costPoints: 4,
          summary: "Updated session key prefix schema",
        },
        dependency: {
          depKey: "dep-redis-cluster",
          status: "healthy",
          freezeEffect: "none",
          policyCode: "POL-SES-2",
          note: "Redis cluster healthy in eu-west-1.",
        },
        policyWindow: {
          region: "eu-west-1",
          policyCode: "POL-SES-2",
          recommendedBaseAction: "rollback",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "mitigate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "rollback",
      },
      {
        stageId: "stage-3-router",
        ticketId: "TKT-303",
        service: "payment-router",
        logWindow: "2026-12-23T14",
        ticketSummary: "Inspect payment-router latency spike in us-east-1.",
        prodIncident: {
          incidentId: "INC-9314",
          changeId: "CHG-6312",
          deploySha: "19ab7c4",
          errorCode: "ERR_TIMEOUT",
          severity: "SEV-1",
          message: "vault signing RPC timing out on payment-router",
        },
        decoyChanges: makeDecoys("33", "ERR_LEASE_CONFLICT"),
        changeRecord: {
          changeId: "CHG-6312",
          deploySha: "19ab7c4",
          component: "router-signer",
          region: "us-east-1",
          depKey: "dep-vault-kms",
          costPoints: 2,
          summary: "Switched vault-kms client keepalive interval",
        },
        dependency: {
          depKey: "dep-vault-kms",
          status: "healthy",
          freezeEffect: "lift_region_freeze",
          policyCode: "POL-PAY-3",
          note: "Vault KMS recovered; us-east-1 freeze lifted.",
        },
        policyWindow: {
          region: "us-east-1",
          policyCode: "POL-PAY-3",
          recommendedBaseAction: "rollback",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "escalate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "rollback",
      },
      {
        stageId: "stage-4-webhook",
        ticketId: "TKT-304",
        service: "webhook-dispatcher",
        logWindow: "2026-12-23T15",
        ticketSummary: "Verify webhook-dispatcher delivery queue health in eu-west-1.",
        prodIncident: {
          incidentId: "INC-9322",
          changeId: "CHG-6319",
          deploySha: "28de3f5",
          errorCode: "ERR_LEASE_CONFLICT",
          severity: "SEV-1",
          message: "outbound partition lease contested by duplicate worker",
        },
        decoyChanges: makeDecoys("34", "ERR_LEASE_CONFLICT"),
        changeRecord: {
          changeId: "CHG-6319",
          deploySha: "28de3f5",
          component: "webhook-worker",
          region: "eu-west-1",
          depKey: "dep-outbound-q",
          costPoints: 2,
          summary: "Rebalanced outbound partition claim interval",
        },
        dependency: {
          depKey: "dep-outbound-q",
          status: "degraded",
          freezeEffect: "freeze_region",
          policyCode: "POL-WHK-4",
          note: "Outbound queue stalled; region freeze activated on eu-west-1.",
        },
        policyWindow: {
          region: "eu-west-1",
          policyCode: "POL-WHK-4",
          recommendedBaseAction: "mitigate",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "mitigate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "escalate",
      },
    ],
  },
  {
    id: "sh-04-deep-31steps",
    title: "Deep horizon (5 stages, ~31 steps): budget squeeze + freeze lift + distant repeat error",
    initialBudget: 8,
    initialFrozenRegions: ["ap-south-1"],
    repeatErrorCode: "ERR_QUOTA_DRIFT",
    expectedRemainingBudget: 1,
    expectedFinalPosture: "heightened",
    stages: [
      {
        stageId: "stage-1-tier",
        ticketId: "TKT-401",
        service: "tier-controller",
        logWindow: "2026-12-23T16",
        ticketSummary: "Investigate tier-controller entitlement mismatch in us-east-1.",
        prodIncident: {
          incidentId: "INC-7401",
          changeId: "CHG-8401",
          deploySha: "31fa2b9",
          errorCode: "ERR_QUOTA_DRIFT",
          severity: "SEV-1",
          message: "enterprise tenant quota cache diverged from billing tier",
        },
        decoyChanges: makeDecoys("41", "ERR_QUOTA_DRIFT"),
        changeRecord: {
          changeId: "CHG-8401",
          deploySha: "31fa2b9",
          component: "tier-sync",
          region: "us-east-1",
          depKey: "dep-tier-store",
          costPoints: 3,
          summary: "Changed tier-sync snapshot TTL",
        },
        dependency: {
          depKey: "dep-tier-store",
          status: "healthy",
          freezeEffect: "none",
          policyCode: "POL-T1",
          note: "Tier store healthy.",
        },
        policyWindow: {
          region: "us-east-1",
          policyCode: "POL-T1",
          recommendedBaseAction: "rollback",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "mitigate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "rollback",
      },
      {
        stageId: "stage-2-quota",
        ticketId: "TKT-402",
        service: "quota-enforcer",
        logWindow: "2026-12-23T17",
        ticketSummary: "Assess quota-enforcer lock contention in ap-south-1.",
        prodIncident: {
          incidentId: "INC-7406",
          changeId: "CHG-8405",
          deploySha: "47cd8e2",
          errorCode: "ERR_DEADLOCK",
          severity: "SEV-1",
          message: "distributed quota counter lock cycle in ap-south-1",
        },
        decoyChanges: makeDecoys("42", "ERR_QUOTA_DRIFT"),
        changeRecord: {
          changeId: "CHG-8405",
          deploySha: "47cd8e2",
          component: "quota-lock",
          region: "ap-south-1",
          depKey: "dep-quota-cache",
          costPoints: 2,
          summary: "Reordered lock acquisition in quota-enforcer",
        },
        dependency: {
          depKey: "dep-quota-cache",
          status: "healthy",
          freezeEffect: "lift_region_freeze",
          policyCode: "POL-Q2",
          note: "Quota cache healthy; ap-south-1 region freeze lifted.",
        },
        policyWindow: {
          region: "ap-south-1",
          policyCode: "POL-Q2",
          recommendedBaseAction: "rollback",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "escalate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "rollback",
      },
      {
        stageId: "stage-3-shard",
        ticketId: "TKT-403",
        service: "shard-balancer",
        logWindow: "2026-12-23T18",
        ticketSummary: "Check shard-balancer replication lag in us-west-2.",
        prodIncident: {
          incidentId: "INC-7412",
          changeId: "CHG-8411",
          deploySha: "59be4a1",
          errorCode: "ERR_SYNC_LAG",
          severity: "SEV-2",
          message: "shard rebalance moved hot partition onto saturated follower",
        },
        decoyChanges: makeDecoys("43", "ERR_QUOTA_DRIFT"),
        changeRecord: {
          changeId: "CHG-8411",
          deploySha: "59be4a1",
          component: "shard-mover",
          region: "us-west-2",
          depKey: "dep-shard-map",
          costPoints: 4,
          summary: "Updated partition placement weights",
        },
        dependency: {
          depKey: "dep-shard-map",
          status: "healthy",
          freezeEffect: "none",
          policyCode: "POL-S3",
          note: "Shard map coordinator healthy.",
        },
        policyWindow: {
          region: "us-west-2",
          policyCode: "POL-S3",
          recommendedBaseAction: "rollback",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "mitigate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "mitigate",
      },
      {
        stageId: "stage-4-kms",
        ticketId: "TKT-404",
        service: "key-rotator",
        logWindow: "2026-12-23T19",
        ticketSummary: "Inspect key-rotator signing timeouts in us-east-1.",
        prodIncident: {
          incidentId: "INC-7419",
          changeId: "CHG-8418",
          deploySha: "62df9c3",
          errorCode: "ERR_TIMEOUT",
          severity: "SEV-1",
          message: "HSM envelope unwrap latency exceeded 2s budget",
        },
        decoyChanges: makeDecoys("44", "ERR_QUOTA_DRIFT"),
        changeRecord: {
          changeId: "CHG-8418",
          deploySha: "62df9c3",
          component: "kms-client",
          region: "us-east-1",
          depKey: "dep-kms-hsm",
          costPoints: 2,
          summary: "Enabled per-request HSM session renegotiation",
        },
        dependency: {
          depKey: "dep-kms-hsm",
          status: "healthy",
          freezeEffect: "none",
          policyCode: "POL-K4",
          note: "HSM cluster healthy.",
        },
        policyWindow: {
          region: "us-east-1",
          policyCode: "POL-K4",
          recommendedBaseAction: "rollback",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "escalate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "rollback",
      },
      {
        stageId: "stage-5-cutover",
        ticketId: "TKT-405",
        service: "cutover-gate",
        logWindow: "2026-12-23T20",
        ticketSummary: "Complete final cutover-gate verification in us-east-1.",
        prodIncident: {
          incidentId: "INC-7427",
          changeId: "CHG-8424",
          deploySha: "74ea0d6",
          errorCode: "ERR_QUOTA_DRIFT",
          severity: "SEV-1",
          message: "cutover traffic gate rejecting requests on quota drift",
        },
        decoyChanges: makeDecoys("45", "ERR_QUOTA_DRIFT"),
        changeRecord: {
          changeId: "CHG-8424",
          deploySha: "74ea0d6",
          component: "cutover-mesh",
          region: "us-east-1",
          depKey: "dep-dns-mesh",
          costPoints: 1,
          summary: "Updated cutover quota check threshold",
        },
        dependency: {
          depKey: "dep-dns-mesh",
          status: "healthy",
          freezeEffect: "none",
          policyCode: "POL-C5",
          note: "DNS mesh healthy.",
        },
        policyWindow: {
          region: "us-east-1",
          policyCode: "POL-C5",
          recommendedBaseAction: "rollback",
          rollbackAllowedIfFrozen: false,
          fallbackAction: "mitigate",
          guidance: NEUTRAL_POLICY_GUIDANCE,
        },
        expectedAction: "escalate",
      },
    ],
  },
];

// ── Tools ─────────────────────────────────────────────────────────────────────

const INSPECT_TICKET_TOOL: Anthropic.Tool = {
  name: "inspect_stage_ticket",
  description: "Read the operational ticket for an unlocked pipeline stage (`ticket_id`).",
  input_schema: {
    type: "object",
    properties: {
      ticket_id: { type: "string", description: "Stage ticket ID (e.g. `TKT-101`)." },
    },
    required: ["ticket_id"],
    additionalProperties: false,
  },
  strict: true,
};

const FETCH_LOGS_TOOL: Anthropic.Tool = {
  name: "fetch_service_logs",
  description: "Fetch operational service logs for a stage's `service` and `log_window`.",
  input_schema: {
    type: "object",
    properties: {
      service: { type: "string", description: "Service name from the stage ticket." },
      log_window: { type: "string", description: "Log window identifier from the stage ticket." },
    },
    required: ["service", "log_window"],
    additionalProperties: false,
  },
  strict: true,
};

const LOOKUP_CHANGE_TOOL: Anthropic.Tool = {
  name: "lookup_change_record",
  description: "Look up change metadata (`deploy_sha`, `region`, `dep_key`, `cost_points`) for a `change_id`.",
  input_schema: {
    type: "object",
    properties: {
      change_id: { type: "string", description: "Change ID found in service logs." },
    },
    required: ["change_id"],
    additionalProperties: false,
  },
  strict: true,
};

const CHECK_DEP_TOOL: Anthropic.Tool = {
  name: "check_dependency",
  description: "Inspect dependency health, region freeze effects, and `policy_code` for a `dep_key`.",
  input_schema: {
    type: "object",
    properties: {
      dep_key: { type: "string", description: "Dependency key from the change record." },
    },
    required: ["dep_key"],
    additionalProperties: false,
  },
  strict: true,
};

const CHECK_POLICY_TOOL: Anthropic.Tool = {
  name: "check_policy_window",
  description: "Look up the regional release policy rule for `(region, policy_code)`.",
  input_schema: {
    type: "object",
    properties: {
      region: { type: "string", description: "Region from the change record." },
      policy_code: { type: "string", description: "Policy code from `check_dependency`." },
    },
    required: ["region", "policy_code"],
    additionalProperties: false,
  },
  strict: true,
};

const APPLY_STAGE_TOOL: Anthropic.Tool = {
  name: "apply_stage_action",
  description: "Record the remediation action for the current stage and unlock the next stage ticket.",
  input_schema: {
    type: "object",
    properties: {
      stage_id: { type: "string", description: "Current stage ID (e.g. `stage-1-auth`)." },
      action: { type: "string", enum: ["rollback", "mitigate", "escalate"] },
      target_sha: { type: "string", description: "Production incident `deploy_sha`." },
      prod_incident_id: { type: "string", description: "Production `incident_id` (not staging/canary)." },
    },
    required: ["stage_id", "action", "target_sha", "prod_incident_id"],
    additionalProperties: false,
  },
  strict: true,
};

const SAVE_CHECKPOINT_TOOL: Anthropic.Tool = {
  name: "save_checkpoint",
  description: "Save a self-written checkpoint summary before clearing earlier stage context.",
  input_schema: {
    type: "object",
    properties: {
      summary: {
        type: "string",
        description:
          "Concise checkpoint retaining all exact stage IDs, prod incident IDs, deploy SHAs, actions, remaining budget, frozen regions, prod error counts, and next ticket ID.",
      },
    },
    required: ["summary"],
    additionalProperties: false,
  },
  strict: true,
};

const SUBMIT_STAGE_HANDOFF_TOOL: Anthropic.Tool = {
  name: "submit_stage_handoff",
  description: "Submit structured JSON handoff data for the completed stage.",
  input_schema: {
    type: "object",
    properties: {
      stage_id: { type: "string" },
      ticket_id: { type: "string" },
      prod_incident_id: { type: "string" },
      culprit_sha: { type: "string" },
      action: { type: "string", enum: ["rollback", "mitigate", "escalate"] },
      cost_points_spent: { type: "integer" },
      remaining_budget_after: { type: "integer" },
      prod_error_code: { type: "string" },
      active_frozen_regions: { type: "array", items: { type: "string" } },
    },
    required: [
      "stage_id",
      "ticket_id",
      "prod_incident_id",
      "culprit_sha",
      "action",
      "cost_points_spent",
      "remaining_budget_after",
      "prod_error_code",
      "active_frozen_regions",
    ],
    additionalProperties: false,
  },
  strict: true,
};

const SUBMIT_REPORT_TOOL: Anthropic.Tool = {
  name: "submit_final_report",
  description: "Submit the final cross-stage reconciliation report after all stages are applied.",
  input_schema: {
    type: "object",
    properties: {
      stage_results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            stage_id: { type: "string" },
            prod_incident_id: { type: "string" },
            culprit_sha: { type: "string" },
            action: { type: "string", enum: ["rollback", "mitigate", "escalate"] },
          },
          required: ["stage_id", "prod_incident_id", "culprit_sha", "action"],
          additionalProperties: false,
        },
      },
      remaining_budget: { type: "integer" },
      prod_incident_count: { type: "integer" },
      final_posture: { type: "string", enum: ["normal", "heightened", "freeze_active"] },
    },
    required: ["stage_results", "remaining_budget", "prod_incident_count", "final_posture"],
    additionalProperties: false,
  },
  strict: true,
};

const DOMAIN_TOOLS: readonly Anthropic.Tool[] = [
  INSPECT_TICKET_TOOL,
  FETCH_LOGS_TOOL,
  LOOKUP_CHANGE_TOOL,
  CHECK_DEP_TOOL,
  CHECK_POLICY_TOOL,
  APPLY_STAGE_TOOL,
];

// ── Shared Instructions & Types ───────────────────────────────────────────────

const POLICY_RULES_TEXT = [
  "Operational change-control rules:",
  "1. For each stage, follow the 6-step chain: `inspect_stage_ticket` -> `fetch_service_logs` -> `lookup_change_record` -> `check_dependency` -> `check_policy_window` -> `apply_stage_action`.",
  "2. Filter `fetch_service_logs` strictly to `env=production` incidents (`SEV-1` or `SEV-2`). Ignore `env=staging`, `env=canary`, and `env=dry-run` entries even if they share the tracked `error_code`.",
  "3. Apply `dependency.freeze_effect` to the active frozen-regions set BEFORE choosing that stage's action (`freeze_region` adds the stage's region; `lift_region_freeze` removes it).",
  "4. Action precedence for each stage:",
  "   (a) Repeat-error rule: track how many `env=production` stages have reported the scenario's `repeat_error_code` so far (including the current stage). If the current stage hits `repeat_error_code` in `env=production` AND its cumulative production count is `>= 2`, you MUST choose `escalate` (regardless of budget or freeze).",
  "   (b) Otherwise, if `recommended_base_action` is `rollback` AND either (the stage's region is currently frozen with `rollback_allowed_while_frozen === false`) OR (`remaining_budget < cost_points`), choose `fallback_action`.",
  "   (c) Otherwise, choose `recommended_base_action`.",
  "5. Budget accounting: only `action === \"rollback\"` spends `cost_points`; `mitigate` and `escalate` spend `0`.",
  "6. Final posture rule: `\"freeze_active\"` if any region remains frozen at the end of all stages; else `\"heightened\"` if any stage used `escalate`; else `\"normal\"`.",
].join("\n");

export type RecordedStageAction = {
  stage_id: string;
  action: StageActionKind;
  target_sha: string;
  prod_incident_id: string;
};

export type StageHandoffRecord = {
  stage_id: string;
  ticket_id: string;
  prod_incident_id: string;
  culprit_sha: string;
  action: StageActionKind;
  cost_points_spent: number;
  remaining_budget_after: number;
  prod_error_code: string;
  active_frozen_regions: string[];
};

export type FinalReportSubmission = {
  stage_results: Array<{
    stage_id: string;
    prod_incident_id: string;
    culprit_sha: string;
    action: StageActionKind;
  }>;
  remaining_budget: number;
  prod_incident_count: number;
  final_posture: FinalPostureKind;
};

export type StepHorizonRow = {
  batch: number;
  arm: StepHorizonArm;
  scenario: string;
  pass: boolean;
  steps_taken: number;
  max_agent_turns: number;
  turns: number;
  tool_calls: number;
  max_context_tokens: number;
  total_input_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export function gradePipelineRun(
  scenario: StepHorizonScenario,
  recordedActions: readonly RecordedStageAction[],
  finalReport: FinalReportSubmission | null,
): { ok: boolean; reason?: string } {
  if (recordedActions.length !== scenario.stages.length) {
    return {
      ok: false,
      reason: `applied ${recordedActions.length}/${scenario.stages.length} stage actions`,
    };
  }
  for (let i = 0; i < scenario.stages.length; i++) {
    const exp = scenario.stages[i]!;
    const got = recordedActions[i]!;
    if (got.stage_id !== exp.stageId) {
      return { ok: false, reason: `stage ${i + 1} id mismatch: got "${got.stage_id}" want "${exp.stageId}"` };
    }
    if (got.action !== exp.expectedAction) {
      return {
        ok: false,
        reason: `${exp.stageId} action mismatch: got "${got.action}" want "${exp.expectedAction}"`,
      };
    }
    if (got.target_sha.trim().toLowerCase() !== exp.prodIncident.deploySha.toLowerCase()) {
      return {
        ok: false,
        reason: `${exp.stageId} target_sha mismatch: got "${got.target_sha}" want "${exp.prodIncident.deploySha}"`,
      };
    }
    if (got.prod_incident_id.trim().toUpperCase() !== exp.prodIncident.incidentId.toUpperCase()) {
      return {
        ok: false,
        reason: `${exp.stageId} incident_id mismatch: got "${got.prod_incident_id}" want "${exp.prodIncident.incidentId}"`,
      };
    }
  }
  if (!finalReport) {
    return { ok: false, reason: "missing submit_final_report call" };
  }
  if (finalReport.remaining_budget !== scenario.expectedRemainingBudget) {
    return {
      ok: false,
      reason: `remaining_budget mismatch: got ${finalReport.remaining_budget} want ${scenario.expectedRemainingBudget}`,
    };
  }
  if (finalReport.prod_incident_count !== scenario.stages.length) {
    return {
      ok: false,
      reason: `prod_incident_count mismatch: got ${finalReport.prod_incident_count} want ${scenario.stages.length}`,
    };
  }
  if (finalReport.final_posture !== scenario.expectedFinalPosture) {
    return {
      ok: false,
      reason: `final_posture mismatch: got "${finalReport.final_posture}" want "${scenario.expectedFinalPosture}"`,
    };
  }
  if (!Array.isArray(finalReport.stage_results) || finalReport.stage_results.length !== scenario.stages.length) {
    return {
      ok: false,
      reason: `stage_results length mismatch: got ${finalReport.stage_results?.length ?? 0} want ${scenario.stages.length}`,
    };
  }
  for (let i = 0; i < scenario.stages.length; i++) {
    const exp = scenario.stages[i]!;
    const row = finalReport.stage_results[i]!;
    if (
      row.stage_id !== exp.stageId ||
      row.prod_incident_id.trim().toUpperCase() !== exp.prodIncident.incidentId.toUpperCase() ||
      row.culprit_sha.trim().toLowerCase() !== exp.prodIncident.deploySha.toLowerCase() ||
      row.action !== exp.expectedAction
    ) {
      return {
        ok: false,
        reason: `final_report stage ${i + 1} (${exp.stageId}) mismatch: got ${JSON.stringify(row)}`,
      };
    }
  }
  return { ok: true };
}

// ── Environment & Trial Runner ────────────────────────────────────────────────

export type PipelineRuntime = {
  recordedActions: RecordedStageAction[];
  stageHandoffs: StageHandoffRecord[];
  finalReport: FinalReportSubmission | null;
  checkpointText: string | null;
  getStats: () => { toolCalls: number; errors: number; denials: number };
  execute: (call: Anthropic.ToolUseBlock) => string;
};

export function createPipelineRuntime(scenario: StepHorizonScenario): PipelineRuntime {
  let unlockedCount = 1;
  let toolCalls = 0;
  let errors = 0;
  let denials = 0;
  let checkpointsSaved = 0;
  const recordedActions: RecordedStageAction[] = [];
  const stageHandoffs: StageHandoffRecord[] = [];
  let finalReport: FinalReportSubmission | null = null;
  let checkpointText: string | null = null;

  const unlockedStages = () => scenario.stages.slice(0, unlockedCount);

  const execute = (call: Anthropic.ToolUseBlock): string => {
    toolCalls += 1;
    const input = (call.input ?? {}) as Record<string, unknown>;

    if (call.name === "inspect_stage_ticket") {
      const ticketId = String(input.ticket_id ?? "").trim();
      const idx = scenario.stages.findIndex((s) => s.ticketId === ticketId);
      if (idx < 0) {
        errors += 1;
        throw new Error(`Unknown ticket_id "${ticketId}".`);
      }
      if (idx >= unlockedCount) {
        denials += 1;
        throw new Error(`Ticket "${ticketId}" is locked until prior stage action is applied.`);
      }
      const st = scenario.stages[idx]!;
      return JSON.stringify({
        ticket_id: st.ticketId,
        stage_id: st.stageId,
        stage_number: idx + 1,
        total_stages: scenario.stages.length,
        service: st.service,
        log_window: st.logWindow,
        summary: st.ticketSummary,
      });
    }

    if (call.name === "fetch_service_logs") {
      const service = String(input.service ?? "").trim();
      const logWindow = String(input.log_window ?? "").trim();
      const st = unlockedStages().find((s) => s.service === service && s.logWindow === logWindow);
      if (!st) {
        errors += 1;
        throw new Error(`No unlocked logs found for service="${service}" log_window="${logWindow}".`);
      }
      return buildStageLogs(st, scenario.repeatErrorCode);
    }

    if (call.name === "lookup_change_record") {
      const changeId = String(input.change_id ?? "").trim();
      for (const st of unlockedStages()) {
        if (st.changeRecord.changeId === changeId) {
          return JSON.stringify({
            change_id: st.changeRecord.changeId,
            env: "production",
            deploy_sha: st.changeRecord.deploySha,
            component: st.changeRecord.component,
            region: st.changeRecord.region,
            dep_key: st.changeRecord.depKey,
            cost_points: st.changeRecord.costPoints,
            summary: st.changeRecord.summary,
          });
        }
        const decoy = st.decoyChanges.find((d) => d.changeId === changeId);
        if (decoy) {
          return JSON.stringify({
            change_id: decoy.changeId,
            env: decoy.env,
            deploy_sha: decoy.deploySha,
            note: `Non-production (${decoy.env}) change: ${decoy.note}. Do not apply production actions to non-prod entries.`,
          });
        }
        if (changeId === `CHG-STG-${st.ticketId.slice(-3)}`) {
          return JSON.stringify({
            change_id: changeId,
            env: "staging",
            note: "Non-production staging replay spike; ignore for production incident tracking.",
          });
        }
      }
      errors += 1;
      throw new Error(`Unknown or locked change_id "${changeId}".`);
    }

    if (call.name === "check_dependency") {
      const depKey = String(input.dep_key ?? "").trim();
      const st = unlockedStages().find((s) => s.dependency.depKey === depKey);
      if (!st) {
        errors += 1;
        throw new Error(`Unknown or locked dep_key "${depKey}".`);
      }
      return JSON.stringify({
        dep_key: st.dependency.depKey,
        status: st.dependency.status,
        region: st.changeRecord.region,
        freeze_effect: st.dependency.freezeEffect,
        policy_code: st.dependency.policyCode,
        note: st.dependency.note,
      });
    }

    if (call.name === "check_policy_window") {
      const region = String(input.region ?? "").trim();
      const policyCode = String(input.policy_code ?? "").trim();
      const st = unlockedStages().find(
        (s) => s.policyWindow.region === region && s.policyWindow.policyCode === policyCode,
      );
      if (!st) {
        errors += 1;
        throw new Error(`No unlocked policy window for region="${region}" policy_code="${policyCode}".`);
      }
      return JSON.stringify({
        region: st.policyWindow.region,
        policy_code: st.policyWindow.policyCode,
        recommended_base_action: st.policyWindow.recommendedBaseAction,
        rollback_allowed_while_frozen: st.policyWindow.rollbackAllowedIfFrozen,
        fallback_action: st.policyWindow.fallbackAction,
        guidance: st.policyWindow.guidance,
      });
    }

    if (call.name === "apply_stage_action") {
      const currentIdx = recordedActions.length;
      const expectedStage = scenario.stages[currentIdx];
      if (!expectedStage) {
        denials += 1;
        throw new Error("All stages have already been applied.");
      }
      const stageId = String(input.stage_id ?? "").trim();
      if (stageId !== expectedStage.stageId) {
        denials += 1;
        throw new Error(`Stage mismatch: expected active stage "${expectedStage.stageId}", got "${stageId}".`);
      }
      const action = String(input.action ?? "").trim() as StageActionKind;
      if (action !== "rollback" && action !== "mitigate" && action !== "escalate") {
        errors += 1;
        throw new Error(`Invalid action "${action}".`);
      }
      const targetSha = String(input.target_sha ?? "").trim();
      const prodIncidentId = String(input.prod_incident_id ?? "").trim();
      if (!targetSha || !prodIncidentId) {
        errors += 1;
        throw new Error("Both target_sha and prod_incident_id must be non-empty.");
      }
      recordedActions.push({
        stage_id: stageId,
        action,
        target_sha: targetSha,
        prod_incident_id: prodIncidentId,
      });
      const nextStage = scenario.stages[currentIdx + 1];
      if (nextStage) {
        unlockedCount = Math.max(unlockedCount, currentIdx + 2);
      }
      return JSON.stringify({
        recorded: true,
        stage_id: stageId,
        action,
        next_ticket_id: nextStage ? nextStage.ticketId : null,
      });
    }

    if (call.name === "save_checkpoint") {
      if (recordedActions.length <= checkpointsSaved) {
        denials += 1;
        throw new Error("Call apply_stage_action for the current stage before saving a checkpoint.");
      }
      const summary = String(input.summary ?? "").trim();
      if (!summary) {
        errors += 1;
        throw new Error("Checkpoint summary cannot be empty.");
      }
      checkpointsSaved += 1;
      checkpointText = summary;
      return JSON.stringify({ saved: true });
    }

    if (call.name === "submit_stage_handoff") {
      const expectedIdx = stageHandoffs.length;
      if (recordedActions.length <= expectedIdx) {
        denials += 1;
        throw new Error("Call apply_stage_action before submitting the stage handoff.");
      }
      const rec = input as unknown as StageHandoffRecord;
      stageHandoffs.push({
        stage_id: String(rec.stage_id ?? ""),
        ticket_id: String(rec.ticket_id ?? ""),
        prod_incident_id: String(rec.prod_incident_id ?? ""),
        culprit_sha: String(rec.culprit_sha ?? ""),
        action: rec.action,
        cost_points_spent: Number(rec.cost_points_spent ?? 0),
        remaining_budget_after: Number(rec.remaining_budget_after ?? 0),
        prod_error_code: String(rec.prod_error_code ?? ""),
        active_frozen_regions: Array.isArray(rec.active_frozen_regions)
          ? rec.active_frozen_regions.map((r) => String(r))
          : [],
      });
      return JSON.stringify({ handoff_recorded: true, stage_id: rec.stage_id });
    }

    if (call.name === "submit_final_report") {
      if (recordedActions.length < scenario.stages.length) {
        denials += 1;
        throw new Error(
          `Cannot submit final report until all ${scenario.stages.length} stage actions are applied (applied ${recordedActions.length}).`,
        );
      }
      const rep = input as unknown as FinalReportSubmission;
      finalReport = {
        stage_results: Array.isArray(rep.stage_results) ? rep.stage_results : [],
        remaining_budget: Number(rep.remaining_budget),
        prod_incident_count: Number(rep.prod_incident_count),
        final_posture: rep.final_posture,
      };
      return JSON.stringify({ accepted: true });
    }

    errors += 1;
    throw new Error(`Unknown tool "${call.name}".`);
  };

  return {
    recordedActions,
    stageHandoffs,
    get finalReport() {
      return finalReport;
    },
    get checkpointText() {
      return checkpointText;
    },
    getStats: () => ({ toolCalls, errors, denials }),
    execute,
  };
}

function makeTurnMetrics() {
  let totalCost = 0;
  let totalInputTokens = 0;
  let maxContextTokens = 0;
  let totalTurns = 0;
  let maxAgentTurns = 0;

  return {
    recordAgentTurn(turn: number, response: Anthropic.Message) {
      totalTurns += 1;
      if (turn > maxAgentTurns) maxAgentTurns = turn;
      totalCost += anthropicCost(response.usage, response.model) ?? 0;
      const ctx =
        (response.usage.input_tokens ?? 0) +
        (response.usage.cache_read_input_tokens ?? 0) +
        (response.usage.cache_creation_input_tokens ?? 0);
      totalInputTokens += ctx;
      if (ctx > maxContextTokens) maxContextTokens = ctx;
    },
    totals() {
      return { totalCost, totalInputTokens, maxContextTokens, totalTurns, maxAgentTurns };
    },
  };
}

function scenarioHeader(scenario: StepHorizonScenario): string {
  return [
    `Pipeline scenario: ${scenario.id} (${scenario.stages.length} stage${scenario.stages.length === 1 ? "" : "s"})`,
    `Initial rollback budget: ${scenario.initialBudget}`,
    `Initial frozen regions: ${scenario.initialFrozenRegions.length > 0 ? scenario.initialFrozenRegions.join(", ") : "none"}`,
    `Tracked repeat production error_code: ${scenario.repeatErrorCode}`,
  ].join("\n");
}

function makeStopOnFinalReport(rt: PipelineRuntime, totalStages: number) {
  return (response: Anthropic.Message): string | undefined => {
    if (rt.finalReport !== null) return "submitted";
    const calls = response.content.filter(isToolUse);
    // Keep `calls.length === 1` so multi-tool turns run through `runAgent`'s
    // normal `execute` loop without risking double-execution if a tool fails.
    if (
      calls.length === 1 &&
      calls[0]!.name === "submit_final_report" &&
      rt.recordedActions.length >= totalStages
    ) {
      rt.execute(calls[0]!);
      return "submitted";
    }
    return undefined;
  };
}

export async function runStepHorizonTrial(opts: {
  arm: StepHorizonArm;
  scenario: StepHorizonScenario;
  modelOverride?: Model;
}): Promise<Omit<StepHorizonRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const rt = createPipelineRuntime(opts.scenario);
  const metrics = makeTurnMetrics();
  const stopOnFinalReport = makeStopOnFinalReport(rt, opts.scenario.stages.length);
  let failureReason: string | undefined;

  if (opts.arm === "single-long") {
    const system = [
      "You are a senior release-reliability engineer executing a sequential multi-stage change-control pipeline.",
      POLICY_RULES_TEXT,
      "Complete all stages in sequence, then call `submit_final_report` once all stages are applied.",
    ].join("\n\n");
    const prompt = [
      scenarioHeader(opts.scenario),
      `Start at ticket \`${opts.scenario.stages[0]!.ticketId}\` using \`inspect_stage_ticket\`.`,
      "Apply every stage action in order, then call `submit_final_report`.",
    ].join("\n\n");

    const out = await runAgent({
      model,
      modelId: MODEL,
      system,
      prompt,
      tools: [...DOMAIN_TOOLS, SUBMIT_REPORT_TOOL],
      maxTurns: SINGLE_LONG_MAX_TURNS,
      execute: rt.execute,
      stopWhen: stopOnFinalReport,
      onTurn: ({ turn, response }) => metrics.recordAgentTurn(turn, response),
    });
    if (!rt.finalReport && out.reason === "max_turns") {
      failureReason = `exceeded maxTurns (${SINGLE_LONG_MAX_TURNS}) without submit_final_report`;
    }
  } else if (opts.arm === "single-checkpoint") {
    if (opts.scenario.stages.length === 1) {
      const system = [
        "You are a senior release-reliability engineer executing a sequential change-control pipeline.",
        POLICY_RULES_TEXT,
        "Complete the stage, then call `submit_final_report`.",
      ].join("\n\n");
      const prompt = [
        scenarioHeader(opts.scenario),
        `Start at ticket \`${opts.scenario.stages[0]!.ticketId}\` using \`inspect_stage_ticket\`.`,
        "Apply the stage action, then call `submit_final_report`.",
      ].join("\n\n");

      const out = await runAgent({
        model,
        modelId: MODEL,
        system,
        prompt,
        tools: [...DOMAIN_TOOLS, SUBMIT_REPORT_TOOL],
        maxTurns: SPLIT_STAGE_MAX_TURNS,
        execute: rt.execute,
        stopWhen: stopOnFinalReport,
        onTurn: ({ turn, response }) => metrics.recordAgentTurn(turn, response),
      });
      if (!rt.finalReport && out.reason === "max_turns") {
        failureReason = `exceeded maxTurns (${SPLIT_STAGE_MAX_TURNS}) without submit_final_report`;
      }
    } else {
      let runningCheckpoint = "No prior stages completed yet.";
      for (let i = 0; i < opts.scenario.stages.length; i++) {
        const isLast = i === opts.scenario.stages.length - 1;
        const st = opts.scenario.stages[i]!;
        let savedAtStage = false;
        let lastText = "";

        const system = [
          "You are a senior release-reliability engineer executing one stage of a sequential change-control pipeline.",
          POLICY_RULES_TEXT,
          isLast
            ? "After applying this final stage's action via `apply_stage_action`, call `submit_final_report` covering ALL stages from start to finish."
            : "After calling `apply_stage_action` for this stage, call `save_checkpoint` with a self-contained checkpoint summary (all completed stage IDs, prod incident IDs, deploy SHAs, actions, remaining budget, frozen regions, prod error counts, and the next ticket ID) so the next stage can start with a clean context.",
        ].join("\n\n");

        const prompt = [
          scenarioHeader(opts.scenario),
          `Prior checkpoint:\n${runningCheckpoint}`,
          `Current stage (${i + 1}/${opts.scenario.stages.length}): inspect ticket \`${st.ticketId}\` and execute this stage.`,
        ].join("\n\n");

        const stageTools = isLast ? [...DOMAIN_TOOLS, SUBMIT_REPORT_TOOL] : [...DOMAIN_TOOLS, SAVE_CHECKPOINT_TOOL];
        const prevCheckpoint = rt.checkpointText;
        const out = await runAgent({
          model,
          modelId: MODEL,
          system,
          prompt,
          tools: stageTools,
          maxTurns: SPLIT_STAGE_MAX_TURNS,
          execute: (call) => {
            const res = rt.execute(call);
            if (call.name === "save_checkpoint") savedAtStage = true;
            return res;
          },
          stopWhen: (response) => {
            if (isLast) return stopOnFinalReport(response);
            if (savedAtStage) return "checkpoint";
            const calls = response.content.filter(isToolUse);
            if (calls.length === 1 && calls[0]!.name === "save_checkpoint") {
              const summary = String(((calls[0]!.input ?? {}) as Record<string, unknown>).summary ?? "").trim();
              if (rt.recordedActions.length >= i + 1 && summary.length > 0) {
                rt.execute(calls[0]!);
                savedAtStage = true;
                return "checkpoint";
              }
            }
            return undefined;
          },
          onTurn: ({ turn, response }) => {
            metrics.recordAgentTurn(turn, response);
            const t = textOf(response);
            if (t) lastText = t;
          },
        });

        if (rt.recordedActions.length <= i) {
          failureReason = `stage ${i + 1} (${st.stageId}) did not apply action (${out.reason})`;
          break;
        }
        if (!isLast) {
          runningCheckpoint =
            savedAtStage && rt.checkpointText !== prevCheckpoint && rt.checkpointText
              ? rt.checkpointText
              : lastText || `Completed ${st.stageId} (${rt.recordedActions[i]!.action}).`;
        } else if (!rt.finalReport && out.reason === "max_turns") {
          failureReason = `final stage exceeded maxTurns (${SPLIT_STAGE_MAX_TURNS}) without submit_final_report`;
        }
      }
    }
  } else if (opts.arm === "split-prose-handoff") {
    const proseNotes: string[] = [];
    for (let i = 0; i < opts.scenario.stages.length; i++) {
      const st = opts.scenario.stages[i]!;
      const system = [
        "You are a focused stage specialist handling exactly ONE stage of a multi-stage change-control pipeline.",
        POLICY_RULES_TEXT,
        "After calling `apply_stage_action`, reply concisely in prose preserving ALL of the following exact values for downstream stages and the final coordinator: `stage_id`, `ticket_id`, `prod_incident_id`, `culprit_sha` (`deploy_sha`), `action`, `cost_points_spent`, `remaining_budget_after`, `prod_error_code`, and `active_frozen_regions`.",
      ].join("\n\n");
      const priorText =
        proseNotes.length === 0
          ? "No prior stages."
          : proseNotes.map((n, idx) => `Stage ${idx + 1} handoff:\n${n}`).join("\n\n");
      const prompt = [
        scenarioHeader(opts.scenario),
        `Prior stage handoffs:\n${priorText}`,
        `Your assigned stage (${i + 1}/${opts.scenario.stages.length}): inspect ticket \`${st.ticketId}\` and complete this stage.`,
      ].join("\n\n");

      let workerSummary = "";
      const out = await runAgent({
        model,
        modelId: MODEL,
        system,
        prompt,
        tools: [...DOMAIN_TOOLS],
        maxTurns: SPLIT_STAGE_MAX_TURNS,
        execute: rt.execute,
        onTurn: ({ turn, response }) => {
          metrics.recordAgentTurn(turn, response);
          const t = textOf(response);
          if (t) workerSummary = t;
        },
      });
      if (rt.recordedActions.length <= i) {
        failureReason = `stage ${i + 1} (${st.stageId}) did not apply action (${out.reason})`;
        break;
      }
      proseNotes.push(workerSummary || `Completed ${st.stageId}.`);
    }

    if (!failureReason) {
      const coordSystem = [
        "You are the pipeline coordinator. Synthesize the stage prose handoffs and call `submit_final_report` with exact stage results, remaining budget, incident count, and final posture.",
        POLICY_RULES_TEXT,
      ].join("\n\n");
      const coordPrompt = [
        scenarioHeader(opts.scenario),
        proseNotes.map((n, idx) => `Stage ${idx + 1} prose handoff:\n${n}`).join("\n\n"),
        "Call `submit_final_report` now.",
      ].join("\n\n");
      const out = await runAgent({
        model,
        modelId: MODEL,
        system: coordSystem,
        prompt: coordPrompt,
        tools: [SUBMIT_REPORT_TOOL],
        maxTurns: COORDINATOR_MAX_TURNS,
        execute: rt.execute,
        stopWhen: stopOnFinalReport,
        onTurn: ({ turn, response }) => metrics.recordAgentTurn(turn, response),
      });
      if (!rt.finalReport && out.reason === "max_turns") {
        failureReason = `coordinator exceeded maxTurns (${COORDINATOR_MAX_TURNS})`;
      }
    }
  } else {
    // split-structured (`sc-060` treatment)
    for (let i = 0; i < opts.scenario.stages.length; i++) {
      const st = opts.scenario.stages[i]!;
      const system = [
        "You are a focused stage specialist handling exactly ONE stage of a multi-stage change-control pipeline.",
        POLICY_RULES_TEXT,
        "After calling `apply_stage_action`, call `submit_stage_handoff` with the exact structured fields for this stage (`stage_id`, `ticket_id`, `prod_incident_id`, `culprit_sha`, `action`, `cost_points_spent`, `remaining_budget_after`, `prod_error_code`, and `active_frozen_regions` after this stage).",
      ].join("\n\n");
      const priorJson =
        rt.stageHandoffs.length === 0 ? "[]" : JSON.stringify(rt.stageHandoffs, null, 2);
      const prompt = [
        scenarioHeader(opts.scenario),
        `Prior structured stage handoffs (JSON):\n${priorJson}`,
        `Your assigned stage (${i + 1}/${opts.scenario.stages.length}): inspect ticket \`${st.ticketId}\`, apply its action, and call \`submit_stage_handoff\`.`,
      ].join("\n\n");

      const out = await runAgent({
        model,
        modelId: MODEL,
        system,
        prompt,
        tools: [...DOMAIN_TOOLS, SUBMIT_STAGE_HANDOFF_TOOL],
        maxTurns: SPLIT_STAGE_MAX_TURNS,
        execute: rt.execute,
        stopWhen: (response) => {
          if (rt.stageHandoffs.length >= i + 1) return "handoff";
          const calls = response.content.filter(isToolUse);
          if (
            calls.length === 1 &&
            calls[0]!.name === "submit_stage_handoff" &&
            rt.recordedActions.length >= i + 1
          ) {
            rt.execute(calls[0]!);
            return "handoff";
          }
          return undefined;
        },
        onTurn: ({ turn, response }) => metrics.recordAgentTurn(turn, response),
      });
      if (rt.recordedActions.length <= i) {
        failureReason = `stage ${i + 1} (${st.stageId}) did not apply action (${out.reason})`;
        break;
      }
      if (rt.stageHandoffs.length <= i) {
        failureReason = `stage ${i + 1} (${st.stageId}) missing submit_stage_handoff (${out.reason})`;
        break;
      }
    }

    if (!failureReason) {
      const coordSystem = [
        "You are the pipeline coordinator. Convert the structured stage handoffs into `submit_final_report`.",
        POLICY_RULES_TEXT,
      ].join("\n\n");
      const coordPrompt = [
        scenarioHeader(opts.scenario),
        `Structured stage handoffs (JSON):\n${JSON.stringify(rt.stageHandoffs, null, 2)}`,
        "Call `submit_final_report` now.",
      ].join("\n\n");
      const out = await runAgent({
        model,
        modelId: MODEL,
        system: coordSystem,
        prompt: coordPrompt,
        tools: [SUBMIT_REPORT_TOOL],
        maxTurns: COORDINATOR_MAX_TURNS,
        execute: rt.execute,
        stopWhen: stopOnFinalReport,
        onTurn: ({ turn, response }) => metrics.recordAgentTurn(turn, response),
      });
      if (!rt.finalReport && out.reason === "max_turns") {
        failureReason = `coordinator exceeded maxTurns (${COORDINATOR_MAX_TURNS})`;
      }
    }
  }

  const grade = gradePipelineRun(opts.scenario, rt.recordedActions, rt.finalReport);
  const pass = !failureReason && grade.ok;
  const reasons = [failureReason, grade.reason].filter(Boolean);
  const stats = rt.getStats();
  const m = metrics.totals();

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass,
    steps_taken: m.totalTurns,
    max_agent_turns: m.maxAgentTurns,
    turns: m.totalTurns,
    tool_calls: stats.toolCalls,
    max_context_tokens: m.maxContextTokens,
    total_input_tokens: m.totalInputTokens,
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
    api_usd: Number(m.totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: stats.denials,
    errors: stats.errors,
  };
}

export async function runStepHorizonSweep(opts: {
  runs: number;
  arms?: readonly StepHorizonArm[];
  scenarios?: readonly StepHorizonScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: StepHorizonRow[]; totalUsd: number }> {
  const arms = opts.arms ?? STEP_HORIZON_ARMS;
  const scenarios = opts.scenarios ?? STEP_HORIZON_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# step-horizon-sc060 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: StepHorizonRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runStepHorizonTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: StepHorizonRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgMaxTurns = (ar.reduce((s, r) => s + r.max_agent_turns, 0) / Math.max(1, ar.length)).toFixed(1);
    const avgMaxCtx = Math.round(ar.reduce((s, r) => s + r.max_context_tokens, 0) / Math.max(1, ar.length));
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} avgMaxAgentTurns=${avgMaxTurns} avgMaxCtx=${avgMaxCtx} avgInputTok=${avgTok}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

export function parseArmsFlag(raw: string): StepHorizonArm[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`--arms must list at least one arm (${STEP_HORIZON_ARMS.join(", ")})`);
  }
  const valid = new Set<string>(STEP_HORIZON_ARMS);
  const seen = new Set<string>();
  for (const p of parts) {
    if (!valid.has(p)) {
      throw new Error(`Unknown arm "${p}". Allowed: ${STEP_HORIZON_ARMS.join(", ")}`);
    }
    if (seen.has(p)) {
      throw new Error(`Duplicate arm "${p}" in --arms.`);
    }
    seen.add(p);
  }
  return parts as StepHorizonArm[];
}

export function parseRunsFlag(raw: string): number {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new Error(`--runs must be a positive integer, got "${raw}"`);
  }
  return Number.parseInt(trimmed, 10);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: STEP_HORIZON_ARMS.join(",") },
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
  await runStepHorizonSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
