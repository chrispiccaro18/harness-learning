// Offline tests for the pi-durable-cloudflare session replication (moved from
// lesson 10's durability.test.ts in walls step 4a).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runSessionCrashProbe } from "./probe.ts";
import { SingleWriterDurableSession } from "./session.ts";

test("admit-before-arm strands a turn on a crash; arm-before-admit recovers it and dedupes retries", async () => {
  const rows = await runSessionCrashProbe();
  const byPrefix = (prefix: string) => rows.find((r) => r.mechanism.startsWith(prefix))!;
  assert.equal(rows.length, 2);
  assert.equal(byPrefix("1a.").strandedOrStale, 1);
  assert.equal(byPrefix("1b.").strandedOrStale, 0);
  assert.equal(byPrefix("1b.").duplicateSideEffects, 0);
  assert.equal(byPrefix("1b.").fencedOrDeduped, 2);
});

test("a reused requestId with a different payload is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "10c-edges-"));
  try {
    const doSession = new SingleWriterDurableSession(join(dir, "do.sqlite"));
    doSession.submitPrompt({
      requestId: "r1",
      prompt: "first prompt",
      nowMs: 100,
      order: "arm-before-admit",
    });
    assert.throws(
      () =>
        doSession.submitPrompt({
          requestId: "r1",
          prompt: "different prompt with same id",
          nowMs: 200,
          order: "arm-before-admit",
        }),
      /Mismatched payload/,
    );
    doSession.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
