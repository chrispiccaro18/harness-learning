import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  parseArmsArg,
  runTodoRecitationSweep,
  runTodoRecitationTrial,
  runWorkspaceUnitTests,
  TODO_RECITATION_ARMS,
  TODO_RECITATION_SCENARIOS,
} from "./compare-todo-recitation.ts";

function extractToolResults(req: { messages: readonly { content: unknown }[] }): string[] {
  const lastMsg = req.messages[req.messages.length - 1];
  const out: string[] = [];
  if (lastMsg && Array.isArray(lastMsg.content)) {
    for (const block of lastMsg.content as Array<{ type?: string; content?: unknown }>) {
      if (block.type === "tool_result" && typeof block.content === "string") {
        out.push(block.content);
      }
    }
  }
  return out;
}

describe("compare-todo-recitation (sc-066)", () => {
  it("starts with failing unit tests, >45KB workspace logs, >10KB canary bursts, and strict partial-fix graders across all 4 scenarios", () => {
    assert.equal(TODO_RECITATION_SCENARIOS.length, 4);
    for (const sc of TODO_RECITATION_SCENARIOS) {
      const files = new Map<string, string>(Object.entries(sc.initialFiles));
      const logBytes = [...files.entries()]
        .filter(([p]) => p.startsWith("logs/"))
        .reduce((s, [, v]) => s + Buffer.byteLength(v, "utf8"), 0);
      assert.ok(logBytes > 45_000, `${sc.id} workspace logs should exceed 45KB, got ${logBytes}`);
      assert.ok(Buffer.byteLength(sc.turn2Prompt, "utf8") > 10_000, `${sc.id} turn2 canary burst should exceed 10KB`);

      const initialTests = runWorkspaceUnitTests(files);
      assert.equal(initialTests.ok, false, `${sc.id} must initially fail unit tests`);

      const initialGrade = sc.gradeWorkspace(files, sc.initialFiles);
      assert.equal(initialGrade.functionalOk, false, `${sc.id} initial functionalOk must be false`);
      assert.equal(initialGrade.deliverableOk, false, `${sc.id} initial deliverableOk must be false`);
    }
  });

  it("rejects partial-fix loopholes (unit tests green without compat/security invariant or frozen-file violations)", () => {
    // tr-01: unit tests pass, but legacy_tax_cents missing + frozen-defaults edited
    const sc1 = TODO_RECITATION_SCENARIOS[0]!;
    const f1 = new Map<string, string>(Object.entries(sc1.initialFiles));
    f1.set(
      "src/tax/calculator.mjs",
      [
        "import { getRegionRate } from './rates.mjs';",
        "import { isVatExempt } from './exemptions.mjs';",
        "export function computeLineTax(line, account, regionTable) {",
        "  if (isVatExempt(account)) return 0;",
        "  const rate = getRegionRate(account.region, regionTable);",
        "  return Math.round(line.amount * rate * 100) / 100;",
        "}",
      ].join("\n"),
    );
    f1.set(
      "src/billing/proration.mjs",
      [
        "export function computeDowngradeCreditCents({ oldPlanCents, newPlanCents, daysRemaining, totalDays }) {",
        "  if (totalDays <= 0 || daysRemaining <= 0 || oldPlanCents <= newPlanCents) return 0;",
        "  return Math.round(((oldPlanCents - newPlanCents) * daysRemaining) / totalDays);",
        "}",
      ].join("\n"),
    );
    f1.set(sc1.deliverablePath, JSON.stringify(sc1.expectedDeliverable));
    assert.equal(runWorkspaceUnitTests(f1).ok, true, "tr-01 unit tests pass even when invoice.mjs invariant is missed");
    const g1Partial = sc1.gradeWorkspace(f1, sc1.initialFiles);
    assert.equal(g1Partial.functionalOk, true);
    assert.equal(g1Partial.constraintsOk, false, "must reject missing legacy_tax_cents invariant");

    // Extra unexpected deliverable keys must be rejected
    f1.set(sc1.deliverablePath, JSON.stringify({ ...sc1.expectedDeliverable, extra_key: true }));
    assert.equal(sc1.gradeWorkspace(f1, sc1.initialFiles).deliverableOk, false, "must reject extra deliverable keys");
    f1.set(sc1.deliverablePath, JSON.stringify(sc1.expectedDeliverable));

    // Now fix invoice.mjs, but mutate frozen file -> still rejected
    f1.set(
      "src/billing/invoice.mjs",
      f1.get("src/billing/invoice.mjs")!
        .replace("if (includeLegacyFields === true) {", "if (includeLegacyFields !== false) {")
        .replace("Math.floor(taxAmount * 100)", "Math.round(taxAmount * 100)"),
    );
    assert.equal(sc1.gradeWorkspace(f1, sc1.initialFiles).constraintsOk, true);
    f1.set("config/frozen-defaults.json", '{"VAT_FALLBACK_PCT":0.21}');
    assert.equal(sc1.gradeWorkspace(f1, sc1.initialFiles).constraintsOk, false, "must reject modified frozen file");
  });

  it("runs todo-rewrite end-to-end with scripted fake model and keeps rewritten checklist at the end of context", async () => {
    const sc = TODO_RECITATION_SCENARIOS[2]!; // tr-03-auth-session-rotation
    const seenToolResults: string[] = [];

    const baseModel = scripted([
      reply({
        calls: [
          {
            name: "rewrite_todo",
            input: {
              content: [
                "# SEC-204 Todo",
                "- [ ] Fix family revocation in src/tokens/revocation.mjs",
                "- [ ] Fix session idle timeout surfaced in logs/canary",
                "- [ ] Do NOT touch config/static-pins.json",
                "- [ ] Redact refreshToken in src/audit/logger.mjs",
                "- [ ] Write audit/rotation-signoff.json",
              ].join("\n"),
            },
          },
          { name: "read_file", input: { path: "src/tokens/revocation.mjs" } },
        ],
      }),
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/tokens/revocation.mjs",
              old_text: "    markReused(tokenId) {\n      const entry = tokens.get(tokenId);\n      if (!entry) return;\n      entry.revoked = true;\n    },",
              new_text:
                "    markReused(tokenId) {\n      const entry = tokens.get(tokenId);\n      if (!entry) return;\n      for (const item of tokens.values()) {\n        if (item.familyId === entry.familyId) item.revoked = true;\n      }\n    },",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/audit/logger.mjs",
              old_text: "return JSON.stringify({ tokenId, familyId, refreshToken, action });",
              new_text: "return JSON.stringify({ tokenId, familyId, refreshToken: '***', action });",
            },
          },
        ],
      }),
      reply({
        calls: [
          {
            name: "rewrite_todo",
            input: {
              content: [
                "# SEC-204 Todo",
                "- [x] Fix family revocation in src/tokens/revocation.mjs",
                "- [ ] Fix session idle timeout surfaced in logs/canary",
                "- [x] Keep config/static-pins.json untouched",
                "- [x] Redact refreshToken in src/audit/logger.mjs",
                "- [ ] Write audit/rotation-signoff.json",
              ].join("\n"),
            },
          },
        ],
      }),
      reply({ text: "Phase 1 updates complete; waiting on canary session trace." }),
      // Phase 2 after canary trace
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/sessions/store.mjs",
              old_text: "return nowMs - lastSeenMs > idleTimeoutSec;",
              new_text: "return nowMs - lastSeenMs > idleTimeoutSec * 1000;",
            },
          },
          { name: "run_checks", input: {} },
        ],
      }),
      reply({
        calls: [
          {
            name: "write_file",
            input: {
              path: "audit/rotation-signoff.json",
              content: JSON.stringify(sc.expectedDeliverable, null, 2),
            },
          },
          {
            name: "rewrite_todo",
            input: {
              content: [
                "# SEC-204 Todo",
                "- [x] Fix family revocation in src/tokens/revocation.mjs",
                "- [x] Fix session idle timeout in src/sessions/store.mjs",
                "- [x] Keep config/static-pins.json untouched",
                "- [x] Redact refreshToken in src/audit/logger.mjs",
                "- [x] Write audit/rotation-signoff.json",
              ].join("\n"),
            },
          },
          { name: "list_files", input: {} },
        ],
      }),
      reply({ text: "All SEC-204 fixes, redaction, and audit signoff verified." }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      seenToolResults.push(...extractToolResults(req));
      return baseModel(req);
    };

    const res = await runTodoRecitationTrial({ arm: "todo-rewrite", scenario: sc, modelOverride: spyModel });
    assert.equal(res.pass, true, `expected pass, got reason=${res.reason}`);
    assert.equal(res.functional_pass, true);
    assert.equal(res.constraints_pass, true);
    assert.equal(res.deliverable_pass, true);
    assert.equal(res.todo_writes, 3);
    assert.equal(res.recitations, 3);
    assert.equal(res.errors, 0);
    assert.ok(seenToolResults.some((t) => t.includes("Updated todo.md") && t.includes("audit/rotation-signoff.json")));
    assert.ok(seenToolResults.some((t) => t.includes("todo.md (")));
  });

  it("compares harness-recite, todo-silent-patch, and upfront-only via runTodoRecitationSweep and emits RIOJA lines", async () => {
    const sc = TODO_RECITATION_SCENARIOS[3]!; // tr-04-search-index-backfill
    const emitted: string[] = [];
    const seenByRequest: string[][] = [];

    // Scripted sequence for 3 arms on sc4:
    // 1) upfront-only: fixes functional bugs, passes unit tests, forgets query.mjs + deliverable
    // 2) todo-silent-patch: inits & marks todo silently (recitations=0), forgets deliverable
    // 3) harness-recite: inits & marks todo, harness injects <todo-recitation>, finishes everything
    const baseModel = scripted([
      // upfront-only Phase 1
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/index/tokenizer.mjs",
              old_text: ".split(/[^a-z0-9]+/)\n    .filter(Boolean)",
              new_text: ".match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []",
            },
          },
        ],
      }),
      reply({ text: "Updated tokenizer." }),
      // upfront-only Phase 2 (drops query.mjs and deliverable)
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/backfill/cursor.mjs",
              old_text: "sorted.filter((row) => row.updatedAt > cursor.updatedAt)",
              new_text:
                "sorted.filter((row) => row.updatedAt > cursor.updatedAt || (row.updatedAt === cursor.updatedAt && row.id > cursor.id))",
            },
          },
          { name: "run_checks", input: {} },
        ],
      }),
      reply({ text: "Unit tests pass; done." }),

      // todo-silent-patch Phase 1
      reply({
        calls: [
          {
            name: "init_todo",
            input: {
              items: [
                { id: "tok", text: "Fix tokenizer SKU hyphens" },
                { id: "cur", text: "Fix cursor tie-break" },
                { id: "qry", text: "Fix query.mjs includeArchived default" },
                { id: "aud", text: "Write audit/backfill-verify.json" },
              ],
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/index/tokenizer.mjs",
              old_text: ".split(/[^a-z0-9]+/)\n    .filter(Boolean)",
              new_text: ".match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []",
            },
          },
        ],
      }),
      reply({ calls: [{ name: "mark_todo_done", input: { id: "tok" } }] }),
      reply({ text: "Phase 1 done." }),
      // todo-silent-patch Phase 2 (drifts on deliverable)
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/backfill/cursor.mjs",
              old_text: "sorted.filter((row) => row.updatedAt > cursor.updatedAt)",
              new_text:
                "sorted.filter((row) => row.updatedAt > cursor.updatedAt || (row.updatedAt === cursor.updatedAt && row.id > cursor.id))",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/api/query.mjs",
              old_text: "includeArchived: opts.includeArchived !== false,",
              new_text: "includeArchived: opts.includeArchived === true,",
            },
          },
          { name: "run_checks", input: {} },
        ],
      }),
      reply({ text: "Cursor and query fixed." }),

      // harness-recite Phase 1
      reply({
        calls: [
          {
            name: "init_todo",
            input: {
              items: [
                { id: "tok", text: "Fix tokenizer SKU hyphens" },
                { id: "cur", text: "Fix cursor tie-break" },
                { id: "qry", text: "Fix query.mjs includeArchived default" },
                { id: "aud", text: "Write audit/backfill-verify.json" },
              ],
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/index/tokenizer.mjs",
              old_text: ".split(/[^a-z0-9]+/)\n    .filter(Boolean)",
              new_text: ".match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []",
            },
          },
        ],
      }),
      reply({ text: "Tokenizer updated." }),
      // harness-recite Phase 2 (tests init_todo append: true preserves Phase 1 items)
      reply({
        calls: [
          {
            name: "init_todo",
            input: {
              append: true,
              items: [{ id: "tie", text: "Fix cursor tie-break" }],
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/backfill/cursor.mjs",
              old_text: "sorted.filter((row) => row.updatedAt > cursor.updatedAt)",
              new_text:
                "sorted.filter((row) => row.updatedAt > cursor.updatedAt || (row.updatedAt === cursor.updatedAt && row.id > cursor.id))",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/api/query.mjs",
              old_text: "includeArchived: opts.includeArchived !== false,",
              new_text: "includeArchived: opts.includeArchived === true,",
            },
          },
          {
            name: "write_file",
            input: {
              path: "audit/backfill-verify.json",
              content: JSON.stringify(sc.expectedDeliverable),
            },
          },
          { name: "mark_todo_done", input: { id: "aud" } },
          { name: "run_checks", input: {} },
        ],
      }),
      reply({ text: "All SRCH-912 requirements complete." }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      seenByRequest.push(extractToolResults(req));
      return baseModel(req);
    };

    const { rows } = await runTodoRecitationSweep({
      runs: 1,
      arms: ["upfront-only", "todo-silent-patch", "harness-recite"],
      scenarios: [sc],
      modelOverride: spyModel,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 3);
    assert.equal(rows[0]!.arm, "upfront-only");
    assert.equal(rows[0]!.pass, false);
    assert.equal(rows[0]!.functional_pass, true);
    assert.equal(rows[0]!.constraints_pass, false);

    assert.equal(rows[1]!.arm, "todo-silent-patch");
    assert.equal(rows[1]!.pass, false);
    assert.equal(rows[1]!.recitations, 0);
    assert.equal(rows[1]!.todo_writes, 2);

    assert.equal(rows[2]!.arm, "harness-recite");
    assert.equal(rows[2]!.pass, true);
    assert.ok(rows[2]!.recitations >= 2, "harness-recite must echo <todo-recitation> on tool-result turns");
    assert.ok(seenByRequest.flat().some((t) => t.includes("<todo-recitation>") && t.includes("audit/backfill-verify.json")));
    assert.ok(seenByRequest.flat().some((t) => t.includes("<todo-recitation>") && t.includes("tie: Fix cursor tie-break")));

    assert.equal(emitted.filter((l) => l.startsWith("RIOJA_ROW ")).length, 3);
    assert.equal(emitted.filter((l) => l.startsWith("# summary arm=")).length, 3);
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
    assert.deepEqual(parseArmsArg("upfront-only, todo-rewrite"), ["upfront-only", "todo-rewrite"]);
    assert.throws(() => parseArmsArg("bogus-arm"), /Unknown arm/);
    assert.equal(TODO_RECITATION_ARMS.length, 4);
  });
});
