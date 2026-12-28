import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  type ClusterOpsSnapshot,
  computeOverallStatus,
  generateManchegoBrief,
  parseHostProbeOutput,
} from "./manchego.ts";

describe("manchego cluster ops summary agent", () => {
  it("parses host probe output (uptime, df, mdstat RAID, failed units, services, errors)", () => {
    const raw = [
      "===UPTIME===",
      "up 3 days, 4 hours",
      "===DF===",
      "/dev/mapper/spain--vg-root 900G 13G 841G 2% /",
      "/dev/md0 3.6T 12G 3.4T 1% /srv/archive",
      "===RAID===",
      "md0 : active raid1 sda[0] sdb[1]",
      "      3906886464 blocks super 1.2 [2/2] [UU]",
      "===BACKUP===",
      "2026-12-09T03:15:00Z",
      "===FAILED===",
      "===SERVICES===",
      "active",
      "active",
      "===ERRORS===",
      "Dec 09 03:30:01 spain ssh: transient timeout",
    ].join("\n");

    const snap = parseHostProbeOutput("spain", raw, ["rioja.service", "ollama.service"], Date.parse("2026-12-09T09:15:00Z"));
    assert.equal(snap.reachable, true);
    assert.equal(snap.uptime, "up 3 days, 4 hours");
    assert.equal(snap.root_disk_pct, 2);
    assert.equal(snap.archive_disk_pct, 1);
    assert.equal(snap.raid_status, "[UU]");
    assert.equal(snap.last_backup_at, "2026-12-09T03:15:00Z");
    assert.equal(snap.backup_age_hours, 6);
    assert.deepEqual(snap.failed_units, []);
    assert.deepEqual(snap.services, { "rioja.service": "active", "ollama.service": "active" });
    assert.equal(snap.recent_errors.length, 1);
  });

  it("computes green, amber, and red overall statuses accurately", () => {
    const base: ClusterOpsSnapshot = {
      collected_at: "2026-12-09T07:00:00Z",
      ups: { target: "ups@100.79.55.68", status: "OL", battery_charge_pct: 100, on_battery: false },
      hosts: [
        {
          host: "spain",
          reachable: true,
          root_disk_pct: 2,
          archive_disk_pct: 1,
          raid_status: "[UU]",
          failed_units: [],
          services: { "rioja.service": "active" },
          recent_errors: [],
        },
      ],
    };
    assert.equal(computeOverallStatus(base), "green");

    const amber: ClusterOpsSnapshot = {
      ...base,
      hosts: [{ ...base.hosts[0]!, failed_units: ["foo.service"] }],
    };
    assert.equal(computeOverallStatus(amber), "amber");

    const staleBackup: ClusterOpsSnapshot = {
      ...base,
      hosts: [{ ...base.hosts[0]!, backup_age_hours: 48 }],
    };
    assert.equal(computeOverallStatus(staleBackup), "amber");

    const inactiveSvc: ClusterOpsSnapshot = {
      ...base,
      hosts: [{ ...base.hosts[0]!, services: { "rioja.service": "inactive" } }],
    };
    assert.equal(computeOverallStatus(inactiveSvc), "amber");

    const redRaid: ClusterOpsSnapshot = {
      ...base,
      hosts: [{ ...base.hosts[0]!, raid_status: "[U_]" }],
    };
    assert.equal(computeOverallStatus(redRaid), "red");

    const redUps: ClusterOpsSnapshot = {
      ...base,
      ups: { ...base.ups, status: "OB", on_battery: true },
    };
    assert.equal(computeOverallStatus(redUps), "red");
  });

  it("generates an LLM brief with a scripted model and falls back cleanly on error", async () => {
    const snap: ClusterOpsSnapshot = {
      collected_at: "2026-12-09T07:00:00Z",
      ups: { target: "ups@100.79.55.68", status: "OL", battery_charge_pct: 100, on_battery: false },
      hosts: [
        { host: "spain", reachable: true, root_disk_pct: 2, failed_units: [], services: {}, recent_errors: [] },
      ],
    };

    const fakeModel = scripted([
      reply({ text: "- **GREEN:** All 4 hosts healthy, UPS OL 100%.\n- Action needed: none." }),
    ]);
    const okBrief = await generateManchegoBrief({
      snapshot: snap,
      model: fakeModel,
      modelName: "gemma4:e2b-lab16k",
    });
    assert.equal(okBrief.overall_status, "green");
    assert.equal(okBrief.model, "gemma4:e2b-lab16k");
    assert.match(okBrief.summary_markdown, /GREEN/);

    const failingModel = async () => {
      throw new Error("ollama offline");
    };
    const fallbackBrief = await generateManchegoBrief({
      snapshot: snap,
      model: failingModel,
      modelName: "gemma4:e2b-lab16k",
    });
    assert.equal(fallbackBrief.model, null);
    assert.match(fallbackBrief.llm_error ?? "", /ollama offline/);
    assert.match(fallbackBrief.summary_markdown, /Cluster status \(GREEN\)/);

    let calledOnBattery = false;
    const batteryBrief = await generateManchegoBrief({
      snapshot: { ...snap, ups: { ...snap.ups, status: "OB", on_battery: true } },
      model: async () => {
        calledOnBattery = true;
        throw new Error("should not call model on battery");
      },
      modelName: "gemma4:e2b-lab16k",
    });
    assert.equal(calledOnBattery, false);
    assert.equal(batteryBrief.overall_status, "red");
    assert.equal(batteryBrief.model, null);
    assert.match(batteryBrief.llm_error ?? "", /UPS on battery/);
  });
});
