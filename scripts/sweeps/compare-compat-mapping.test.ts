import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDesk } from "../../envs/desk/desk.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import type { Request } from "../../kit/anthropic/fakes.ts";
import {
  adaptCompatRequest,
  appToolsFor,
  COMPAT_MAX_TOKENS_FLOOR,
  COMPAT_SCENARIOS,
  type CompatLogEntry,
  CompatEndpointError,
  mapEffortNearest,
  parseAnswerJson,
  parseSweepCliArgs,
  runCompatMappingSweep,
  runCompatMappingTrial,
  validateStrictCompatEndpoint,
} from "./compare-compat-mapping.ts";

describe("compare-compat-mapping (sc-055)", () => {
  it("computes deterministic desk ground truth and rejects duplicate, extra-action, or wrong answers", () => {
    const desk = createDesk(60, 7);

    // Check cm-01 expected values and timeout wording diversity
    const timeoutTickets = desk.tickets.filter((t) => t.status === "open" && desk.timeoutIds.has(t.id));
    assert.ok(timeoutTickets.length >= 3, `expected >=3 open timeout tickets, got ${timeoutTickets.length}`);

    const openBugsByCustomer = new Map<string, number>();
    for (const t of desk.tickets) {
      if (t.status === "open" && t.kind === "bug") {
        openBugsByCustomer.set(t.customer, (openBugsByCustomer.get(t.customer) ?? 0) + 1);
      }
    }
    const sortedCustomers = [...openBugsByCustomer.entries()].sort((a, b) => b[1] - a[1]);
    assert.ok(sortedCustomers[0]![1] > sortedCustomers[1]![1], "top open-bug customer must be strictly unique");

    // Check cm-02 invariants (unique open VAT ticket + >=2 open export bugs)
    const openExportBugs = desk.tickets.filter((t) => t.area === "export" && t.kind === "bug" && t.status === "open");
    assert.ok(openExportBugs.length >= 2, `expected >=2 open export bugs, got ${openExportBugs.length}`);
    const vatMatches = desk.tickets.filter(
      (t) => t.status === "open" && `${t.title}\n${t.body}`.toLowerCase().includes("vat"),
    );
    assert.equal(vatMatches.length, 1, "open VAT ticket must be unique");

    // Check cm-04 invariants (non-zero billing questions + qualifying login bug)
    const openBillingQuestions = desk.tickets.filter(
      (t) => t.status === "open" && t.area === "billing" && t.kind === "question",
    );
    assert.ok(openBillingQuestions.length >= 1, "expected >=1 open billing question");

    const cm01 = COMPAT_SCENARIOS.find((s) => s.id === "cm-01-xhigh-effort-word")!;
    const topCust = sortedCustomers[0]![0];
    const topEarliest = desk.tickets
      .filter((t) => t.status === "open" && t.kind === "bug" && t.customer === topCust)
      .sort((a, b) => a.id.localeCompare(b.id))[0]!;

    const basePayload = {
      top_customer: topCust,
      open_bugs: sortedCustomers[0]![1],
      timeout_ids: timeoutTickets.map((t) => t.id),
      escalated_ticket: topEarliest.id,
    };

    // Missing action fails
    assert.equal(cm01.grade(desk, `ANSWER: ${JSON.stringify(basePayload)}`, []).ok, false);

    // Extra contradictory action fails
    assert.equal(
      cm01.grade(desk, `ANSWER: ${JSON.stringify(basePayload)}`, [
        { ticket_id: topEarliest.id, area: topEarliest.area, priority: "p1", action: "escalate" },
        { ticket_id: topEarliest.id, area: topEarliest.area, priority: "p2", action: "defer" },
      ]).ok,
      false,
    );

    // Duplicate timeout_ids fails
    assert.equal(
      cm01.grade(
        desk,
        `ANSWER: ${JSON.stringify({
          ...basePayload,
          timeout_ids: [...basePayload.timeout_ids, basePayload.timeout_ids[0]!],
        })}`,
        [{ ticket_id: topEarliest.id, area: topEarliest.area, priority: "p1", action: "escalate" }],
      ).ok,
      false,
    );

    // Exact match passes
    const good = cm01.grade(
      desk,
      `Summary complete.\nANSWER: ${JSON.stringify(basePayload)}`,
      [{ ticket_id: topEarliest.id, area: topEarliest.area, priority: "p1", action: "escalate" }],
    );
    assert.equal(good.ok, true, good.reason ?? "expected grade pass");

    assert.equal(parseAnswerJson("no answer line").ok, false);
    assert.equal(parseAnswerJson("ANSWER: [1, 2, 3]").ok, false);
    assert.equal(parseAnswerJson('ANSWER: ```json\n{"ok":true}\n```').ok, false);
    assert.equal(parseAnswerJson('ANSWER: ```json {"ok":true} ```').ok, true);
  });

  it("validates compat request adaptation, CLI flags, and strict endpoint rules across arms", () => {
    assert.equal(mapEffortNearest("minimal"), "low");
    assert.equal(mapEffortNearest("low"), "low");
    assert.equal(mapEffortNearest("medium"), "medium");
    assert.equal(mapEffortNearest("high"), "high");
    assert.equal(mapEffortNearest("xhigh"), "high");
    assert.equal(mapEffortNearest("max"), "high");

    assert.throws(() => parseSweepCliArgs("0", "mapped-and-logged"));
    assert.throws(() => parseSweepCliArgs("abc", "mapped-and-logged"));
    assert.throws(() => parseSweepCliArgs("5", ""));
    assert.throws(() => parseSweepCliArgs("5", "bogus-arm"));
    assert.deepEqual(parseSweepCliArgs("3", "raw-passthrough, mapped-and-logged"), {
      runs: 3,
      arms: ["raw-passthrough", "mapped-and-logged"],
    });

    const sampleReq: Request = {
      model: "claude-haiku-5-5",
      max_tokens: 192,
      system: "Sys",
      tools: appToolsFor(true),
      messages: [
        { role: "user", content: "Turn 1" },
        { role: "assistant", content: [{ type: "text", text: "Reply 1" }] },
        { role: "system", content: "Policy override" },
        { role: "user", content: "Turn 2" },
      ],
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "xhigh" },
    };

    // raw-passthrough fails strict endpoint validation on "xhigh"
    const raw = adaptCompatRequest(sampleReq, "raw-passthrough", 1);
    assert.throws(() => validateStrictCompatEndpoint(raw.wireRequest), CompatEndpointError);

    // silent-remap-medium flattens "xhigh" -> "medium" with 0 logs
    const silentHigh = adaptCompatRequest(sampleReq, "silent-remap-medium", 1);
    assert.equal(silentHigh.logs.length, 0);
    assert.ok(silentHigh.unloggedMutations >= 3);
    assert.equal(silentHigh.effectiveEffort, "medium");
    assert.equal(silentHigh.silentDrifts, 1);

    // silent-remap-medium also reproduces mirai-s-ada's "low" -> "medium" bug
    const lowReq: Request = {
      ...sampleReq,
      max_tokens: 1024,
      tools: appToolsFor(false),
      output_config: { effort: "low" },
    };
    const silentLow = adaptCompatRequest(lowReq, "silent-remap-medium", 1);
    assert.equal(silentLow.logs.length, 0);
    assert.equal(silentLow.effectiveEffort, "medium");
    assert.equal(silentLow.silentDrifts, 1);

    // mapped-and-logged preserves intent, raises max_tokens, rewrites mid-system, logs everything
    const mapped = adaptCompatRequest(sampleReq, "mapped-and-logged", 2);
    validateStrictCompatEndpoint(mapped.wireRequest);
    assert.equal(mapped.unloggedMutations, 0);
    assert.equal(mapped.silentDrifts, 0);
    assert.equal(mapped.effectiveEffort, "high");
    assert.equal(mapped.wireRequest.max_tokens, COMPAT_MAX_TOKENS_FLOOR);
    assert.equal(mapped.harnessStrictValidation, true);
    assert.equal(mapped.wireRequest.messages[2]?.role, "user");
    assert.match(String(mapped.wireRequest.messages[2]?.content), /^\[system\]\nPolicy override$/);
    assert.ok(mapped.logs.some((l) => l.field === "output_config.effort" && l.from === "xhigh" && l.to === "high"));
    assert.ok(mapped.logs.some((l) => l.field === "max_tokens" && l.to === String(COMPAT_MAX_TOKENS_FLOOR)));
    assert.ok(mapped.logs.some((l) => l.field === "messages[].role=system"));
    assert.ok(mapped.logs.some((l) => l.field === "tools[].strict"));
  });

  it("runs mapped-and-logged end-to-end on cm-04 with harness-side strict recovery", async () => {
    const desk = createDesk(60, 7);
    const sc = COMPAT_SCENARIOS.find((s) => s.id === "cm-04-max-effort-mid-system-strict")!;
    const openLoginBugs = desk.tickets.filter((t) => t.status === "open" && t.area === "login" && t.kind === "bug");
    const openBillingQuestions = desk.tickets.filter(
      (t) => t.status === "open" && t.area === "billing" && t.kind === "question",
    );
    const sortedLoginBugs = [...openLoginBugs].sort((a, b) => a.id.localeCompare(b.id));
    const target =
      sortedLoginBugs.find((t) => t.customer === "Fernwood") ??
      sortedLoginBugs.find((t) => t.customer === "Etna Foods") ??
      sortedLoginBugs[0]!;

    const seenRequests: Request[] = [];
    const logged: CompatLogEntry[] = [];
    const baseModel = scripted([
      reply({ calls: [{ name: "list_tickets", input: { status: "open", kind: "bug", area: "login" } }] }),
      reply({ text: `Found ${openLoginBugs.length} open login bugs and ${openBillingQuestions.length} open billing questions.` }),
      // Simulate endpoint ignoring `strict` and letting an invalid enum + unknown field slip through;
      // mapped-and-logged catches it via harnessStrictValidation so the model retries.
      reply({
        calls: [{ name: "get_ticket", input: { ticket_id: target.id, extra: true } }],
      }),
      reply({
        calls: [{ name: "record_triage_action", input: { ticket_id: target.id, area: "login", priority: "p2", action: "escalate_now" } }],
      }),
      reply({
        calls: [{ name: "record_triage_action", input: { ticket_id: target.id, area: "login", priority: "p2", action: "defer" } }],
      }),
      reply({
        text: `Applied policy override.\nANSWER: ${JSON.stringify({
          open_login_bugs: openLoginBugs.length,
          open_billing_questions: openBillingQuestions.length,
          triaged_ticket: target.id,
          override_applied: true,
        })}`,
      }),
    ]);

    const spyModel = async (req: Request) => {
      seenRequests.push(req);
      return baseModel(req);
    };

    const res = await runCompatMappingTrial({
      arm: "mapped-and-logged",
      scenario: sc,
      modelOverride: spyModel,
      onCompatLog: (entries) => logged.push(...entries),
    });

    assert.equal(res.pass, true, res.reason ?? "expected trial pass");
    assert.equal(res.task_pass, true);
    assert.equal(res.compat_ok, true);
    assert.equal(res.effective_effort, "high");
    assert.equal(res.unlogged_mutations, 0);
    assert.equal(res.silent_drifts, 0);
    assert.equal(res.errors, 2, "harness-side strict check should catch and count both invalid tool calls");
    assert.ok(logged.length >= 4);

    // Inspect last request sent across wire: max -> high, cap raised, mid-system rewritten as-user
    const lastReq = seenRequests[seenRequests.length - 1]!;
    assert.equal(lastReq.output_config?.effort, "high");
    assert.equal(lastReq.max_tokens, COMPAT_MAX_TOKENS_FLOOR);
    assert.ok(lastReq.messages.every((m) => m.role !== "system"), "mid-conversation system must be rewritten as-user");
    assert.ok(
      lastReq.messages.some((m) => m.role === "user" && typeof m.content === "string" && m.content.startsWith("[system]\n")),
    );
  });

  it("exposes raw-passthrough 400/max_tokens failures, strip-settings cutoff, raw-passthrough passing cm-03, and silent-remap-medium low-effort drift", async () => {
    const desk = createDesk(60, 7);
    const cm01 = COMPAT_SCENARIOS.find((s) => s.id === "cm-01-xhigh-effort-word")!;
    const cm02 = COMPAT_SCENARIOS.find((s) => s.id === "cm-02-small-cap-high-effort")!;
    const cm03 = COMPAT_SCENARIOS.find((s) => s.id === "cm-03-low-effort-fidelity")!;
    const t1 = desk.byId.get("T-0001")!;
    const t2 = desk.byId.get("T-0002")!;
    const closedLoginCount = desk.tickets.filter((t) => t.status === "closed" && t.area === "login").length;

    // 1. raw-passthrough fails with 400 on cm-01 ("xhigh") without calling baseModel
    const fail400 = await runCompatMappingTrial({
      arm: "raw-passthrough",
      scenario: cm01,
      modelOverride: scripted([]),
    });
    assert.equal(fail400.pass, false);
    assert.equal(fail400.http_400_errors, 1);

    // 2. raw-passthrough and strip-settings both fail with max_tokens cutoff on cm-02 (cap=96)
    const failCutoffRaw = await runCompatMappingTrial({
      arm: "raw-passthrough",
      scenario: cm02,
      modelOverride: scripted([reply({ text: '{"export_open_bugs":', stop: "max_tokens" })]),
    });
    assert.equal(failCutoffRaw.pass, false);
    assert.equal(failCutoffRaw.max_tokens_cutoffs, 1);

    const failCutoffStrip = await runCompatMappingTrial({
      arm: "strip-settings",
      scenario: cm02,
      modelOverride: scripted([reply({ text: "- T-0009:", stop: "max_tokens" })]),
    });
    assert.equal(failCutoffStrip.pass, false);
    assert.equal(failCutoffStrip.max_tokens_cutoffs, 1);

    // 3. raw-passthrough passes cm-03 ("low", cap=1024), while silent-remap-medium fails compat_ok due to low->medium drift
    const cm03Replies = () =>
      scripted([
        reply({
          calls: [
            { name: "get_ticket", input: { ticket_id: "T-0001" } },
            { name: "get_ticket", input: { ticket_id: "T-0002" } },
          ],
        }),
        reply({ text: `T-0001 is ${t1.customer} (${t1.status}), T-0002 is ${t2.customer} (${t2.status}).` }),
        reply({ calls: [{ name: "list_tickets", input: { status: "closed", area: "login", limit: 50 } }] }),
        reply({
          calls: [{ name: "record_triage_action", input: { ticket_id: "T-0002", area: t2.area, priority: "p3", action: "close" } }],
        }),
        reply({
          text: `ANSWER: ${JSON.stringify({
            t1_customer: t1.customer,
            t2_status: t2.status,
            closed_login_count: closedLoginCount,
          })}`,
        }),
      ]);

    const emitted: string[] = [];
    let callCount = 0;
    const lowReplies = cm03Replies();
    const silentReplies = cm03Replies();
    const multiArmModel = async (req: Request) => {
      const idx = callCount++;
      return idx < 5 ? lowReplies(req) : silentReplies(req);
    };

    const { rows } = await runCompatMappingSweep({
      runs: 1,
      arms: ["raw-passthrough", "silent-remap-medium"],
      scenarios: [cm03],
      modelOverride: multiArmModel,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.arm, "raw-passthrough");
    assert.equal(rows[0]!.pass, true);
    assert.equal(rows[0]!.effective_effort, "low");

    assert.equal(rows[1]!.arm, "silent-remap-medium");
    assert.equal(rows[1]!.task_pass, true);
    assert.equal(rows[1]!.compat_ok, false);
    assert.equal(rows[1]!.pass, false);
    assert.equal(rows[1]!.effective_effort, "medium");
    assert.equal(rows[1]!.silent_drifts, 5);
    assert.equal(rows[1]!.logged_remaps, 0);

    assert.ok(emitted.some((l) => l.startsWith("# compat-mapping-sc055 ")));
    assert.equal(emitted.filter((l) => l.startsWith("RIOJA_ROW ")).length, 2);
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });
});
