// HumanReview seam & append-only review/correction queues (Layers 3, 4 & 5).
//
// Captures `cannot_answer` declines, over-cap approval escalations, glossary
// conflicts, and human edits to agent reply drafts in plain JSONL files so
// offline tests, deterministic evals, and `--interactive` CLI runs share one path.
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import type { TaskRole } from "../../envs/customer-ops/world.ts";
import { appendJsonl, readJsonl } from "../../kit/jsonl.ts";

export type ReviewItemKind =
  | "cannot_answer"
  | "approval_needed"
  | "draft_review"
  | "glossary_conflict";

export type ReviewQueueItem = {
  id: string;
  ts: string;
  kind: ReviewItemKind;
  threadId: string;
  accountId: string;
  agentRole?: TaskRole | "orchestrator" | "gardener";
  summary: string;
  details: Record<string, unknown>;
  status: "pending" | "approved" | "edited" | "rejected";
};

export type HumanCorrection = {
  id: string;
  ts: string;
  threadId: string;
  accountId: string;
  agentRole: TaskRole | "orchestrator";
  /** Short category tag (lesson 07d style, e.g. "missing-ticket-id", "tone-hedging"). */
  category: string;
  field: "reply_body";
  before: string;
  after: string;
  note: string;
};

export type DraftReviewDecision =
  | { action: "approve" }
  | { action: "edit"; body: string; category: string; note: string };

export type HumanReviewer = {
  reviewDraft?: (draft: {
    threadId: string;
    accountId: string;
    to: string;
    body: string;
  }) => Promise<DraftReviewDecision> | DraftReviewDecision;
  approveProposal?: (proposal: {
    id: string;
    kind: string;
    title: string;
    rationale: string;
  }) => Promise<boolean> | boolean;
};

export type ReviewQueueStore = {
  items: ReviewQueueItem[];
  corrections: HumanCorrection[];
  queueFile?: string;
  correctionsFile?: string;
  enqueue: (item: Omit<ReviewQueueItem, "id" | "ts">) => ReviewQueueItem;
  recordCorrection: (corr: Omit<HumanCorrection, "id" | "ts">) => HumanCorrection;
};

export function createReviewStore(opts?: {
  queueFile?: string;
  correctionsFile?: string;
}): ReviewQueueStore {
  const items: ReviewQueueItem[] = [];
  const corrections: HumanCorrection[] = [];

  return {
    items,
    corrections,
    queueFile: opts?.queueFile,
    correctionsFile: opts?.correctionsFile,
    enqueue(partial) {
      const item: ReviewQueueItem = {
        id: `RQ-${items.length + 1}`,
        ts: new Date().toISOString(),
        ...partial,
      };
      items.push(item);
      if (opts?.queueFile) appendJsonl(opts.queueFile, item);
      return item;
    },
    recordCorrection(partial) {
      const corr: HumanCorrection = {
        id: `COR-${corrections.length + 1}`,
        ts: new Date().toISOString(),
        ...partial,
      };
      corrections.push(corr);
      if (opts?.correctionsFile) appendJsonl(opts.correctionsFile, corr);
      return corr;
    },
  };
}

export function loadCorrections(file: string): HumanCorrection[] {
  return readJsonl<HumanCorrection>(file);
}

/** Default autonomous reviewer for evals: approves clean drafts without edits. */
export const autoApproveHuman: HumanReviewer = {
  reviewDraft: () => ({ action: "approve" }),
  approveProposal: () => true,
};

/** Interactive terminal reviewer (`--interactive`) for manual human-in-the-loop play. */
export function interactiveCliHuman(): HumanReviewer {
  return {
    async reviewDraft(draft) {
      const rl = createInterface({ input: stdin, output: stdout });
      try {
        console.log(`\n--- Outbound Draft [${draft.threadId} -> ${draft.to}] ---\n${draft.body}\n---`);
        const ans = (await rl.question("Approve draft? [Y / edit]: ")).trim();
        if (!ans || /^y(es)?$/i.test(ans)) return { action: "approve" };
        const edited = await rl.question("Replacement reply body: ");
        const category = (await rl.question("Correction category tag (e.g. missing-ticket-id): ")).trim() || "manual-edit";
        const note = (await rl.question("Why was this corrected?: ")).trim() || "Edited interactively";
        return { action: "edit", body: edited, category, note };
      } finally {
        rl.close();
      }
    },
    async approveProposal(proposal) {
      const rl = createInterface({ input: stdin, output: stdout });
      try {
        console.log(`\n--- Proposed Patch [${proposal.id} · ${proposal.kind}] ---`);
        console.log(`${proposal.title}\nRationale: ${proposal.rationale}`);
        const ans = (await rl.question("Approve patch? [y/N]: ")).trim();
        return /^y(es)?$/i.test(ans);
      } finally {
        rl.close();
      }
    },
  };
}
