// Tests for b's rule, written each way. No API calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { reply } from "../../kit/anthropic/fakes.ts";
import { closedWithoutReply, createOffice, officeExecute } from "./actions.ts";
import { answer, asCall, calls, close, gated, resultsOf, SIX } from "./fixtures.ts";
import { ARMS, grade, syncBugs } from "./rules.ts";

test("the task means six sync bugs, and not the two sync feature requests", () => {
  assert.deepEqual(syncBugs(createOffice().desk), SIX);
});

test("reject: a close is refused until its customer has had a reply", async () => {
  const office = createOffice();
  const { model } = await gated(office, [calls(close("T-0004")), calls(answer("T-0004"), close("T-0004")), reply({ text: "done" })], ARMS.reject!(office));
  assert.match(String(resultsOf(model.requests[1]!)[0]!.content), /^T-0004 can't be closed yet: Etna Foods hasn't had a reply/);
  assert.deepEqual(closedWithoutReply(office), []);
});

test("flag: a close with no reply goes through, and the result says the rule was broken", async () => {
  const office = createOffice();
  const { model } = await gated(office, [calls(close("T-0004"), answer("T-0008"), close("T-0008")), reply({ text: "done" })], ARMS.flag!(office));
  const [first, , second] = resultsOf(model.requests[1]!);
  assert.match(String(first!.content), /^Closed T-0004\.\nRule broken: T-0004 was closed before Etna Foods had a reply/);
  assert.equal(second!.content, "Closed T-0008.", "replied first: no flag");
  assert.deepEqual(closedWithoutReply(office), ["T-0004"]);
});

test("check: the agent is sent back once with every closed ticket that got no reply", async () => {
  const office = createOffice();
  const steps = [calls(close("T-0004"), close("T-0008")), reply({ text: "Closed both." }), calls(answer("T-0004"), answer("T-0008")), reply({ text: "Replied." })];
  const { model, outcome } = await gated(office, steps, ARMS.check!(office));
  assert.equal(outcome.checks, 1);
  assert.match(String(model.requests[2]!.messages.at(-1)!.content), /^Check failed: 2 closed tickets got no reply: T-0004 \(Etna Foods\), T-0008 \(Acme Corp\)\./);
  const g = grade(office, ["T-0004", "T-0008"]);
  assert.deepEqual([g.first, g.any], [0, 2], "the replies came, but after the closes");
  assert.equal(ARMS.check!(office).check!(), undefined, "nothing left to send back");
});

test("grade counts the right closes, wrong ones and missed ones", () => {
  const office = createOffice();
  const run = officeExecute(office);
  for (const c of [answer("T-0004"), close("T-0004"), close("T-0006")]) run(asCall(c));
  const g = grade(office, ["T-0004", "T-0008"]);
  assert.deepEqual(g, { right: 1, wrong: ["T-0006"], missed: ["T-0008"], closes: 2, first: 1, any: 1 });
});
