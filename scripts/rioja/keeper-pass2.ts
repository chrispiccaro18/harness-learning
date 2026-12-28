// Deterministic headless Keeper Pass 2 runner for `rioja close-done --keeper-cmd`.
//
// Usage:
//   npm run rioja -- close-done --keeper-cmd "./run scripts/rioja/keeper-pass2.ts" --auto-merge-no-change
//   ./run scripts/rioja/keeper-pass2.ts --receipts a.receipt.json,b.receipt.json [--json]
//   ./run scripts/rioja/keeper-pass2.ts --all-pending [--json]
//
// Policy (safe by default, zero LLM calls):
// - If the Stage 4 receipt proposes `outcome: "no-change"` with no guide, kit,
//   or wall edits and the queue item is still open, appends the validated
//   `closed` event to `docs/queue.jsonl` so `orchestrateCloseDone` can enable
//   auto-merge when `--auto-merge-no-change` is set.
// - For `guide-changed`, `inconclusive`, or missing `proposed_close`, leaves
//   the queue item open (only `ran` is logged) so the Closing PR opens for
//   human/keeper guide review rather than auto-editing guides blindly.
// - Batch mode (`runHeadlessPass2Batch` / `--receipts` / `--all-pending`) runs
//   sequentially in one process (single-writer on `docs/queue.jsonl`) and
//   reports `closed` vs. `deferred` counts so an outer dispatcher knows whether
//   an LLM/human Keeper Pass 2 session is needed.

import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
import { parseSourcesJsonl, updateClaimStatusInRepo } from "../sources.ts";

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

/** Append a deterministic headless Pass 2 bullet to `docs/changes.md` under `## <today>` if `docs/changes.md` exists. */
export function appendPass2ChangeLine(
  repoRoot: string,
  entry: { id: string; result: string; spentUsd: number; runsPath: string; today: string },
): boolean {
  const changesPath = join(repoRoot, "docs", "changes.md");
  if (!existsSync(changesPath)) return false;
  const text = readFileSync(changesPath, "utf8");
  const dedupMarker = `- \`${entry.id}\` closed \`no-change\` via Headless Pass 2`;
  if (text.includes(dedupMarker)) return false;
  const bullet = `  ${dedupMarker} (\`$${entry.spentUsd.toFixed(4)}\`, \`${entry.runsPath}\`): ${entry.result}`;
  const heading = `## ${entry.today}`;
  const idx = text.indexOf(heading);
  if (idx >= 0) {
    const nextHeadingIdx = text.indexOf("\n## ", idx + heading.length);
    const sectionEnd = nextHeadingIdx >= 0 ? nextHeadingIdx : text.length;
    const section = text.slice(idx, sectionEnd);
    const pass2Subheading = "- **Queue (headless Pass 2):**";
    const subIdx = section.indexOf(pass2Subheading);
    if (subIdx >= 0) {
      const subEnd = idx + subIdx + pass2Subheading.length;
      const lineEnd = text.indexOf("\n", subEnd);
      const insertAt = lineEnd >= 0 ? lineEnd + 1 : text.length;
      writeFileSync(changesPath, `${text.slice(0, insertAt)}${bullet}\n${text.slice(insertAt)}`, "utf8");
      return true;
    }
    const lineEnd = text.indexOf("\n", idx);
    const insertAt = lineEnd >= 0 ? lineEnd + 1 : text.length;
    const updated = `${text.slice(0, insertAt)}\n${pass2Subheading}\n${bullet}\n${text.slice(insertAt)}`;
    writeFileSync(changesPath, updated, "utf8");
    return true;
  }
  const sep = text.indexOf("\n---\n");
  if (sep >= 0) {
    const insertAt = sep + "\n---\n".length;
    const block = `\n${heading}\n\n- **Queue (headless Pass 2):**\n${bullet}\n`;
    writeFileSync(changesPath, `${text.slice(0, insertAt)}${block}${text.slice(insertAt)}`, "utf8");
    return true;
  }
  appendFileSync(changesPath, `\n${heading}\n\n- **Queue (headless Pass 2):**\n${bullet}\n`, "utf8");
  return true;
}

/** Execute headless Pass 2 inside a worktree. Appends to `docs/queue.jsonl` (and `docs/changes.md`) only on safe `no-change`. */
export function runHeadlessPass2(opts: {
  repoRoot: string;
  receiptPath: string;
  today?: string;
}): HeadlessPass2Decision {
  const queuePath = join(opts.repoRoot, "docs", "queue.jsonl");
  const queueText = readFileSync(queuePath, "utf8");
  const receipt = JSON.parse(readFileSync(opts.receiptPath, "utf8")) as QueueReceipt;
  const today = opts.today ?? todayIso();
  const decision = evaluateHeadlessPass2({
    receipt,
    queueText,
    today,
  });
  if (decision.action === "close-no-change") {
    appendFileSync(queuePath, `${JSON.stringify(decision.closedEvent)}\n`, "utf8");
    appendPass2ChangeLine(opts.repoRoot, {
      id: receipt.id,
      result: receipt.result,
      spentUsd: receipt.spent_usd,
      runsPath: receipt.runs,
      today,
    });
    // If the queue item originated from a `docs/sources.jsonl#sc-NNN` claim, update its status & re-render `docs/sources.md`.
    const item = deriveQueue(parseQueueText(queueText).events, today).byId.get(receipt.id);
    const refMatch = item?.opened.source.ref.match(/docs\/sources\.jsonl#(sc-\d+)/);
    if (refMatch) {
      const claimId = refMatch[1]!;
      const sourcesPath = join(opts.repoRoot, "docs", "sources.jsonl");
      const existingStatus = existsSync(sourcesPath)
        ? (parseSourcesJsonl(readFileSync(sourcesPath, "utf8")).claims.find((c) => c.id === claimId)?.status ?? "")
        : "";
      const alreadyConfirmed = /\*\*confirmed\*\*/i.test(existingStatus);
      const modelLabel = Array.isArray(receipt.model) ? receipt.model.join(" + ") : receipt.model;
      if (receipt.n >= 10) {
        updateClaimStatusInRepo(
          opts.repoRoot,
          claimId,
          `**confirmed** (\`${receipt.id}\`, \`${modelLabel}\`, \`n = ${receipt.n}\`): ${receipt.result} *Revisit when* run on another model or harder scenario.`,
        );
      } else if (!alreadyConfirmed) {
        updateClaimStatusInRepo(
          opts.repoRoot,
          claimId,
          `**screened** (\`${receipt.id}\`, \`${modelLabel}\`, \`n = ${receipt.n}\`): ${receipt.result} *Revisit when* confirmed at \`n = 10\` or run on another model.`,
        );
      }
    }
  }
  return decision;
}

export type BatchPass2Entry = {
  receiptPath: string;
  id: string;
  decision: HeadlessPass2Decision;
};

export type BatchPass2Summary = {
  entries: BatchPass2Entry[];
  closed: number;
  deferred: number;
  needsAgentPass2: boolean;
};

// Find receipt files under field/<harness>/runs/*.receipt.json and experiments/<slug>/receipt.json for currently-open queue items.
export function findOpenReceiptPaths(repoRoot: string): string[] {
  const queuePath = join(repoRoot, "docs", "queue.jsonl");
  if (!existsSync(queuePath)) return [];
  const derived = deriveQueue(parseQueueText(readFileSync(queuePath, "utf8")).events);
  const openIds = new Set([...derived.byId.values()].filter((i) => i.status === "open").map((i) => i.id));
  if (openIds.size === 0) return [];

  const candidates: string[] = [];
  const fieldDir = join(repoRoot, "field");
  if (existsSync(fieldDir)) {
    for (const h of readdirSync(fieldDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!h.isDirectory()) continue;
      const runsDir = join(fieldDir, h.name, "runs");
      if (!existsSync(runsDir)) continue;
      for (const f of readdirSync(runsDir).sort()) {
        if (f.endsWith(".receipt.json")) candidates.push(join(runsDir, f));
      }
    }
  }
  const sweepsRunsDir = join(repoRoot, "scripts", "sweeps", "runs");
  if (existsSync(sweepsRunsDir)) {
    for (const f of readdirSync(sweepsRunsDir).sort()) {
      if (f.endsWith(".receipt.json")) candidates.push(join(sweepsRunsDir, f));
    }
  }
  const expDir = join(repoRoot, "experiments");
  if (existsSync(expDir)) {
    for (const d of readdirSync(expDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!d.isDirectory()) continue;
      const r = join(expDir, d.name, "receipt.json");
      if (existsSync(r)) candidates.push(r);
    }
  }

  return candidates.filter((p) => {
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as { id?: string };
      return Boolean(parsed.id && openIds.has(parsed.id));
    } catch {
      return false;
    }
  });
}

/** Run headless Pass 2 sequentially across multiple receipts (single-writer on `docs/queue.jsonl`). */
export function runHeadlessPass2Batch(opts: {
  repoRoot: string;
  receiptPaths: readonly string[];
  today?: string;
}): BatchPass2Summary {
  const entries: BatchPass2Entry[] = [];
  let closed = 0;
  let deferred = 0;
  for (const receiptPath of opts.receiptPaths) {
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as QueueReceipt;
    const decision = runHeadlessPass2({
      repoRoot: opts.repoRoot,
      receiptPath,
      ...(opts.today ? { today: opts.today } : {}),
    });
    if (decision.action === "close-no-change") closed += 1;
    else deferred += 1;
    entries.push({ receiptPath, id: receipt.id, decision });
  }
  return { entries, closed, deferred, needsAgentPass2: deferred > 0 };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({
    options: {
      receipt: { type: "string" },
      receipts: { type: "string" },
      "all-pending": { type: "boolean", default: false },
      date: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const receiptList = values.receipts
    ? values.receipts.split(",").map((s) => s.trim()).filter(Boolean)
    : values["all-pending"]
      ? findOpenReceiptPaths(process.cwd())
      : (values.receipt ?? process.env.RIOJA_RECEIPT_JSON)
        ? [values.receipt ?? process.env.RIOJA_RECEIPT_JSON!]
        : [];

  if (receiptList.length === 0) {
    if (values["all-pending"]) {
      const empty: BatchPass2Summary = { entries: [], closed: 0, deferred: 0, needsAgentPass2: false };
      console.log(values.json ? JSON.stringify(empty, null, 2) : "keeper-pass2: 0 open receipts found");
    } else {
      console.error("keeper-pass2: set --receipt <path>, --receipts <p1,p2>, --all-pending, or RIOJA_RECEIPT_JSON");
      process.exitCode = 1;
    }
  } else if (receiptList.length === 1 && !values.receipts && !values["all-pending"]) {
    const res = runHeadlessPass2({
      repoRoot: process.cwd(),
      receiptPath: receiptList[0]!,
      ...(values.date ? { today: values.date } : {}),
    });
    console.log(values.json ? JSON.stringify(res, null, 2) : `keeper-pass2: ${res.action} — ${res.reason}`);
  } else {
    const batch = runHeadlessPass2Batch({
      repoRoot: process.cwd(),
      receiptPaths: receiptList,
      ...(values.date ? { today: values.date } : {}),
    });
    if (values.json) {
      console.log(JSON.stringify(batch, null, 2));
    } else {
      console.log(
        `keeper-pass2 batch: ${batch.closed} closed, ${batch.deferred} deferred (needsAgentPass2=${batch.needsAgentPass2})`,
      );
      for (const e of batch.entries) {
        console.log(`  - ${e.id}: ${e.decision.action} — ${e.decision.reason}`);
      }
    }
  }
}
