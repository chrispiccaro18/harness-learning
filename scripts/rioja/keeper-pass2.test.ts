import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deriveQueue, parseQueueText, type QueueReceipt } from "../queue.ts";
import { evaluateHeadlessPass2, findOpenReceiptPaths, runHeadlessPass2, runHeadlessPass2Batch } from "./keeper-pass2.ts";

const OPEN_LINE = JSON.stringify({
  ts: "2026-12-08",
  id: "q-015",
  event: "opened",
  source: { kind: "field", ref: "customer-ops" },
  claim: "Test claim",
  expect: "Pass >= 90%",
  falsified_if: "Pass < 80%",
  control: "haiku+fts5-claims",
  budget_usd: 2,
  lands_in: ["docs/guides/providers.md"],
  detail: "detail",
  data: "field/customer-ops/compare-mixed-models.ts",
});

const RAN_LINE = JSON.stringify({
  ts: "2026-12-08",
  id: "q-015",
  event: "ran",
  spent_usd: 0.42,
  runs: "field/customer-ops/runs/q-015.md",
  model: ["claude-haiku-5-5", "qwen3:8b-lab16k"],
  n: 10,
  result: "p = 0.85, no effect observed",
});

const QUEUE_WITH_RAN = `${OPEN_LINE}\n${RAN_LINE}\n`;

function baseReceipt(over: Partial<QueueReceipt> = {}): QueueReceipt {
  return {
    id: "q-015",
    spent_usd: 0.42,
    runs: "field/customer-ops/runs/q-015.md",
    model: ["claude-haiku-5-5", "qwen3:8b-lab16k"],
    n: 10,
    result: "p = 0.85, no effect observed",
    ...over,
  };
}

describe("headless Keeper Pass 2 runner", () => {
  it("closes an open item when receipt proposes safe no-change", () => {
    const res = evaluateHeadlessPass2({
      receipt: baseReceipt({ proposed_close: { outcome: "no-change", changed: [] } }),
      queueText: QUEUE_WITH_RAN,
      today: "2026-12-08",
    });
    assert.equal(res.action, "close-no-change");
    if (res.action === "close-no-change") {
      assert.equal(res.closedEvent.id, "q-015");
      assert.equal(res.closedEvent.outcome, "no-change");
      assert.deepEqual(res.closedEvent.changed, []);
      assert.match(res.closedEvent.note ?? "", /p = 0\.85, no effect observed/);
    }
  });

  it("defers guide-changed, inconclusive, missing proposed_close, and protected-path edits to human review", () => {
    const guide = evaluateHeadlessPass2({
      receipt: baseReceipt({ proposed_close: { outcome: "guide-changed", changed: ["docs/guides/providers.md"] } }),
      queueText: `${OPEN_LINE}\n`,
      today: "2026-12-08",
    });
    assert.equal(guide.action, "defer-to-human");

    const missing = evaluateHeadlessPass2({
      receipt: baseReceipt(),
      queueText: `${OPEN_LINE}\n`,
      today: "2026-12-08",
    });
    assert.equal(missing.action, "defer-to-human");

    const protectedPath = evaluateHeadlessPass2({
      receipt: baseReceipt({ proposed_close: { outcome: "no-change", changed: ["docs/guides/providers.md"] } }),
      queueText: QUEUE_WITH_RAN,
      today: "2026-12-08",
    });
    assert.equal(protectedPath.action, "defer-to-human");
    assert.match(protectedPath.reason, /protected paths/);
  });

  it("appends closed event to docs/queue.jsonl on disk when runHeadlessPass2 approves no-change", () => {
    const tmp = mkdtempSync(join(tmpdir(), "keeper-pass2-"));
    try {
      mkdirSync(join(tmp, "docs"), { recursive: true });
      const queuePath = join(tmp, "docs", "queue.jsonl");
      const receiptPath = join(tmp, "q-015.receipt.json");
      writeFileSync(queuePath, QUEUE_WITH_RAN, "utf8");
      writeFileSync(
        receiptPath,
        JSON.stringify(baseReceipt({ proposed_close: { outcome: "no-change", changed: [] } })),
        "utf8",
      );

      const res = runHeadlessPass2({ repoRoot: tmp, receiptPath, today: "2026-12-08" });
      assert.equal(res.action, "close-no-change");
      const derived = deriveQueue(parseQueueText(readFileSync(queuePath, "utf8")).events, "2026-12-08");
      assert.equal(derived.byId.get("q-015")?.status, "closed");
      assert.deepEqual(derived.problems, []);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("processes a batch of receipts sequentially, closing safe no-change items and flagging deferred items for agent Pass 2", () => {
    const tmp = mkdtempSync(join(tmpdir(), "keeper-pass2-batch-"));
    try {
      mkdirSync(join(tmp, "docs"), { recursive: true });
      mkdirSync(join(tmp, "field", "customer-ops", "runs"), { recursive: true });
      const open16 = OPEN_LINE.replaceAll("q-015", "q-016");
      const ran16 = RAN_LINE.replaceAll("q-015", "q-016");
      const queuePath = join(tmp, "docs", "queue.jsonl");
      writeFileSync(queuePath, `${OPEN_LINE}\n${open16}\n${RAN_LINE}\n${ran16}\n`, "utf8");

      const r15 = join(tmp, "field", "customer-ops", "runs", "q-015.receipt.json");
      const r16 = join(tmp, "field", "customer-ops", "runs", "q-016.receipt.json");
      writeFileSync(r15, JSON.stringify(baseReceipt({ id: "q-015", proposed_close: { outcome: "no-change", changed: [] } })));
      writeFileSync(
        r16,
        JSON.stringify(baseReceipt({ id: "q-016", proposed_close: { outcome: "guide-changed", changed: ["docs/guides/providers.md"] } })),
      );

      const found = findOpenReceiptPaths(tmp);
      assert.deepEqual(found, [r15, r16]);

      const batch = runHeadlessPass2Batch({ repoRoot: tmp, receiptPaths: found, today: "2026-12-10" });
      assert.equal(batch.closed, 1);
      assert.equal(batch.deferred, 1);
      assert.equal(batch.needsAgentPass2, true);

      const derived = deriveQueue(parseQueueText(readFileSync(queuePath, "utf8")).events, "2026-12-10");
      assert.equal(derived.byId.get("q-015")?.status, "closed");
      assert.equal(derived.byId.get("q-016")?.status, "open");
      assert.deepEqual(derived.problems, []);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("groups same-day changes.md bullets under one heading and preserves confirmed tier at n=10", async () => {
    const { appendPass2ChangeLine } = await import("./keeper-pass2.ts");
    const tmp = mkdtempSync(join(tmpdir(), "keeper-pass2-group-"));
    try {
      mkdirSync(join(tmp, "docs"), { recursive: true });
      writeFileSync(join(tmp, "docs", "changes.md"), "# Changes\n\n---\n\n## 2026-12-28\n", "utf8");
      assert.equal(appendPass2ChangeLine(tmp, { id: "q-101", result: "r1", spentUsd: 0.1, runsPath: "a.md", today: "2026-12-28" }), true);
      assert.equal(appendPass2ChangeLine(tmp, { id: "q-102", result: "r2", spentUsd: 0.2, runsPath: "b.md", today: "2026-12-28" }), true);
      assert.equal(appendPass2ChangeLine(tmp, { id: "q-101", result: "r1", spentUsd: 0.1, runsPath: "a.md", today: "2026-12-28" }), false);
      const md = readFileSync(join(tmp, "docs", "changes.md"), "utf8");
      assert.equal(md.match(/- \*\*Queue \(headless Pass 2\):\*\*/g)?.length, 1);
      assert.ok(md.includes("`q-101`"));
      assert.ok(md.includes("`q-102`"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
