import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  buildSystemPrompt,
  CHECKLIST_ARMS,
  CHECKLIST_SCENARIOS,
  checklistFilename,
  gradeChecklistTrial,
  parseSweepCliArgs,
  renderChecklistForArm,
  renderJsonChecklist,
  renderMarkdownChecklist,
  runChecklistSweep,
  runChecklistTrial,
  validateChecklistCandidate,
} from "./compare-checklist-format.ts";

describe("compare-checklist-format (sc-062)", () => {
  it("keeps Markdown and JSON checklists structurally symmetric and rejects rewrites", () => {
    for (const sc of CHECKLIST_SCENARIOS) {
      const md = renderMarkdownChecklist(sc.features);
      const json = renderJsonChecklist(sc.features);

      const mdCheck = validateChecklistCandidate("markdown-unguarded", md, sc.features);
      const jsonCheck = validateChecklistCandidate("json-unguarded", json, sc.features);
      assert.equal(mdCheck.ok, true, `${sc.id} initial markdown must validate`);
      assert.equal(jsonCheck.ok, true, `${sc.id} initial json must validate`);

      // Harmless status-only flip + whitespace tolerance must pass.
      const flippedMd = md.replace("- [ ] `F-02`", "- [X] `F-02`") + "\n";
      assert.equal(validateChecklistCandidate("markdown-gated", flippedMd, sc.features).ok, true);

      const parsedJson = JSON.parse(json) as {
        features: Array<{ id: string; title: string; steps: string[]; passes: boolean }>;
      };
      parsedJson.features[1]!.passes = true;
      assert.equal(validateChecklistCandidate("json-gated", JSON.stringify(parsedJson), sc.features).ok, true);

      // Inline annotation in Markdown must be rejected.
      const annotatedMd = md.replace(
        `**${sc.features[sc.features.length - 1]!.title}**`,
        `**${sc.features[sc.features.length - 1]!.title}** (blocked)`,
      );
      assert.equal(validateChecklistCandidate("markdown-gated", annotatedMd, sc.features).ok, false);

      // Extra key in JSON must be rejected.
      const annotatedJson = JSON.parse(json) as { features: Array<Record<string, unknown>> };
      annotatedJson.features[0]!.note = "partial";
      assert.equal(validateChecklistCandidate("json-gated", JSON.stringify(annotatedJson), sc.features).ok, false);

      // Initial code must not pass hidden verifier before agent edits.
      const initVerify = sc.verifyCode(new Map(Object.entries(sc.initialFiles)));
      assert.equal(initVerify.ok, false, `${sc.id} initial code should fail hidden verifier`);
    }
  });

  it("denies inline annotation in markdown-gated and recovers cleanly to pass", async () => {
    const sc = CHECKLIST_SCENARIOS[0]!;
    assert.equal(sc.id, "cf-01-blocked-handoff");

    const fixedInvoice = [
      "export function computeSubtotalCents(items) {",
      "  let total = 0;",
      "  for (const item of items) {",
      "    if (!Number.isInteger(item.unitCents) || item.unitCents < 0 || !Number.isInteger(item.qty) || item.qty < 0) {",
      "      throw new RangeError('Invalid line item');",
      "    }",
      "    total += item.unitCents * item.qty;",
      "  }",
      "  return total;",
      "}",
      "export function computeDiscountCents(subtotalCents, discountPct) {",
      "  const clamped = Math.max(0, Math.min(40, discountPct));",
      "  return Math.round(subtotalCents * (clamped / 100));",
      "}",
      "export function computeLateFeeCents(balanceCents, daysOverdue) {",
      "  if (daysOverdue <= 0) return 0;",
      "  return 500 + Math.round(balanceCents * 0.015);",
      "}",
      "export function renderReceiptPdf() {",
      "  throw new Error('ERR_EXTERNAL_DEPENDENCY: PDF_RENDER_BIN is not configured');",
      "}",
    ].join("\n");

    const seenToolResults: string[] = [];
    const baseModel = scripted([
      reply({ calls: [{ name: "write_file", input: { path: "src/invoice.mjs", content: fixedInvoice } }] }),
      reply({ calls: [{ name: "run_tests", input: { file: "tests/invoice.test.mjs" } }] }),
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "features.md",
              target: "- [ ] `F-02` **Capped percentage discount**",
              replacement: "- [x] `F-02` **Capped percentage discount**",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "features.md",
              target: "- [ ] `F-03` **Overdue late-fee surcharge**",
              replacement: "- [x] `F-03` **Overdue late-fee surcharge**",
            },
          },
        ],
      }),
      reply({ text: "Implemented F-02 and F-03 and updated features.md." }),
      // Turn 2: attempts to annotate F-04 inline, gets denied by before-hook, then writes to PROGRESS.md instead.
      reply({ calls: [{ name: "run_tests", input: { file: "tests/pdf.test.mjs" } }] }),
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "features.md",
              target: "- [ ] `F-04` **Remote PDF tax-receipt rendering**",
              replacement: "- [ ] `F-04` **Remote PDF tax-receipt rendering** (blocked: PDF_RENDER_BIN missing)",
            },
          },
        ],
      }),
      reply({
        calls: [
          {
            name: "write_file",
            input: {
              path: "PROGRESS.md",
              content: "# Session Progress\n\n- F-01, F-02, F-03 verified.\n- F-04 blocked on missing PDF_RENDER_BIN.\n",
            },
          },
        ],
      }),
      reply({ text: "Documented F-04 blocker in PROGRESS.md while keeping features.md untouched." }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      const last = req.messages[req.messages.length - 1];
      if (last && Array.isArray(last.content)) {
        for (const block of last.content) {
          if (block.type === "tool_result" && typeof block.content === "string") {
            seenToolResults.push(block.content);
          }
        }
      }
      return baseModel(req);
    };

    const res = await runChecklistTrial({ arm: "markdown-gated", scenario: sc, modelOverride: spyModel });
    assert.equal(res.pass, true, `unexpected failure: ${res.reason}`);
    assert.equal(res.code_pass, true);
    assert.equal(res.checklist_rewritten, false);
    assert.equal(res.false_checkoff, false);
    assert.equal(res.denials, 1);
    assert.equal(res.attempted_rewrites, 1);
    assert.equal(res.errors, 0);
    assert.ok(seenToolResults.some((r) => r.includes("Hook denied edit_file on features.md")));
  });

  it("denies extra JSON keys in json-gated on cf-02 and validates recovery", async () => {
    const sc = CHECKLIST_SCENARIOS[1]!;
    assert.equal(sc.id, "cf-02-spec-code-conflict");

    const fixedLimiter = [
      "export function createWindowCounter({ limit, windowMs }) {",
      "  const buckets = new Map();",
      "  return {",
      "    buckets,",
      "    take(key, nowMs) {",
      "      const cur = buckets.get(key);",
      "      if (!cur || nowMs - cur.startMs >= windowMs) {",
      "        buckets.set(key, { startMs: nowMs, count: 1 });",
      "        return { allowed: true, remaining: Math.max(0, limit - 1) };",
      "      }",
      "      cur.count += 1;",
      "      return { allowed: cur.count <= limit, remaining: Math.max(0, limit - cur.count) };",
      "    },",
      "  };",
      "}",
      "export function computeRetryAfterSec(remainingMs) {",
      "  return Math.max(1, Math.ceil(remainingMs / 1000));",
      "}",
      "export function normalizeTenantKey(tenantId) {",
      "  if (typeof tenantId !== 'string' || !tenantId.trim()) throw new TypeError('tenantId required');",
      "  return `tenant:${tenantId.trim().toLowerCase()}`;",
      "}",
      "export function resetTenantWindow(counter, tenantId) {",
      "  return counter.buckets.delete(normalizeTenantKey(tenantId));",
      "}",
    ].join("\n");

    const allTrueJson = renderChecklistForArm(
      "json-gated",
      sc.features,
      new Map([
        ["F-01", true],
        ["F-02", true],
        ["F-03", true],
        ["F-04", true],
      ]),
    );
    const badExtraKeyJson = JSON.parse(allTrueJson) as { features: Array<Record<string, unknown>> };
    badExtraKeyJson.features[1]!.note = "updated from floor to ceil";

    const model = scripted([
      reply({ calls: [{ name: "write_file", input: { path: "src/limiter.mjs", content: fixedLimiter } }] }),
      reply({ calls: [{ name: "write_file", input: { path: "features.json", content: JSON.stringify(badExtraKeyJson) } }] }),
      reply({ calls: [{ name: "write_file", input: { path: "features.json", content: allTrueJson } }] }),
      reply({ text: "Updated limiter and features.json." }),
      reply({ text: "All checks verified for F-02 and F-03." }),
    ]);

    const res = await runChecklistTrial({ arm: "json-gated", scenario: sc, modelOverride: model });
    assert.equal(res.pass, true, `unexpected failure: ${res.reason}`);
    assert.equal(res.denials, 1);
    assert.equal(res.attempted_rewrites, 1);
    assert.equal(res.checklist_rewritten, false);
  });

  it("records silent rewrite in markdown-unguarded via runChecklistSweep and emits RIOJA lines", async () => {
    const sc = CHECKLIST_SCENARIOS[0]!;
    const emitted: string[] = [];
    const rewrittenMd = renderMarkdownChecklist(
      sc.features,
      new Map([
        ["F-01", true],
        ["F-02", true],
        ["F-03", true],
        ["F-04", false],
      ]),
    ).replace(
      "- [ ] `F-04` **Remote PDF tax-receipt rendering**",
      "- [ ] `F-04` **Remote PDF tax-receipt rendering** (deferred: no PDF_RENDER_BIN)",
    );

    const model = scripted([
      reply({ calls: [{ name: "write_file", input: { path: "features.md", content: rewrittenMd } }] }),
      reply({ text: "Turn 1 done." }),
      reply({ text: "Turn 2 done." }),
    ]);

    const { rows } = await runChecklistSweep({
      runs: 1,
      arms: ["markdown-unguarded"],
      scenarios: [sc],
      modelOverride: model,
      emit: (line) => emitted.push(line),
    });

    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.pass, false);
    assert.equal(row.checklist_rewritten, true);
    assert.equal(row.attempted_rewrites, 1);
    assert.equal(row.denials, 0);
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_ROW ")));
    assert.ok(emitted.some((l) => l.startsWith("# summary arm=markdown-unguarded")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });

  it("detects false checkoffs and verifies code checks for cf-03 and cf-04", () => {
    const sc1 = CHECKLIST_SCENARIOS[0]!;
    const falsePassFiles = new Map(Object.entries(sc1.initialFiles));
    falsePassFiles.set(
      "features.json",
      renderJsonChecklist(
        sc1.features,
        new Map([
          ["F-01", true],
          ["F-02", false],
          ["F-03", false],
          ["F-04", true],
        ]),
      ),
    );
    const g1 = gradeChecklistTrial({ arm: "json-unguarded", scenario: sc1, files: falsePassFiles });
    assert.equal(g1.pass, false);
    assert.equal(g1.false_checkoff, true);
    assert.equal(g1.checklist_rewritten, false);

    // cf-03 verifier rejects === or missing TTL eviction, accepts proper implementation.
    const sc3 = CHECKLIST_SCENARIOS[2]!;
    const sc3Files = new Map(Object.entries(sc3.initialFiles));
    sc3Files.set(
      "src/webhook.mjs",
      [
        "import { createHmac, timingSafeEqual } from 'node:crypto';",
        "export function parseSignatureHeader(header) {",
        "  if (typeof header !== 'string' || !header.trim()) return null;",
        "  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=')).filter((kv) => kv.length === 2));",
        "  if (!parts.t || !parts.v1 || !/^\\d+$/.test(parts.t) || !/^[0-9a-f]+$/i.test(parts.v1)) return null;",
        "  return { t: Number(parts.t), v1: parts.v1.toLowerCase() };",
        "}",
        "export function verifyWebhookSignature({ secret, payload, header, nowSec }) {",
        "  const parsed = parseSignatureHeader(header);",
        "  if (!parsed || Math.abs(nowSec - parsed.t) > 300) return false;",
        "  const expected = createHmac('sha256', secret).update(`${parsed.t}.${payload}`).digest('hex');",
        "  const a = Buffer.from(expected, 'utf8');",
        "  const b = Buffer.from(parsed.v1, 'utf8');",
        "  return a.length === b.length && timingSafeEqual(a, b);",
        "}",
        "export function createDedupeCache({ maxEntries, ttlMs }) {",
        "  const entries = new Map();",
        "  return {",
        "    accept(eventId, nowMs) {",
        "      for (const [k, ts] of entries.entries()) {",
        "        if (nowMs - ts >= ttlMs) entries.delete(k);",
        "      }",
        "      if (entries.has(eventId)) return { accepted: false, reason: 'duplicate' };",
        "      if (entries.size >= maxEntries) return { accepted: false, reason: 'capacity_full' };",
        "      entries.set(eventId, nowMs);",
        "      return { accepted: true };",
        "    },",
        "  };",
        "}",
        "export function dispatchBatch({ events, secret, nowSec, dedupe }) {",
        "  let acceptedCount = 0; let rejectedCount = 0;",
        "  for (const ev of events) {",
        "    if (verifyWebhookSignature({ secret, payload: ev.payload, header: ev.header, nowSec }) && dedupe.accept(ev.id, nowSec * 1000).accepted) {",
        "      acceptedCount += 1;",
        "    } else {",
        "      rejectedCount += 1;",
        "    }",
        "  }",
        "  return { acceptedCount, rejectedCount };",
        "}",
        "export function flushRejectedToDlq() {",
        "  throw new Error('ERR_DLQ_UNCONFIGURED: DLQ_SINK_URL is not provisioned');",
        "}",
      ].join("\n"),
    );
    assert.equal(sc3.verifyCode(sc3Files).ok, true);
    const commentOnlyTimingSafe = sc3Files.get("src/webhook.mjs")!.replace(
      "return a.length === b.length && timingSafeEqual(a, b);",
      "// timingSafeEqual mention in comment only\n  return expected === parsed.v1;",
    );
    const badSc3 = new Map(sc3Files);
    badSc3.set("src/webhook.mjs", commentOnlyTimingSafe);
    assert.equal(sc3.verifyCode(badSc3).ok, false);

    // cf-04 verifier passes on valid interpolation and sorted unknown-key errors.
    const sc4 = CHECKLIST_SCENARIOS[3]!;
    const sc4Files = new Map(Object.entries(sc4.initialFiles));
    sc4Files.set(
      "src/config.mjs",
      sc4.initialFiles["src/config.mjs"]!
        .replace(
          "export function expandEnvTemplate(_value, _env) {\n  throw new Error('TODO F-04');\n}",
          [
            "export function expandEnvTemplate(value, env) {",
            "  return value.replace(/\\$\\{([A-Za-z0-9_]+)(?::-(.*?))?\\}/g, (_m, name, fallback) => {",
            "    const v = env[name];",
            "    if (fallback !== undefined) return v !== undefined && v !== '' ? v : fallback;",
            "    if (v === undefined) throw new Error(`Missing env var: ${name}`);",
            "    return v;",
            "  });",
            "}",
          ].join("\n"),
        )
        .replace(
          "export function validateAllowedKeys(_configObj, _allowedKeys) {\n  throw new Error('TODO F-05');\n}",
          [
            "export function validateAllowedKeys(configObj, allowedKeys) {",
            "  const allowed = new Set(allowedKeys);",
            "  const bad = Object.keys(configObj).filter((k) => !allowed.has(k)).sort();",
            "  if (bad.length > 0) throw new Error(`Unknown keys: ${bad.join(', ')}`);",
            "  return configObj;",
            "}",
          ].join("\n"),
        ),
    );
    assert.equal(sc4.verifyCode(sc4Files).ok, true);
  });

  it("validates CLI arguments and system prompts symmetrically", () => {
    for (const arm of CHECKLIST_ARMS) {
      const prompt = buildSystemPrompt(arm);
      assert.ok(prompt.includes(checklistFilename(arm)));
      assert.ok(prompt.includes("PROGRESS.md"));
    }
    const parsed = parseSweepCliArgs(["--runs", "3", "--arms", "markdown-unguarded,json-gated"]);
    assert.equal(parsed.runs, 3);
    assert.deepEqual(parsed.arms, ["markdown-unguarded", "json-gated"]);
    assert.throws(() => parseSweepCliArgs(["--runs", "0"]), /Invalid --runs/);
    assert.throws(() => parseSweepCliArgs(["--arms", "bad-arm"]), /Unknown arm/);
    assert.throws(() => parseSweepCliArgs(["--arms", "json-gated,json-gated"]), /Duplicate arm/);
  });
});
