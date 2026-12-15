import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  exportPublicTastingRoom,
  sanitizePowerForPublic,
  sanitizeStateForPublic,
  sanitizeText,
} from "./tasting-room-export.ts";
import type { TastingRoomState } from "./tasting-room.ts";

describe("tasting-room public sanitizer", () => {
  it("strips Tailscale IPs, RFC1918 IPs, ts.net hostnames, local paths, and PIDs", () => {
    const raw =
      "Connected to 100.110.63.21 and 192.168.1.171 via portugal.tail2e2eac.ts.net; " +
      "read /srv/chorizo/jobs/q-012/status.json and /etc/rioja/rioja.env (pid 4242).";
    const clean = sanitizeText(raw);
    assert.doesNotMatch(clean, /100\.110\.63\.21/);
    assert.doesNotMatch(clean, /192\.168\.1\.171/);
    assert.doesNotMatch(clean, /tail2e2eac\.ts\.net/);
    assert.doesNotMatch(clean, /\/srv\/chorizo/);
    assert.doesNotMatch(clean, /\/etc\/rioja/);
    assert.doesNotMatch(clean, /pid 4242/);
    assert.match(clean, /\[redacted-ip\]/);
    assert.match(clean, /\[redacted-host\]/);
    assert.match(clean, /\[redacted-path\]/);
    assert.match(clean, /pid \[redacted\]/);
  });

  it("drops PIDs, worker names, raw errors, local paths, and UPS internals from state", () => {
    const rawState: TastingRoomState = {
      generated_at: "2026-12-08T15:00:00Z",
      lock: { job: "q-015", pid: 99123, started_at: "2026-12-08T14:55:00Z", workers: ["france", "italy"] },
      queue: {
        open_count: 1,
        max_open: 3,
        total: 15,
        next_id: "q-016",
        open: [
          {
            id: "q-015",
            claim: "Check 100.64.92.4 latency under /srv/chorizo load",
            expect: "Pass >= 90%",
            falsified_if: "Pass < 80%",
            spent_usd: 0.25,
            budget_usd: 2,
            age_days: 0,
            expired: false,
            over_budget: false,
          },
        ],
        recent_closed: [],
      },
      jobs: [
        {
          job: "q-012.r2",
          queue_id: "q-012",
          path: "field/customer-ops/runs/q-012.r2.job.json",
          sha: "abcdef1234567890",
          attempt: 1,
          state: "failed",
          pid: 55123,
          started_at: "2026-12-08T10:00:00Z",
          ended_at: "2026-12-08T10:05:00Z",
          spent_usd: 0.5481,
          run_sha256: "deadbeef11223344",
          error: "ssh 100.64.92.4 failed: stack trace at /srv/harness-lab/repo/scripts/rioja.ts:210",
          isolation: { proxy: true, container: null },
          workers: { france: { wall_s: 120, spent_usd: 0.27 } },
          trace_count: 240,
        },
      ],
      power: {
        status: "ok",
        ups_name: "ups-secret-serial",
        ups_status: "OL CHRG",
        on_battery: false,
        low_battery: false,
        load_pct: 14,
        realpower_nominal_w: 900,
        watts: 126,
        battery_charge_pct: 98,
        battery_runtime_s: 2100,
        input_voltage_v: 121.3,
        checked_at: "2026-12-08T15:00:00Z",
      },
    };

    const pub = sanitizeStateForPublic(rawState);
    const json = JSON.stringify(pub);

    assert.equal(pub.lock?.busy, true);
    assert.equal(pub.lock?.job, "q-015");
    assert.doesNotMatch(json, /99123/);
    assert.doesNotMatch(json, /55123/);
    assert.doesNotMatch(json, /france/);
    assert.doesNotMatch(json, /100\.64\.92\.4/);
    assert.doesNotMatch(json, /\/srv\/chorizo/);
    assert.doesNotMatch(json, /stack trace/);
    assert.doesNotMatch(json, /ups-secret-serial/);
    assert.doesNotMatch(json, /121\.3/);

    assert.equal(pub.jobs[0]!.sha, "abcdef1");
    assert.equal(pub.jobs[0]!.run_sha256, "deadbeef");
    assert.equal(pub.jobs[0]!.trace_count, 240);
    assert.deepEqual(pub.power, {
      status: "online",
      load_pct: 14,
      battery_charge_pct: 98,
      watts: 126,
      checked_at: "2026-12-08T15:00:00Z",
    });

    assert.deepEqual(
      sanitizePowerForPublic({
        status: "unreachable",
        ups_name: "ups",
        error: "connect ECONNREFUSED 100.79.55.68:3493",
        checked_at: "2026-12-08T15:00:00Z",
      }),
      { status: "unavailable", checked_at: "2026-12-08T15:00:00Z" },
    );
  });

  it("exports index.html (static mode), state.json, changes.md, and .nojekyll", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tasting-export-"));
    try {
      const home = join(tmp, "chorizo");
      const outDir = join(tmp, "site");
      mkdirSync(join(home, "jobs", "q-012.r2"), { recursive: true });
      writeFileSync(
        join(home, "jobs", "q-012.r2", "status.json"),
        JSON.stringify({
          job: "q-012.r2",
          queue_id: "q-012",
          path: "field/customer-ops/runs/q-012.r2.job.json",
          sha: "1234567890abcdef",
          attempt: 1,
          state: "done",
          pid: 7777,
          spent_usd: 0.5481,
          error: "should not appear",
        }),
      );

      const res = await exportPublicTastingRoom({
        home,
        repo: tmp,
        outDir,
        cadenceSec: 300,
        now: () => "2026-12-08T15:00:00Z",
        gitShow: (p) => {
          if (p === "docs/queue.jsonl") return "";
          if (p === "docs/changes.md") return "# Weekly\nChecked 100.110.63.21 at /srv/chorizo.\n";
          return null;
        },
        readPower: async () => ({
          status: "ok",
          ups_name: "ups",
          ups_status: "OL",
          on_battery: false,
          low_battery: false,
          load_pct: 10,
          realpower_nominal_w: 900,
          watts: 90,
          battery_charge_pct: 100,
          battery_runtime_s: 3000,
          input_voltage_v: 120,
          checked_at: "2026-12-08T15:00:00Z",
        }),
      });

      assert.deepEqual(res.files, ["index.html", "state.json", "changes.md", "explorer.json", ".nojekyll"]);
      for (const f of res.files) assert.ok(existsSync(join(outDir, f)));

      const html = readFileSync(join(outDir, "index.html"), "utf8");
      assert.match(html, /fetch\("\.\/state\.json" \+ qs, fetchOpts\)/);
      assert.match(html, /fetch\("\.\/changes\.md" \+ qs, fetchOpts\)/);
      assert.match(html, /Tradeoff Explorer \(13 Cards\)/);
      assert.match(html, /EXPLORER_CARDS/);
      assert.match(html, /cache: "no-store"/);
      assert.doesNotMatch(html, /\/srv\/chorizo/);
      assert.doesNotMatch(html, /setInterval/);

      const explorer = JSON.parse(readFileSync(join(outDir, "explorer.json"), "utf8")) as {
        card_count: number;
        cards: { id: string }[];
        strength_counts: Record<string, number>;
      };
      assert.equal(explorer.card_count, 13);
      assert.equal(explorer.cards[0]!.id, "DC-01");
      assert.equal(explorer.cards[12]!.id, "DC-13");
      assert.ok((explorer.strength_counts.confirmed ?? 0) > 0);

      const changes = readFileSync(join(outDir, "changes.md"), "utf8");
      assert.doesNotMatch(changes, /100\.110\.63\.21/);
      assert.doesNotMatch(changes, /\/srv\/chorizo/);

      const stateJson = readFileSync(join(outDir, "state.json"), "utf8");
      assert.doesNotMatch(stateJson, /7777/);
      assert.doesNotMatch(stateJson, /should not appear/);
      assert.equal(res.state.publish_cadence_s, 300);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
