import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createCachedNutReader, parseNutTarget, parseNutVars, queryNutPower } from "./nut.ts";

describe("NUT read-only TCP client", () => {
  it("parses NUT target specs with default or explicit ports", () => {
    assert.deepEqual(parseNutTarget("ups@100.79.55.68"), { upsName: "ups", host: "100.79.55.68", port: 3493 });
    assert.deepEqual(parseNutTarget("cyberpower@127.0.0.1:4493"), { upsName: "cyberpower", host: "127.0.0.1", port: 4493 });
    assert.throws(() => parseNutTarget("bad-spec"), /invalid NUT_UPS/);
  });

  it("queries a mock upsd TCP server, derives watts, and caches within TTL", async () => {
    let connections = 0;
    const server = createServer((socket) => {
      connections += 1;
      let buf = "";
      socket.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        if (buf.includes("LIST VAR ups\n")) {
          socket.write(
            [
              "BEGIN LIST VAR ups",
              'VAR ups ups.status "OL CHRG"',
              'VAR ups ups.load "24"',
              'VAR ups ups.realpower.nominal "900"',
              'VAR ups battery.charge "100"',
              'VAR ups battery.runtime "2100"',
              'VAR ups input.voltage "121.4"',
              "END LIST VAR ups",
              "",
            ].join("\n"),
          );
        }
        if (buf.includes("LOGOUT\n")) socket.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;

    try {
      let clock = 1_000;
      const reader = createCachedNutReader(`ups@127.0.0.1:${port}`, {
        ttlMs: 20_000,
        nowMs: () => clock,
      });

      const first = await reader();
      assert.equal(first.status, "ok");
      if (first.status === "ok") {
        assert.equal(first.ups_status, "OL CHRG");
        assert.equal(first.on_battery, false);
        assert.equal(first.low_battery, false);
        assert.equal(first.load_pct, 24);
        assert.equal(first.watts, 216);
        assert.equal(first.battery_charge_pct, 100);
        assert.equal(first.battery_runtime_s, 2100);
        assert.equal(first.input_voltage_v, 121.4);
      }

      // Second read within 20s TTL reuses cache (still 1 TCP connection)
      clock = 10_000;
      const second = await reader();
      assert.deepEqual(second, first);
      assert.equal(connections, 1);

      // Read after TTL triggers a fresh query
      clock = 25_000;
      await reader();
      assert.equal(connections, 2);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("flags on_battery and low_battery states and degrades gracefully when unreachable", async () => {
    const ob = parseNutVars('VAR ups ups.status "OB LB"\nVAR ups ups.load "50"\n', "ups");
    assert.equal(ob.status, "ok");
    if (ob.status === "ok") {
      assert.equal(ob.on_battery, true);
      assert.equal(ob.low_battery, true);
      assert.equal(ob.watts, null);
    }

    const down = await queryNutPower("ups@127.0.0.1:1", { timeoutMs: 300 });
    assert.equal(down.status, "unreachable");
  });
});
