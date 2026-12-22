import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { VersionLine } from "../field/customer-ops/version.ts";
import {
  appendQueueEvent,
  buildKeeperDigest,
  checkQueueText,
  classifyFieldClaims,
  DEFAULT_QUEUE_FILE,
  deriveQueue,
  isReceiptLogged,
  loadUnqueuedWatchPicks,
  type OpenInput,
  parseQueueText,
  parseWatchRef,
  prepareCloseEvent,
  prepareDropEvent,
  prepareOpenEvent,
  prepareRanEvent,
  type QueueReceipt,
  readFieldHarnesses,
  readQueueEvents,
  renderDigestMarkdown,
  scanFieldPlanOpenItems,
  scanPendingReceipts,
  unloggedReceiptBlocker,
  validateReceipt,
} from "./queue.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function sampleLabOpen(overrides: Partial<OpenInput> = {}): OpenInput {
  return {
    source: { kind: "lab", ref: "docs/lab.md#tools" },
    claim: "Adding total item count to an empty search cuts retry loops.",
    expect: "Mean turns on empty-result cases drop by >= 2 without lowering pass rate.",
    falsified_if: "Mean turns stay within 1 of control or pass rate drops (p < 0.05).",
    control: "bare 0-found message in the same sweep",
    budget_usd: 10,
    estimate_usd: 0.35,
    lands_in: ["docs/guides/tool-design.md"],
    detail: "Desk empty-search trap x 2 arms x 10 runs on claude-haiku-5-5.",
    ...overrides,
  };
}

describe("docs/queue.jsonl on disk", () => {
  it("passes schema and limit checks with zero problems", () => {
    const text = readFileSync(DEFAULT_QUEUE_FILE, "utf8");
    assert.deepEqual(checkQueueText(text, "2026-12-02"), []);
    const derived = deriveQueue(parseQueueText(text).events, "2026-12-02");
    assert.equal(derived.items.length >= 3, true);
    assert.ok(derived.open.length <= 3);
  });
});

describe("queue reducer and write gates", () => {
  it("tracks cumulative spend, age and expiry only on open items", () => {
    const e1 = prepareOpenEvent(deriveQueue([], "2026-12-01"), sampleLabOpen(), "2026-12-01");
    const r1 = prepareRanEvent(
      deriveQueue([e1], "2026-12-03"),
      {
        id: "q-001",
        spent_usd: 0.25,
        runs: "experiments/03-empty/README.md",
        model: "claude-haiku-5-5",
        n: 5,
        result: "Screened 5/5.",
      },
      "2026-12-03",
    ).event;

    const mid = deriveQueue([e1, r1], "2026-12-10");
    assert.equal(mid.open.length, 1);
    assert.equal(mid.open[0]!.spent_usd, 0.25);
    assert.equal(mid.open[0]!.age_days, 7);
    assert.equal(mid.open[0]!.expired, false);

    // 15 days after last touch (2026-12-03 -> 2026-12-18) flags expired on open item.
    const stale = deriveQueue([e1, r1], "2026-12-18");
    assert.equal(stale.open[0]!.age_days, 15);
    assert.equal(stale.open[0]!.expired, true);
    assert.equal(stale.problems.length, 1);
    assert.match(stale.problems[0]!, /untouched for 15 days/);

    // Once closed, later dates never mark it expired.
    const c1 = prepareCloseEvent(
      deriveQueue([e1, r1], "2026-12-04"),
      { id: "q-001", outcome: "no-change", changed: [] },
      "2026-12-04",
    );
    const afterClose = deriveQueue([e1, r1, c1], "2027-03-01");
    assert.equal(afterClose.open.length, 0);
    assert.deepEqual(afterClose.problems, []);

    // A single final sweep that overshoots a sub-$10 budget_usd (still <= $10 lab cap)
    // flags while open and clears checkQueueText problems once closed.
    const qSub = prepareOpenEvent(deriveQueue([], "2026-12-01"), sampleLabOpen({ budget_usd: 3 }), "2026-12-01");
    const rOver = prepareRanEvent(
      deriveQueue([qSub], "2026-12-02"),
      { id: "q-001", spent_usd: 4.21, runs: "field/x/runs/q-001.md", model: "claude-haiku-5-5", n: 10, result: "Done." },
      "2026-12-02",
    ).event;
    const openOver = deriveQueue([qSub, rOver], "2026-12-02");
    assert.equal(openOver.items[0]!.over_budget, true);
    assert.equal(openOver.problems.length, 1);
    const cOver = prepareCloseEvent(openOver, { id: "q-001", outcome: "no-change", changed: [] }, "2026-12-02");
    const closedOver = deriveQueue([qSub, rOver, cOver], "2026-12-02");
    assert.equal(closedOver.items[0]!.over_budget, true);
    assert.deepEqual(closedOver.problems, []);
  });

  it("enforces at most 3 open hypotheses, Ground Rule 8, source payloads and $10 cap", () => {
    const events = [];
    for (const day of ["2026-12-01", "2026-12-01", "2026-12-02"]) {
      const ev = prepareOpenEvent(deriveQueue(events, day), sampleLabOpen(), day);
      events.push(ev);
    }
    const threeOpen = deriveQueue(events, "2026-12-02");
    assert.equal(threeOpen.open.length, 3);
    assert.equal(threeOpen.nextId, "q-004");

    // 4th open item is refused.
    assert.throws(
      () => prepareOpenEvent(threeOpen, sampleLabOpen(), "2026-12-02"),
      /3 are already open/,
    );

    // Dropping one frees a slot for q-004.
    events.push(prepareDropEvent(threeOpen, { id: "q-002", reason: "superseded" }, "2026-12-02"));
    const twoOpen = deriveQueue(events, "2026-12-02");
    const q4 = prepareOpenEvent(twoOpen, sampleLabOpen(), "2026-12-02");
    assert.equal(q4.id, "q-004");

    // Missing expect / falsified_if / control rejected on forward items.
    const empty = deriveQueue([], "2026-12-02");
    assert.throws(
      () => prepareOpenEvent(empty, sampleLabOpen({ expect: "" }), "2026-12-02"),
      /expect is required/,
    );
    assert.throws(
      () => prepareOpenEvent(empty, sampleLabOpen({ falsified_if: "   " }), "2026-12-02"),
      /falsified_if is required/,
    );
    assert.throws(
      () => prepareOpenEvent(empty, sampleLabOpen({ control: "" }), "2026-12-02"),
      /control is required/,
    );

    // Budget > $10 or estimate > budget rejected.
    assert.throws(
      () => prepareOpenEvent(empty, sampleLabOpen({ budget_usd: 15 }), "2026-12-02"),
      /exceeds the \$10/,
    );
    assert.throws(
      () => prepareOpenEvent(empty, sampleLabOpen({ budget_usd: 5, estimate_usd: 6 }), "2026-12-02"),
      /estimate_usd \(\$6\) exceeds budget_usd \(\$5\)/,
    );

    // Watch requires 5-field brief; field requires detail + data.
    assert.throws(
      () =>
        prepareOpenEvent(
          empty,
          sampleLabOpen({ source: { kind: "watch", ref: "opencode commit:abc" } }),
          "2026-12-02",
        ),
      /watch items require a brief/,
    );
    assert.throws(
      () =>
        prepareOpenEvent(
          empty,
          sampleLabOpen({ source: { kind: "field", ref: "customer-ops@123" } }),
          "2026-12-02",
        ),
      /field items require a non-empty data pointer/,
    );
  });

  it("refuses closing without a run, refuses guide-changed without files, and stops sweeps once budget is spent", () => {
    const q1 = prepareOpenEvent(deriveQueue([], "2026-12-01"), sampleLabOpen({ budget_usd: 2 }), "2026-12-01");
    const openState = deriveQueue([q1], "2026-12-01");

    // Closing with zero runs is rejected.
    assert.throws(
      () => prepareCloseEvent(openState, { id: "q-001", outcome: "no-change", changed: [] }, "2026-12-01"),
      /no "ran" event/,
    );

    // A sweep hitting the $2 budget logs the spend and emits a warning, then blocks a further sweep.
    const { event: r1, warning } = prepareRanEvent(
      openState,
      {
        id: "q-001",
        spent_usd: 2,
        runs: "experiments/03-x/README.md",
        model: "claude-haiku-5-5",
        n: 10,
        result: "10/10 on both arms.",
      },
      "2026-12-02",
    );
    assert.match(warning ?? "", /spent \$2 of its \$2 budget/);

    const maxedState = deriveQueue([q1, r1], "2026-12-02");
    assert.throws(
      () =>
        prepareRanEvent(
          maxedState,
          {
            id: "q-001",
            spent_usd: 0.1,
            runs: "experiments/03-x/README.md#2",
            model: "claude-haiku-5-5",
            n: 5,
            result: "extra",
          },
          "2026-12-02",
        ),
      /already spent \$2 of its \$2 budget/,
    );

    // guide-changed requires changed paths.
    assert.throws(
      () => prepareCloseEvent(maxedState, { id: "q-001", outcome: "guide-changed", changed: [] }, "2026-12-02"),
      /requires at least one path in changed/,
    );
  });
});

describe("experiment receipt.json handoff and retire guard", () => {
  it("surfaces unlogged receipts in digest, blocks retire until logged, and clears once logged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "queue-receipt-"));
    try {
      mkdirSync(join(dir, "docs"), { recursive: true });
      mkdirSync(join(dir, "experiments", "03-empty-search"), { recursive: true });
      const queueFile = join(dir, "docs", "queue.jsonl");

      const q1 = prepareOpenEvent(deriveQueue([], "2026-12-02"), sampleLabOpen(), "2026-12-02");
      appendQueueEvent(queueFile, q1);

      const receiptObj = {
        id: "q-001",
        ts: "2026-12-03",
        spent_usd: 0.18,
        runs: "experiments/03-empty-search/README.md",
        model: "claude-haiku-5-5",
        n: 10,
        result: "Total-count hint cut mean turns from 6.4 to 3.1 (10/10 pass).",
        proposed_close: {
          outcome: "guide-changed" as const,
          changed: ["docs/guides/tool-design.md"],
        },
      };
      assert.equal(validateReceipt(receiptObj).problems.length, 0);
      writeFileSync(
        join(dir, "experiments", "03-empty-search", "receipt.json"),
        JSON.stringify(receiptObj, null, 2),
      );

      // Before logging: pending in scan + blocks retire + shown in digest.
      const before = deriveQueue(readQueueEvents(queueFile), "2026-12-03");
      assert.equal(scanPendingReceipts(dir, before).length, 1);
      assert.match(unloggedReceiptBlocker(dir, "experiments/03-empty-search", queueFile) ?? "", /not been logged/);

      const digestBefore = await buildKeeperDigest({ root: dir, queueFile, today: "2026-12-03", noGh: true });
      assert.equal(digestBefore.pending_receipts.length, 1);
      assert.match(renderDigestMarkdown(digestBefore), /--from-receipt experiments\/03-empty-search\/receipt\.json/);

      // Log `ran` from receipt: clears pending list and unblocks retire.
      const { event: ranEv } = prepareRanEvent(before, receiptObj, "2026-12-03");
      appendQueueEvent(queueFile, ranEv);

      const after = deriveQueue(readQueueEvents(queueFile), "2026-12-03");
      assert.equal(isReceiptLogged(after, receiptObj), true);
      assert.equal(scanPendingReceipts(dir, after).length, 0);
      assert.equal(unloggedReceiptBlocker(dir, "experiments/03-empty-search", queueFile), null);

      // Field harness run receipts (`field/*/runs/*.receipt.json`) are scanned and cleared once ingested too.
      const qField = prepareOpenEvent(
        after,
        sampleLabOpen({
          source: { kind: "field", ref: "field/customer-ops/DECISIONS.md D-06" },
          data: "field/customer-ops/compare-cannot-answer.ts",
        }),
        "2026-12-03",
      );
      appendQueueEvent(queueFile, qField);

      const fieldRunsDir = join(dir, "field", "customer-ops", "runs");
      mkdirSync(fieldRunsDir, { recursive: true });
      const fieldReceipt: QueueReceipt = {
        id: qField.id,
        spent_usd: 0.24,
        runs: "field/customer-ops/README.md#cannot-answer-wording-q-004",
        model: "claude-haiku-5-5",
        harness: "fa2a4bb88920",
        n: 10,
        result: "strict-prose and kit-09a compared across 6 scenarios x 10 batches.",
      };
      writeFileSync(join(fieldRunsDir, `${qField.id}.receipt.json`), JSON.stringify(fieldReceipt, null, 2));

      const beforeField = deriveQueue(readQueueEvents(queueFile), "2026-12-03");
      const pendingField = scanPendingReceipts(dir, beforeField);
      assert.equal(pendingField.length, 1);
      assert.equal(pendingField[0]?.path, `field/customer-ops/runs/${qField.id}.receipt.json`);

      const { event: fieldRanEv } = prepareRanEvent(beforeField, fieldReceipt, "2026-12-03");
      assert.equal(fieldRanEv.harness, "fa2a4bb88920");
      appendQueueEvent(queueFile, fieldRanEv);

      const afterField = deriveQueue(readQueueEvents(queueFile), "2026-12-03");
      assert.equal(scanPendingReceipts(dir, afterField).length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("field versions.jsonl claim intake (without mutating versions.jsonl)", () => {
  it("ignores self-disposed and lab-linked versions, and splits remaining claims into new vs watching", () => {
    const versions: VersionLine[] = [
      {
        ts: "2026-12-01",
        id: "v1",
        parent: null,
        origin: "built",
        by: "agent",
        use_case: "all",
        what: "init",
        why: "plan",
        eval: "10/10",
        claim: "none: first build",
        lab: null,
        commit: null,
      },
      {
        ts: "2026-12-01",
        id: "v2",
        parent: "v1",
        origin: "field-fix",
        by: "agent",
        use_case: "all",
        what: "domain tweak",
        why: "ticket",
        eval: "1/1",
        claim: "domain only",
        lab: null,
        commit: null,
      },
      {
        ts: "2026-12-01",
        id: "v3",
        parent: "v2",
        origin: "field-fix",
        by: "agent",
        use_case: "all",
        what: "prior general fix",
        why: "trace",
        eval: "5/5",
        claim: "Optional inspection tools go uncalled without a before-hook.",
        lab: null,
        commit: "abc1234",
      },
      {
        ts: "2026-12-04",
        id: "v4",
        parent: "v3",
        origin: "field-fix",
        by: "agent",
        use_case: "all",
        what: "queued general fix",
        why: "trace",
        eval: "5/5",
        claim: "Shared tool list caches prefix across roles.",
        lab: null,
        commit: "def5678",
      },
      {
        ts: "2026-12-05",
        id: "v5",
        parent: "v4",
        origin: "field-fix",
        by: "agent",
        use_case: "all",
        what: "fresh general fix",
        why: "trace",
        eval: "5/5",
        claim: "Subagent handoffs drop negations unless structured.",
        lab: null,
        commit: "fed9876",
      },
    ];

    const queuedV4 = prepareOpenEvent(
      deriveQueue([], "2026-12-04"),
      sampleLabOpen({
        source: { kind: "field", ref: "customer-ops@v4" },
        data: "field/customer-ops/compare-knowledge.ts",
      }),
      "2026-12-04",
    );
    const derived = deriveQueue([queuedV4], "2026-12-05");
    const report = classifyFieldClaims([{ harness: "customer-ops", versions }], derived.items, "2026-12-03");

    assert.equal(report.ignoredCount, 2); // v1 ("none: ..."), v2 ("domain only")
    assert.equal(report.linkedCount, 1); // v4 (matched via queue source.ref customer-ops@v4)
    assert.deepEqual(
      report.watchingClaims.map((c) => c.id),
      ["v3"],
    );
    assert.deepEqual(
      report.newClaims.map((c) => c.id),
      ["v5"],
    );
  });

  it("classifies today's customer-ops/versions.jsonl with zero unlinked claims", () => {
    const derived = deriveQueue(readQueueEvents(DEFAULT_QUEUE_FILE), "2026-12-02");
    const report = classifyFieldClaims(readFieldHarnesses(ROOT), derived.items, "2026-12-01");
    assert.deepEqual(report.newClaims, []);
    assert.deepEqual(report.watchingClaims, []);
  });

  it("parses watch source refs for watch:record close-out", () => {
    assert.deepEqual(parseWatchRef("openclaw pr:#210125"), { repo: "openclaw", id: "pr:#210125" });
    assert.deepEqual(parseWatchRef("anomalyco/opencode commit:0d11353"), {
      repo: "anomalyco/opencode",
      id: "commit:0d11353",
    });
    assert.equal(parseWatchRef("malformed-ref"), null);
  });

  it("scans field/*/PLAN.md ## Open bullets and hides items once queued", () => {
    const tmp = mkdtempSync(join(tmpdir(), "queue-plan-open-"));
    try {
      mkdirSync(join(tmp, "field", "demo"), { recursive: true });
      writeFileSync(
        join(tmp, "field", "demo", "PLAN.md"),
        [
          "# Demo",
          "",
          "## Open",
          "",
          "- **Upgrade `stopWhen` to sole-call halting**: verify co-batched replies are not dropped.",
          "",
        ].join("\n"),
      );
      const empty = deriveQueue([], "2026-12-02");
      const openItems = scanFieldPlanOpenItems(tmp, empty.items);
      assert.equal(openItems.length, 1);
      const first = openItems[0]!;
      const plainTitle = first.title.replace(/`/g, "");

      const queued = prepareOpenEvent(
        empty,
        sampleLabOpen({
          source: { kind: "field", ref: first.path },
          claim: `${plainTitle}: verify on dev cases.`,
          data: "field/demo/agents.ts",
        }),
        "2026-12-02",
      );
      const afterQueue = scanFieldPlanOpenItems(tmp, deriveQueue([queued], "2026-12-02").items);
      assert.equal(
        afterQueue.some((i) => i.title === first.title),
        false,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to main checkout scratch/meta/*.json when linked worktree has none", () => {
    const wtRoot = mkdtempSync(join(tmpdir(), "queue-wt-"));
    const mainRoot = mkdtempSync(join(tmpdir(), "queue-main-"));
    try {
      mkdirSync(join(mainRoot, "scratch", "meta"), { recursive: true });
      mkdirSync(join(wtRoot, "watch"), { recursive: true });
      writeFileSync(
        join(wtRoot, "watch", "decisions.jsonl"),
        JSON.stringify({
          date: "2026-12-02",
          repo: "anomalyco/opencode",
          name: "opencode",
          id: "commit:settled1",
          outcome: "integrated",
          note: "done",
        }) + "\n",
      );
      writeFileSync(
        join(mainRoot, "scratch", "meta", "2026-12-02.json"),
        JSON.stringify({
          kind: "cross-repo-meta",
          generated_at: "2026-12-02T00:00:00Z",
          telemetry: {},
          synthesis: {
            model_used: "claude-haiku-5-5",
            executive_summary: "test",
            convergences: [],
            proposed_patterns: [],
            track_a_batch: [],
            input_tokens: 1,
            output_tokens: 1,
            cost_usd: 0.001,
            top_track_b_candidates: [
              {
                rank: 1,
                repo: "anomalyco/opencode",
                id: "commit:settled1",
                title: "Already settled",
                promotion_reason: "r",
                minimal_trap_hypothesis: "h",
                lesson_or_template: "04",
                fork_command: "npm run new -- x",
              },
              {
                rank: 2,
                repo: "openclaw/openclaw",
                id: "pr:#999",
                title: "Fresh watch candidate",
                promotion_reason: "r",
                minimal_trap_hypothesis: "test trap",
                lesson_or_template: "06",
                fork_command: "npm run new -- y",
              },
            ],
          },
        }),
      );

      const res = loadUnqueuedWatchPicks(wtRoot, [], mainRoot);
      assert.equal(res.meta_file, "scratch/meta/2026-12-02.json (main checkout)");
      assert.deepEqual(
        res.candidates.map((c) => c.id),
        ["pr:#999"],
      );
    } finally {
      rmSync(wtRoot, { recursive: true, force: true });
      rmSync(mainRoot, { recursive: true, force: true });
    }
  });
});

describe("receipt sweep ref (rioja)", () => {
  const base = { id: "q-001", spent_usd: 0.1, runs: "field/x/runs/q-001.md", model: "m", n: 10, result: "r" };
  const sweep = { job: "q-001", attempt: 1, run_sha256: "a".repeat(64) };

  it("accepts a well-formed sweep ref and carries it into the ran line", () => {
    assert.deepEqual(validateReceipt({ ...base, sweep }).problems, []);
    const derived = deriveQueue([prepareOpenEvent(deriveQueue([], "2026-12-06"), sampleLabOpen(), "2026-12-06")], "2026-12-06");
    const { event } = prepareRanEvent(derived, { ...base, sweep }, "2026-12-06");
    assert.deepEqual(event.sweep, sweep);
    assert.deepEqual(checkQueueText([event].map((e) => JSON.stringify(e)).join("\n")).filter((p) => /sweep/.test(p)), []);
  });

  it("rejects a malformed sweep ref", () => {
    const msg = validateReceipt({ ...base, sweep: { job: "sweep-1", attempt: 0, run_sha256: "ABC" } }).problems.join("\n");
    assert.match(msg, /sweep\.job must be a rioja job id/);
    assert.match(msg, /sweep\.attempt must be a positive integer/);
    assert.match(msg, /sweep\.run_sha256 must be 64 lowercase hex/);
  });
});
