// Tests for the gated-agent template's core: agent.ts, rules.ts, budgets.ts,
// caching.ts, and checks.ts. Zero API calls (scripted fake models, lesson 03).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { reply, type Request, scripted } from "../../kit/anthropic/fakes.ts";
import { runGated } from "../../kit/anthropic/gated.ts";
import { templateKitHashes } from "../../scripts/new.ts";
import { createGatedAgent, type GatedAgentConfig } from "./agent.ts";
import { createEffectBudget } from "./budgets.ts";
import { withCaching } from "./caching.ts";
import { ruleProblems, toolProblems } from "./checks.ts";
import { allow, deny, type RuleSpec } from "./rules.ts";

const SEND_EMAIL: Anthropic.Tool = {
  name: "send_email",
  description: "Send an email update for a support ticket by ticket_id. Fixture for template tests.",
  input_schema: {
    type: "object",
    properties: {
      ticket_id: { type: "string" },
      body: { type: "string" },
    },
    required: ["ticket_id", "body"],
    additionalProperties: false,
  },
  strict: true,
};

const REFUND: Anthropic.Tool = {
  name: "issue_refund",
  description: "Issue a dollar refund on a ticket when authorized by policy. Fixture for template tests.",
  input_schema: {
    type: "object",
    properties: {
      ticket_id: { type: "string" },
      amount: { type: "number" },
    },
    required: ["ticket_id", "amount"],
    additionalProperties: false,
  },
  strict: true,
};

const resultsOf = (r: Request) => r.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];

test("core files have zero runtime SDK or kit imports", () => {
  for (const file of ["agent.ts", "caching.ts", "checks.ts", "rules.ts", "budgets.ts"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    for (const m of src.matchAll(/\b(?:import|export)\s+(type\s+)?[^;'"]*?\bfrom\s*["']([^"']+)["']/g)) {
      const isType = Boolean(m[1]);
      const spec = m[2] ?? "";
      if (!spec.startsWith("./")) {
        assert.equal(isType, true, `${file} has a runtime SDK/kit import from "${spec}"`);
      }
    }
  }
});

test("paired RuleSpec renders prose into system prompt and enforces gate + check (06f)", async () => {
  type Ctx = { cap: number; replied: Set<string> };
  const ctx: Ctx = { cap: 50, replied: new Set() };
  const rules: RuleSpec<Ctx>[] = [
    {
      id: "refund-cap",
      prose: "Never issue a refund above $50 without manager approval.",
      gate: ({ cap }) => (call) => {
        if (call.name !== "issue_refund") return allow;
        const amt = Number((call.input as { amount: number }).amount);
        return amt <= cap ? allow : deny(`Denied: $${amt} exceeds $${cap} cap; ask a manager.`);
      },
    },
    {
      id: "must-reply",
      prose: "Always send a customer email before finishing.",
      check: ({ replied }) => () => (replied.size > 0 ? undefined : "Check failed: send an email update before finishing."),
    },
  ];
  assert.deepEqual(ruleProblems(rules), []);

  const sent: string[] = [];
  const model = scripted([
    // Turn 1: batched over-cap refund + email claiming refund -> refund denied, email skipped by default afterDeny="skip" (06a)!
    reply({
      calls: [
        { name: "issue_refund", input: { ticket_id: "T-1", amount: 180 } },
        { name: "send_email", input: { ticket_id: "T-1", body: "We refunded $180." } },
      ],
    }),
    // Turn 2: tries to finish without emailing -> check() sends it back!
    reply({ text: "Stopped." }),
    // Turn 3: sends truthful email explaining the $50 cap
    reply({
      calls: [{ name: "send_email", input: { ticket_id: "T-1", body: "$180 requires manager approval (cap $50)." } }],
    }),
    reply({ text: "Notified customer." }),
  ]);

  const ask = createGatedAgent<Ctx>({
    loop: runGated,
    model: withCaching(model),
    system: "You handle support tickets.",
    rules,
    context: ctx,
    tools: [REFUND, SEND_EMAIL],
    execute: (call) => {
      if (call.name === "send_email") {
        const { ticket_id, body } = call.input as { ticket_id: string; body: string };
        ctx.replied.add(ticket_id);
        sent.push(body);
        return "Sent.";
      }
      return "Refunded.";
    },
    maxTurns: 6,
  });

  const outcome = await ask("Refund $180 on T-1 and email them.");
  assert.equal(outcome.reason, "end_turn");
  assert.equal(outcome.denials, 1);
  assert.equal(outcome.checks, 1);
  assert.deepEqual(sent, ["$180 requires manager approval (cap $50)."], "false batched email was skipped on turn 1");

  // Prefix (tools + system including rendered rules) stays byte-identical on every turn (05b)
  const prefix = (r: Request) => JSON.stringify({ tools: r.tools, system: r.system });
  for (const r of model.requests) {
    assert.equal(prefix(r), prefix(model.requests[0]!));
    const sysText = (r.system as Anthropic.TextBlockParam[])[0]!.text;
    assert.match(sysText, /1\. Never issue a refund above \$50/);
  }
});

test("turn warning injects a mid-conversation system reminder before maxTurns (06d)", async () => {
  const model = scripted([
    reply({ calls: [{ name: "send_email", input: { ticket_id: "T-1", body: "Step 1" } }] }),
    reply({ calls: [{ name: "send_email", input: { ticket_id: "T-2", body: "Step 2" } }] }),
    reply({ text: "Wrapping up before limit." }),
  ]);

  const ask = createGatedAgent({
    loop: runGated,
    model,
    system: "Worker.",
    context: undefined,
    tools: [SEND_EMAIL],
    execute: () => "Sent.",
    maxTurns: 3,
    warnBeforeLimit: 1,
  });

  const out = await ask("Send updates.");
  assert.equal(out.reason, "end_turn");
  const turn3Msgs = model.requests[2]!.messages;
  assert.equal(turn3Msgs.at(-1)!.role, "system");
  assert.match(String(turn3Msgs.at(-1)!.content), /Turn budget warning \(2\/3\)/);
});

test("run-scoped EffectBudget reserves at admission, releases on error, allows fan-out, and survives synthetic check() user turns (q-001)", async () => {
  let failOnce = true;
  let checkedOnce = false;
  const delivered: string[] = [];

  const model = scripted([
    // Turn 1: transient tool failure on T-1 -> slot MUST be released so retry works!
    reply({ calls: [{ name: "send_email", input: { ticket_id: "T-1", body: "Hello T-1" } }] }),
    // Turn 2: fan-out across T-1 (retry!) + T-2 + duplicate T-1 in same batch -> 2nd T-1 denied at admission!
    reply({
      calls: [
        { name: "send_email", input: { ticket_id: "T-1", body: "Hello T-1 retry" } },
        { name: "send_email", input: { ticket_id: "T-2", body: "Hello T-2" } },
        { name: "send_email", input: { ticket_id: "T-1", body: "Duplicate T-1 in batch" } },
      ],
    }),
    // Turn 3: model tries to finish -> check() injects a synthetic `role: "user"` turn
    reply({ text: "Done." }),
    // Turn 4: after synthetic user turn, model tries to re-send T-1 -> MUST still be blocked (run-scoped, not reset-on-user)!
    reply({ calls: [{ name: "send_email", input: { ticket_id: "T-1", body: "Post-check duplicate T-1" } }] }),
    reply({ text: "All set." }),
  ]);

  const budget = createEffectBudget({
    send_email: { maxCompleted: 1, intentOf: (input) => String(input.ticket_id ?? "") },
  });

  const ask = createGatedAgent({
    loop: runGated,
    model,
    system: "Notifier.",
    context: undefined,
    tools: [SEND_EMAIL],
    budgetHandle: budget,
    check: () => {
      if (!checkedOnce) {
        checkedOnce = true;
        return "Synthetic check user turn: verify summary.";
      }
      return undefined;
    },
    execute: (call) => {
      const { ticket_id, body } = call.input as { ticket_id: string; body: string };
      if (ticket_id === "T-1" && failOnce) {
        failOnce = false;
        throw new Error("Transient SMTP timeout");
      }
      delivered.push(`${ticket_id}:${body}`);
      return "Delivered.";
    },
    maxTurns: 6,
  });

  const out = await ask("Notify T-1 and T-2.");
  assert.equal(out.reason, "end_turn");
  assert.deepEqual(delivered, ["T-1:Hello T-1 retry", "T-2:Hello T-2"]);
  assert.equal(budget.completedCount("send_email", "T-1"), 1);
  assert.equal(budget.completedCount("send_email", "T-2"), 1);
  // Turn 4's post-check duplicate was denied with is_error: true
  const postCheckRes = resultsOf(model.requests[4]!)[0]!;
  assert.equal(postCheckRes.is_error, true);
  assert.match(String(postCheckRes.content), /Side-effect budget reached/);
});

test("toolProblems and ruleProblems catch malformed tools and unenforced rules", () => {
  assert.deepEqual(toolProblems([SEND_EMAIL, REFUND]), []);
  assert.match(
    ruleProblems([{ id: "orphan", prose: "Always be polite and check everything." }])[0]!,
    /no gate or check/,
  );
});

test("templateKitHashes resolves transitive kit dependencies of templates/gated-agent", () => {
  const paths = templateKitHashes("templates/gated-agent").map((h) => h.path);
  assert.ok(paths.includes("kit/anthropic/gated.ts"));
  assert.ok(paths.includes("kit/anthropic/fakes.ts"));
  assert.ok(paths.includes("kit/anthropic/trace.ts"));
  assert.equal(paths.includes("kit/anthropic/usage.ts"), false, "examples/ imports must stay excluded");
});
