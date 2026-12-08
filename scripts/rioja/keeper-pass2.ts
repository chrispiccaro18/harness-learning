// Deterministic headless Keeper Pass 2 runner for `rioja close-done --keeper-cmd`.
//
// Usage:
//   npm run rioja -- close-done --keeper-cmd "./run scripts/rioja/keeper-pass2.ts" --auto-merge-no-change
//
// Policy (safe by default, zero LLM calls):
// - If the Stage 4 receipt proposes `outcome: "no-change"` with no guide, kit,
//   or wall edits and the queue item is still open, appends the validated
//   `closed` event to `docs/queue.jsonl` so `orchestrateCloseDone` can enable
//   auto-merge when `--auto-merge-no-change` is set.
// - For `guide-changed`, `inconclusive`, or missing `proposed_close`, leaves
//   the queue item open (only `ran` is logged) so the Closing PR opens for
//   human/keeper guide review rather than auto-editing guides blindly.

import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  deriveQueue,
  parseQueueText,
  type QueueClosedEvent,
  type QueueReceipt,
  todayIso,
  validateClosedEvent,
} from "../queue.ts";

const PROTECTED_CHANGE_PREFIXES = [
  "docs/guides/",
  "kit/",
  "scripts/walls/",
  ".github/",
  "tsconfig.json",
] as const;

export type HeadlessPass2Decision =
  | { action: "close-no-change"; closedEvent: QueueClosedEvent; reason: string }
  | { action: "defer-to-human"; reason: string };

/** Pure decision logic for headless Pass 2. */
export function evaluateHeadlessPass2(input: {
  receipt: QueueReceipt;
  queueText: string;
  today?: string;
}): HeadlessPass2Decision {
  const { receipt, queueText } = input;
  const today = input.today ?? todayIso();
  const derived = deriveQueue(parseQueueText(queueText).events, today);
  const item = derived.byId.get(receipt.id);

  if (!item) {
    return { action: "defer-to-human", reason: `${receipt.id} is not in docs/queue.jsonl` };
  }
  if (item.status !== "open") {
    return { action: "defer-to-human", reason: `${receipt.id} is already ${item.status}` };
  }
  if (item.runs.length === 0) {
    return { action: "defer-to-human", reason: `${receipt.id} has no ran event in docs/queue.jsonl yet` };
  }

  const proposed = receipt.proposed_close;
  if (!proposed) {
    return {
      action: "defer-to-human",
      reason: `${receipt.id} receipt has no proposed_close; leaving open for human/keeper Pass 2 review`,
    };
  }
  if (proposed.outcome !== "no-change") {
    return {
      action: "defer-to-human",
      reason: `${receipt.id} proposes "${proposed.outcome}"; guide/inconclusive closures require human/keeper review`,
    };
  }

  const changed = proposed.changed ?? [];
  const blocked = changed.filter((p) => PROTECTED_CHANGE_PREFIXES.some((pre) => p === pre || p.startsWith(pre)));
  if (blocked.length > 0) {
    return {
      action: "defer-to-human",
      reason: `${receipt.id} proposed_close touches protected paths (${blocked.join(", ")}); deferring to human review`,
    };
  }

  const closedEvent: QueueClosedEvent = {
    ts: today,
    id: receipt.id,
    event: "closed",
    outcome: "no-change",
    changed: [...changed],
    note: `Headless Pass 2 (no-change): ${receipt.result}`,
  };

  const errs = validateClosedEvent(closedEvent, "headless Pass 2");
  if (errs.length > 0) {
    return { action: "defer-to-human", reason: `invalid closed event: ${errs.join("; ")}` };
  }

  return {
    action: "close-no-change",
    closedEvent,
    reason: `closed ${receipt.id} as no-change (deterministic headless Pass 2)`,
  };
}

/** Execute headless Pass 2 inside a worktree. Appends to `docs/queue.jsonl` only on safe `no-change`. */
export function runHeadlessPass2(opts: {
  repoRoot: string;
  receiptPath: string;
  today?: string;
}): HeadlessPass2Decision {
  const queuePath = join(opts.repoRoot, "docs", "queue.jsonl");
  const queueText = readFileSync(queuePath, "utf8");
  const receipt = JSON.parse(readFileSync(opts.receiptPath, "utf8")) as QueueReceipt;
  const decision = evaluateHeadlessPass2({
    receipt,
    queueText,
    ...(opts.today ? { today: opts.today } : {}),
  });
  if (decision.action === "close-no-change") {
    appendFileSync(queuePath, `${JSON.stringify(decision.closedEvent)}\n`, "utf8");
  }
  return decision;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({
    options: {
      receipt: { type: "string" },
      date: { type: "string" },
    },
  });
  const receiptPath = values.receipt ?? process.env.RIOJA_RECEIPT_JSON;
  if (!receiptPath) {
    console.error("keeper-pass2: set --receipt <path> or RIOJA_RECEIPT_JSON");
    process.exitCode = 1;
  } else {
    const res = runHeadlessPass2({
      repoRoot: process.cwd(),
      receiptPath,
      ...(values.date ? { today: values.date } : {}),
    });
    console.log(`keeper-pass2: ${res.action} — ${res.reason}`);
  }
}
