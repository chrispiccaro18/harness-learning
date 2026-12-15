import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDesk } from "../../envs/desk/desk.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { parseSweepLog } from "../rioja/report.ts";
import { buildWindowSession, runLongSessionsSweep } from "./compare-long-sessions.ts";

describe("long-sessions compaction sweep (05d / DC-08)", () => {
  it("runs keep and summary strategies offline, triggers summary side call above threshold, and emits parseable rioja rows", async () => {
    const desk = createDesk(200);
    const session = buildWindowSession(desk);
    const answers = session.map((s) => (s.expected ? `ANSWER: ${s.expected}` : "OK"));

    const withTokens = (text: string, input_tokens: number) => {
      const msg = reply({ text });
      return { ...msg, usage: { ...msg.usage, input_tokens } };
    };

    // For `keep`: 10 steps = 10 replies.
    // For `summary` with threshold=10: step 1 returns usage.input_tokens=100 (> 10),
    // so steps 2..10 each trigger a summary side call + step reply (1 + 9*2 = 19 replies).
    const keepReplies = answers.map((text) => withTokens(text, 100));
    const summaryReplies = [
      withTokens(answers[0]!, 100),
      ...answers.slice(1).flatMap((text) => [
        withTokens("Session summary: VIPs are Fernwood and Bluefin.", 80),
        withTokens(text, 100),
      ]),
    ];

    const lines: string[] = [];
    const { rows } = await runLongSessionsSweep({
      runs: 1,
      arms: ["keep", "summary"],
      desk,
      threshold: 10,
      model: scripted([...keepReplies, ...summaryReplies]),
      record: false,
      emit: (l) => lines.push(l),
    });

    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.corePassed, true);
    assert.equal(rows[0]!.toolDetailOk, true);
    assert.equal(rows[0]!.asideOk, true);
    assert.equal(rows[0]!.summaries, 0);
    assert.equal(rows[1]!.corePassed, true);
    assert.equal(rows[1]!.summaries, 9);

    const parsed = parseSweepLog(lines.join("\n"), "spain");
    assert.ok(parsed.header.leadModel);
    assert.equal(parsed.rows.length, 2);
    assert.deepEqual(
      parsed.rows.map((r) => r.arm),
      ["keep", "summary"],
    );
  });
});
