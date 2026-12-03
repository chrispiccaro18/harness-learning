// Layer 5: Between-Sessions Glossary Upkeep & Conflict Quarantine.
//
// Proposes new glossary entries (`global` or `customer:<accountId>`) from
// conversations, runs `kit/glossary.ts` deterministic contract + collision checks,
// quarantines conflicts/invalid mappings into `review-queue.jsonl` instead of
// overwriting existing entries, and bumps `glossary.version` on approved merges.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CustomerOpsWorld,
  type GlossaryField,
  type glossaryProposalSeed,
  glossaryValues,
  worldCorpus,
} from "../../envs/customer-ops/world.ts";
import { checkProposal, describeTerm } from "../../envs/customer-ops/glossary.ts";
import type { Glossary, Term } from "../../kit/glossary.ts";
import {
  autoApproveHuman,
  type HumanReviewer,
  type ReviewQueueStore,
} from "./human.ts";

export type GardeningOutcomeItem = {
  proposal: glossaryProposalSeed;
  status: "merged" | "quarantined_conflict" | "quarantined_contract" | "rejected_by_human";
  reasons?: string[];
  newVersion?: number;
};

export type GardeningReport = {
  outcomes: GardeningOutcomeItem[];
  mergedCount: number;
  quarantinedCount: number;
};

function accountIdFromScope(scope: glossaryProposalSeed["scope"]): string {
  return scope === "global" ? "global" : scope.slice("customer:".length);
}

export async function runGlossaryGardening(opts: {
  world: CustomerOpsWorld;
  candidates: readonly glossaryProposalSeed[];
  reviewStore: ReviewQueueStore;
  human?: HumanReviewer;
  workspaceDir?: string;
}): Promise<GardeningReport> {
  const { world, candidates, reviewStore, human = autoApproveHuman } = opts;
  const values = glossaryValues(world);
  const corpus = worldCorpus(world);
  const outcomes: GardeningOutcomeItem[] = [];

  for (const proposal of candidates) {
    const term: Term<GlossaryField> = {
      say: proposal.say,
      ...(proposal.means ? { means: proposal.means } : {}),
      ...(proposal.search ? { search: proposal.search } : {}),
      ...(proposal.note ? { note: proposal.note } : {}),
      source: proposal.threadId,
    };

    const isGlobal = proposal.scope === "global";
    const accountId = accountIdFromScope(proposal.scope);
    const target: Glossary<GlossaryField> = isGlobal
      ? world.globalGlossary
      : (world.customerGlossaries.get(accountId) ?? {
          version: 0,
          scope: proposal.scope,
          terms: [],
        });

    const gate = checkProposal(target, term, values, corpus);
    if (!gate.ok) {
      const status =
        gate.kind === "contract" ? "quarantined_contract" : "quarantined_conflict";
      reviewStore.enqueue({
        kind: "glossary_conflict",
        threadId: proposal.threadId,
        accountId,
        agentRole: "gardener",
        summary: `Quarantined ${proposal.scope} glossary proposal ${describeTerm(term)}: ${gate.reasons.join("; ")}`,
        details: {
          scope: proposal.scope,
          candidate: term,
          kind: gate.kind,
          reasons: gate.reasons,
          conflictsWith: gate.conflictsWith,
        },
        status: "pending",
      });
      outcomes.push({ proposal, status, reasons: gate.reasons });
      continue;
    }

    const approved = human.approveProposal
      ? await human.approveProposal({
          id: `glossary-${proposal.scope}-${proposal.say[0] ?? "term"}`,
          kind: "glossary",
          title: `Add ${proposal.scope} alias: ${describeTerm(term)}`,
          rationale: `Surfaced in thread ${proposal.threadId}. Passed schema contract and collision checks.`,
        })
      : true;

    if (!approved) {
      outcomes.push({ proposal, status: "rejected_by_human" });
      continue;
    }

    const updated: Glossary<GlossaryField> = {
      version: target.version + 1,
      scope: proposal.scope,
      terms: [...target.terms, term],
    };

    if (isGlobal) {
      world.globalGlossary = updated;
    } else {
      world.customerGlossaries.set(accountId, updated);
    }

    if (opts.workspaceDir) {
      const gDir = isGlobal
        ? join(opts.workspaceDir, "glossary")
        : join(opts.workspaceDir, "glossary", "customers");
      mkdirSync(gDir, { recursive: true });
      const file = isGlobal ? join(gDir, "global.json") : join(gDir, `${accountId}.json`);
      writeFileSync(file, JSON.stringify(updated, null, 2) + "\n");
    }

    outcomes.push({ proposal, status: "merged", newVersion: updated.version });
  }

  return {
    outcomes,
    mergedCount: outcomes.filter((o) => o.status === "merged").length,
    quarantinedCount: outcomes.filter((o) => o.status.startsWith("quarantined_")).length,
  };
}
