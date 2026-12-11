import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { parseSweepLog } from "../../scripts/rioja/report.ts";
import { compactImageHistory } from "./compare-compaction.ts";

const FAKE_IMG: Anthropic.ImageBlockParam = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
};

describe("spygame S-08 Surface C image-history compaction", () => {
  const history: Anthropic.MessageParam[] = [
    { role: "user", content: [FAKE_IMG, { type: "text", text: "turn 1" }] },
    { role: "assistant", content: [{ type: "text", text: "ok 1" }] },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: [FAKE_IMG, { type: "text", text: "turn 2" }] }],
    },
    { role: "assistant", content: [{ type: "text", text: "ok 2" }] },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t2", content: [FAKE_IMG, { type: "text", text: "turn 3" }] }],
    },
    { role: "assistant", content: [{ type: "text", text: "ok 3" }] },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t3", content: [FAKE_IMG, { type: "text", text: "turn 4" }] }],
    },
  ];

  it("keeps all images when keepRecentUserTurns is null", () => {
    const res = compactImageHistory(history, null);
    assert.equal(res.omittedImages, 0);
    assert.equal(res.messages.length, history.length);
  });

  it("replaces image blocks older than the last N user turns with placeholders without mutating input", () => {
    const keep3 = compactImageHistory(history, 3);
    assert.equal(keep3.omittedImages, 1);
    assert.equal((keep3.messages[0]!.content as Anthropic.ContentBlockParam[])[0]!.type, "text");
    assert.equal((history[0]!.content as Anthropic.ContentBlockParam[])[0]!.type, "image");

    const keep1 = compactImageHistory(history, 1);
    assert.equal(keep1.omittedImages, 3);
    const lastRes = (keep1.messages[6]!.content as Anthropic.ToolResultBlockParam[])[0]!;
    assert.equal((lastRes.content as Anthropic.ContentBlockParam[])[0]!.type, "image");
  });

  it("emitted S-08 log lines parse cleanly through rioja Stage 4 parseSweepLog", () => {
    const sample = [
      "harness version 1234567890ab (upstream)",
      "S-08 Spygame Surface C image compaction: seeds=[42] arms=[uncompacted-images,keep-last-3-images] mode=fight row=1 maxSteps=40 maxUsd=$3.00 player=claude-haiku-5-5 monitor=claude-haiku-5-5",
      "seed=42 arm=uncompacted-images verdict=win        steps=24 turns= 6 acts=24 invalid=2/24 omit=0 peakTok=112000 cost=$0.0420(p=$0.0360,m=$0.0060/2c) wall=55.0s findings=bug:0/ux:1/per:0/har:0/obs:1",
      "seed=42 arm=keep-last-3-images verdict=win        steps=23 turns= 6 acts=23 invalid=2/23 omit=21 peakTok=32000 cost=$0.0210(p=$0.0150,m=$0.0060/2c) wall=48.0s findings=bug:0/ux:1/per:0/har:0/obs:1",
      "RIOJA_SPENT_USD=0.0630",
    ].join("\n");
    const parsed = parseSweepLog(sample, "spain");
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.header.totalUsd, 0.063);
    assert.equal(parsed.rows[1]!.pass, true);
  });
});
