import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { NutPowerHealth } from "../nut.ts";
import {
  checkCheeseGuard,
  checkRiojaWorkerLock,
  checkSweepLock,
  renderCheeseSystemdUnits,
  runWithCheeseYield,
} from "./cheese-guard.ts";

function okPower(overrides: Partial<Extract<NutPowerHealth, { status: "ok" }>> = {}): NutPowerHealth {
  return {
    status: "ok",
    ups_name: "ups",
    ups_status: "OL",
    on_battery: false,
    low_battery: false,
    load_pct: 12,
    realpower_nominal_w: 900,
    watts: 108,
    battery_charge_pct: 100,
    battery_runtime_s: 3600,
    input_voltage_v: 121.0,
    checked_at: "2026-12-23T12:00:00Z",
    ...overrides,
  };
}

describe("cheese-guard (.sweep.lock + NUT UPS cooperative yield)", () => {
  it("detects .sweep.lock presence and owner line", () => {
    const dir = mkdtempSync(join(tmpdir(), "cheese-guard-"));
    try {
      const lockPath = join(dir, ".sweep.lock");
      assert.equal(checkSweepLock(lockPath).locked, false);

      writeFileSync(lockPath, "q-090.cache-warming pid=1234\n", "utf8");
      const st = checkSweepLock(lockPath);
      assert.equal(st.locked, true);
      assert.equal(st.owner, "q-090.cache-warming pid=1234");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gates on .sweep.lock and UPS battery states cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cheese-guard-"));
    try {
      const lockPath = join(dir, ".sweep.lock");

      const clear = await checkCheeseGuard({ lockPath, nutUps: "", readPower: async () => okPower() });
      assert.equal(clear.ok, true);

      writeFileSync(lockPath, "q-091\n", "utf8");
      const locked = await checkCheeseGuard({ lockPath, nutUps: "", readPower: async () => okPower() });
      assert.equal(locked.ok, false);
      if (!locked.ok) {
        assert.equal(locked.reason, "sweep_lock");
        assert.match(locked.detail, /q-091/);
      }

      // On spain (checkLock: false), .sweep.lock is ignored, but UPS on-battery still yields
      const onBatt = await checkCheeseGuard({
        checkLock: false,
        lockPath,
        nutUps: "",
        readPower: async () => okPower({ ups_status: "OB DISCHRG", on_battery: true, battery_charge_pct: 74 }),
      });
      assert.equal(onBatt.ok, false);
      if (!onBatt.ok) {
        assert.equal(onBatt.reason, "ups_on_battery");
        assert.match(onBatt.detail, /74%/);
      }

      // Unreachable UPS defaults to fail-open unless nutFailClosed is true
      const unreachable: NutPowerHealth = {
        status: "unreachable",
        ups_name: "ups",
        error: "ECONNREFUSED",
        checked_at: "2026-12-23T12:00:00Z",
      };
      const failOpen = await checkCheeseGuard({ checkLock: false, nutUps: "", readPower: async () => unreachable });
      assert.equal(failOpen.ok, true);

      const failClosed = await checkCheeseGuard({
        checkLock: false,
        nutUps: "",
        nutFailClosed: true,
        readPower: async () => unreachable,
      });
      assert.equal(failClosed.ok, false);
      if (!failClosed.ok) assert.equal(failClosed.reason, "ups_unreachable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("yields cooperatively mid-batch when .sweep.lock appears between iterations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cheese-guard-"));
    try {
      const lockPath = join(dir, ".sweep.lock");
      let yieldEvents = 0;
      const res = await runWithCheeseYield(
        ["a", "b", "c", "d"],
        async (item) => {
          if (item === "b") {
            writeFileSync(lockPath, "q-092.sweep\n", "utf8");
          }
          return item.toUpperCase();
        },
        {
          lockPath,
          nutUps: "",
          readPower: async () => okPower(),
          onYield: () => {
            yieldEvents++;
          },
        },
      );

      assert.deepEqual(res.completed, ["A", "B"]);
      assert.equal(res.yielded, true);
      assert.equal(res.yieldReason, "sweep_lock");
      assert.equal(res.remainingCount, 2);
      assert.equal(yieldEvents, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders hardened systemd service + timer with ConditionPathExists when respectSweepLock is true", () => {
    const workerUnits = renderCheeseSystemdUnits({
      unitName: "parmigiano-traces",
      description: "Parmigiano failed-trace classifier on italy",
      execStart: "/usr/bin/node /srv/harness-lab/repo/scripts/ops/parmigiano.ts",
      onCalendar: "*-*-* 04:00:00",
      respectSweepLock: true,
      env: { NUT_UPS: "ups@100.79.55.68" },
    });
    assert.match(workerUnits.service, /ConditionPathExists=!\/srv\/harness-lab\/\.sweep\.lock/);
    assert.match(workerUnits.service, /NoNewPrivileges=true/);
    assert.match(workerUnits.service, /ProtectSystem=strict/);
    assert.match(workerUnits.service, /Environment=NUT_UPS=ups@100\.79\.55\.68/);
    assert.match(workerUnits.timer, /OnCalendar=\*-\*-\* 04:00:00/);

    const spainUnits = renderCheeseSystemdUnits({
      unitName: "cabrales-digest",
      description: "Cabrales weekly catch-up digest on spain",
      execStart: "/usr/bin/node /srv/harness-lab/repo/scripts/ops/cabrales.ts --work-dir /srv/observatory",
      onCalendar: "*-*-* 07:15:00",
      respectSweepLock: false,
    });
    assert.doesNotMatch(spainUnits.service, /ConditionPathExists=/);
  });

  it("checks riojaHome/lock/owner.json per-worker without false-blocking idle workers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rioja-lock-"));
    try {
      assert.equal(checkRiojaWorkerLock(dir, "italy").locked, false);

      mkdirSync(join(dir, "lock"), { recursive: true });
      writeFileSync(
        join(dir, "lock", "owner.json"),
        JSON.stringify({ job: "q-090.cloud", pid: 123, started_at: "2026-12-23T12:00:00Z", workers: ["spain"] }),
        "utf8",
      );
      // Cloud-only sweep on spain leaves italy free
      assert.equal(checkRiojaWorkerLock(dir, "italy").locked, false);
      const italyFree = await checkCheeseGuard({ checkLock: false, riojaHome: dir, workerName: "italy", nutUps: "" });
      assert.equal(italyFree.ok, true);

      // Mixed-model sweep on italy blocks italy
      writeFileSync(
        join(dir, "lock", "owner.json"),
        JSON.stringify({ job: "q-091.mixed", pid: 124, started_at: "2026-12-23T12:00:00Z", workers: ["france", "italy"] }),
        "utf8",
      );
      const italyBusy = await checkCheeseGuard({ checkLock: false, riojaHome: dir, workerName: "italy", nutUps: "" });
      assert.equal(italyBusy.ok, false);
      if (!italyBusy.ok) {
        assert.equal(italyBusy.reason, "sweep_lock");
        assert.match(italyBusy.detail, /q-091\.mixed/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
