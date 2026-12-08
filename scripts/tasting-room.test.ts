import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { acquireLock, attemptDir, writeStatus } from "./rioja/store.ts";
import { createTastingRoomServer, type TastingRoomState } from "./tasting-room.ts";

describe("Tasting Room read-only HTTP server", () => {
  it("serves /, /healthz, /api/state, and /api/changes, and rejects non-GET/HEAD with 405", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tasting-room-"));
    try {
      const home = join(tmp, "chorizo");
      writeStatus(home, {
        job: "q-012.r2",
        queue_id: "q-012",
        path: "field/customer-ops/runs/q-012.r2.job.json",
        sha: "ad6c18bf400298f1b52434def2d7e28997acac2e",
        attempt: 1,
        state: "done",
        started_at: "2026-12-08T18:19:00Z",
        ended_at: "2026-12-08T18:55:00Z",
        spent_usd: 0.5481,
        run_sha256: "ef1f039f".repeat(8),
      });
      const att = attemptDir(home, "q-012.r2", 1);
      mkdirSync(att, { recursive: true });
      writeFileSync(
        join(att, "run.json"),
        JSON.stringify({
          isolation: { proxy: true, container: null },
          workers: { france: { main: { wall_s: 2323, spent_usd: 0.2722 } } },
          traces: [{ path: "t1.jsonl" }],
        }),
      );
      acquireLock(home, { job: "q-015", pid: 1234, started_at: "2026-12-08T19:00:00Z", workers: ["france", "italy"] });

      const queueLines = [
        JSON.stringify({
          ts: "2026-12-08",
          id: "q-015",
          event: "opened",
          source: { kind: "lab", ref: "test" },
          claim: "Sample open hypothesis",
          expect: "e",
          falsified_if: "f",
          control: "c",
          budget_usd: 5,
          lands_in: ["docs/lab.md"],
          detail: "d",
        }),
      ].join("\n");

      const server = createTastingRoomServer({
        home,
        repo: tmp,
        now: () => "2026-12-08T19:05:00Z",
        gitShow: (p) => (p === "docs/queue.jsonl" ? queueLines : p === "docs/changes.md" ? "# What changed\n\n## 2026-12-08\nAll good.\n" : null),
        readPower: async () => ({
          status: "ok",
          ups_name: "ups",
          ups_status: "OL",
          on_battery: false,
          low_battery: false,
          load_pct: 22,
          realpower_nominal_w: 900,
          watts: 198,
          battery_charge_pct: 100,
          battery_runtime_s: 2400,
          input_voltage_v: 120.8,
          checked_at: "2026-12-08T19:05:00Z",
        }),
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      try {
        const health = await fetch(`${base}/healthz`);
        assert.equal(health.status, 200);
        assert.equal(await health.text(), "ok\n");

        const html = await fetch(`${base}/`);
        assert.equal(html.status, 200);
        assert.equal(html.headers.get("x-frame-options"), "DENY");
        assert.match(await html.text(), /Harness Lab · Tasting Room/);

        const stateRes = await fetch(`${base}/api/state`);
        assert.equal(stateRes.status, 200);
        const state = (await stateRes.json()) as TastingRoomState;
        assert.equal(state.queue.open_count, 1);
        assert.equal(state.queue.open[0]!.id, "q-015");
        assert.equal(state.lock?.job, "q-015");
        assert.equal(state.jobs.length, 1);
        assert.deepEqual(state.jobs[0]!.isolation, { proxy: true, container: null });
        assert.equal(state.jobs[0]!.trace_count, 1);
        assert.equal(state.power?.status, "ok");
        if (state.power?.status === "ok") assert.equal(state.power.watts, 198);

        const changes = await fetch(`${base}/api/changes`);
        assert.equal(changes.status, 200);
        assert.match(await changes.text(), /## 2026-12-08/);

        // Read-only enforcement
        for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
          const r = await fetch(`${base}/api/state`, { method });
          assert.equal(r.status, 405, `${method} must return 405`);
        }

        const missing = await fetch(`${base}/does-not-exist`);
        assert.equal(missing.status, 404);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles an empty /srv/chorizo store gracefully", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tasting-room-empty-"));
    try {
      const server = createTastingRoomServer({
        home: join(tmp, "missing"),
        repo: tmp,
        gitShow: () => null,
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const state = (await (await fetch(`${base}/api/state`)).json()) as TastingRoomState;
        assert.equal(state.lock, null);
        assert.equal(state.jobs.length, 0);
        assert.equal(state.queue.open_count, 0);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
