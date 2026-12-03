// Offline tests for the noodle control-plane replication (moved from lesson
// 10's durability.test.ts in walls step 4a).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NoodleFileControlPlane } from "./control-plane.ts";
import { runNoodleTransportProbe } from "./probe.ts";

test("the transport probe delivers 2 unique commands, replays 0 after a restart, and adopts the live PID", async () => {
  const row = await runNoodleTransportProbe();
  assert.equal(row["unique delivered"], 2);
  assert.equal(row["replayed after restart"], 0);
  assert.equal(row["rogue/stale guard"], `PID ${process.pid} adopted (stdin=false)`);
});

test("a command without an id gets a deterministic sha256 id, so a retry is deduplicated", () => {
  const dir = mkdtempSync(join(tmpdir(), "10d-direct-"));
  try {
    const noodle = new NoodleFileControlPlane(join(dir, "noodle"));
    const c1 = noodle.appendCommand({ mode: "steer", text: "Focus on sync bugs" });
    const c2 = noodle.appendCommand({ mode: "steer", text: "Focus on sync bugs" }); // Same deterministic sha256!
    assert.equal(c1.id, c2.id);
    const drained = noodle.drainUnprocessed();
    assert.equal(drained.length, 1);
    assert.equal(noodle.drainUnprocessed().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
