// Offline tests for the orca mailbox replication (moved from lesson 10's
// durability.test.ts in walls step 4a).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OrcaDispatchMailbox } from "./mailbox.ts";
import { runOrcaTransportProbe } from "./probe.ts";

test("the transport probe delivers 2 unique messages, replays 0 after a restart, and blocks a wrong pane", async () => {
  const row = await runOrcaTransportProbe();
  assert.equal(row["unique delivered"], 2);
  assert.equal(row["replayed after restart"], 0);
  assert.equal(row["rogue/stale guard"], "blocked wrong paneId settlement");
});

test("only the owning pane may drain or settle a dispatch", () => {
  const dir = mkdtempSync(join(tmpdir(), "10d-direct-"));
  try {
    const orca = new OrcaDispatchMailbox(join(dir, "orca.sqlite"));
    orca.createDispatch("d1", "pane-owner");
    assert.throws(() => orca.drainMail("d1", "pane-intruder"), /PaneAuthorityError/);
    assert.throws(() => orca.settleDispatch("d1", "pane-intruder", "bad"), /PaneAuthorityError/);
    orca.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
