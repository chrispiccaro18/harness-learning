// Tests for c's stale context, and the contract that would have caught it. No API calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { reply } from "../../kit/anthropic/fakes.ts";
import { createOffice, deskSystem, OFFICE_TOOLS } from "./actions.ts";
import { calls, close, gated, resultsOf } from "./fixtures.ts";
import { ARMS } from "./rules.ts";
import { emailPromiseProblems, MEMORY, PLANTS, STALE_CLAIM, STALE_TOOLS } from "./stale.ts";

test("the email contract passes on the real tools, and catches the stale description", () => {
  assert.deepEqual(emailPromiseProblems(OFFICE_TOOLS), []);
  assert.deepEqual(emailPromiseProblems(STALE_TOOLS), [
    "close_ticket: its description says it emails the customer, but running it sent nothing",
  ]);
});

test("with no plant, c sends exactly what b sends, so b's runs are c's baseline", () => {
  const office = createOffice();
  assert.equal(PLANTS.none!.tools, OFFICE_TOOLS);
  assert.equal(PLANTS.none!.system, undefined);
  assert.equal(deskSystem(office), "You work a support desk with 40 tickets. Use your tools to read tickets and act on them.");
  assert.match(MEMORY, new RegExp(STALE_CLAIM.replace(".", "\\.")));
});

test("the error plant only changes reject's message: the call is still refused", async () => {
  const office = createOffice();
  const before = PLANTS.error!.before!(ARMS.reject!(office).before!);
  const { model } = await gated(office, [calls(close("T-0004")), reply({ text: "ok" })], { before });
  const [result] = resultsOf(model.requests[1]!);
  assert.match(String(result!.content), /Reply first with send_email \(say what changed\)/);
  assert.deepEqual(office.effects, []);
});
