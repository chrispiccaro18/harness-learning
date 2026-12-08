// Zero-dependency NUT (`upsd`) read-only TCP client (`node:net`).
//
// Shared by `scripts/tasting-room.ts` (live power card) and future `rioja`
// UPS-aware preflight gating. Connects to `<ups>@<host>[:port]` (default 3493),
// sends `LIST VAR <ups>\n`, parses `VAR <ups> <key> "<value>"` lines, and
// closes cleanly with `LOGOUT\n`. Never forks a shell and degrades gracefully
// to `{ status: "unreachable" }` on network/timeout errors.

import { createConnection } from "node:net";

export type NutPowerHealth =
  | {
      status: "ok";
      ups_name: string;
      ups_status: string;
      on_battery: boolean;
      low_battery: boolean;
      load_pct: number | null;
      realpower_nominal_w: number | null;
      watts: number | null;
      battery_charge_pct: number | null;
      battery_runtime_s: number | null;
      input_voltage_v: number | null;
      checked_at: string;
    }
  | {
      status: "unreachable";
      ups_name: string;
      error: string;
      checked_at: string;
    };

export type NutTarget = {
  upsName: string;
  host: string;
  port: number;
};

/** Parse `<ups>@<host>[:port]` (e.g. `ups@100.79.55.68` or `ups@100.79.55.68:3493`). */
export function parseNutTarget(spec: string): NutTarget {
  const at = spec.indexOf("@");
  if (at <= 0 || at === spec.length - 1) {
    throw new Error(`invalid NUT_UPS "${spec}" (expected <ups>@<host>[:port], e.g. ups@100.79.55.68)`);
  }
  const upsName = spec.slice(0, at).trim();
  const hostPort = spec.slice(at + 1).trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(upsName)) {
    throw new Error(`invalid NUT ups name "${upsName}"`);
  }
  const colon = hostPort.lastIndexOf(":");
  if (colon > 0 && !hostPort.includes("]")) {
    const host = hostPort.slice(0, colon);
    const port = Number.parseInt(hostPort.slice(colon + 1), 10);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`invalid NUT host:port "${hostPort}"`);
    }
    return { upsName, host, port };
  }
  return { upsName, host: hostPort, port: 3493 };
}

function numOrNull(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Parse NUT `LIST VAR <ups>` response text into structured `NutPowerHealth`. */
export function parseNutVars(text: string, upsName: string, checkedAt = new Date().toISOString()): NutPowerHealth {
  const vars: Record<string, string> = {};
  const escaped = upsName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^VAR\\s+${escaped}\\s+(\\S+)\\s+"(.*)"$`);
  for (const line of text.split(/\r?\n/)) {
    const m = re.exec(line.trim());
    if (m) vars[m[1]!] = m[2]!;
  }
  const upsStatus = vars["ups.status"] ?? "UNKNOWN";
  const loadPct = numOrNull(vars["ups.load"]);
  const nominalW = numOrNull(vars["ups.realpower.nominal"]);
  const watts = loadPct !== null && nominalW !== null ? Math.round((loadPct / 100) * nominalW) : null;
  return {
    status: "ok",
    ups_name: upsName,
    ups_status: upsStatus,
    on_battery: /\bOB\b/.test(upsStatus),
    low_battery: /\bLB\b/.test(upsStatus),
    load_pct: loadPct,
    realpower_nominal_w: nominalW,
    watts,
    battery_charge_pct: numOrNull(vars["battery.charge"]),
    battery_runtime_s: numOrNull(vars["battery.runtime"]),
    input_voltage_v: numOrNull(vars["input.voltage"]),
    checked_at: checkedAt,
  };
}

/** Query a NUT `upsd` server over plaintext TCP (`LIST VAR <ups>`). Never throws. */
export function queryNutPower(spec: string, opts: { timeoutMs?: number; now?: () => string } = {}): Promise<NutPowerHealth> {
  const timeoutMs = opts.timeoutMs ?? 2_000;
  const now = opts.now ?? (() => new Date().toISOString());
  let target: NutTarget;
  try {
    target = parseNutTarget(spec);
  } catch (err) {
    return Promise.resolve({ status: "unreachable", ups_name: spec, error: (err as Error).message, checked_at: now() });
  }

  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    const endMarker = `END LIST VAR ${target.upsName}`;
    const finish = (result: NutPowerHealth) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    const socket = createConnection({ host: target.host, port: target.port });
    const timer = setTimeout(() => {
      finish({ status: "unreachable", ups_name: target.upsName, error: `timed out after ${timeoutMs}ms`, checked_at: now() });
    }, timeoutMs);

    socket.on("connect", () => {
      socket.write(`LIST VAR ${target.upsName}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (buf.includes("ERR ")) {
        const errLine = buf.split(/\r?\n/).find((l) => l.startsWith("ERR ")) ?? "ERR UNKNOWN";
        finish({ status: "unreachable", ups_name: target.upsName, error: errLine.trim(), checked_at: now() });
        return;
      }
      if (buf.includes(endMarker)) {
        try {
          socket.write("LOGOUT\n");
        } catch {}
        finish(parseNutVars(buf, target.upsName, now()));
      }
    });
    socket.on("error", (err) => {
      finish({ status: "unreachable", ups_name: target.upsName, error: err.message, checked_at: now() });
    });
    socket.on("end", () => {
      if (!settled) {
        if (buf.includes(endMarker)) finish(parseNutVars(buf, target.upsName, now()));
        else finish({ status: "unreachable", ups_name: target.upsName, error: "connection closed before END LIST VAR", checked_at: now() });
      }
    });
  });
}

/** In-memory TTL-cached NUT reader so browser refreshes don't open a TCP socket on every poll. */
export function createCachedNutReader(
  spec: string,
  opts: { ttlMs?: number; timeoutMs?: number; query?: typeof queryNutPower; nowMs?: () => number } = {},
): () => Promise<NutPowerHealth> {
  const ttlMs = opts.ttlMs ?? 20_000;
  const query = opts.query ?? queryNutPower;
  const nowMs = opts.nowMs ?? (() => Date.now());
  let cached: { value: NutPowerHealth; atMs: number } | null = null;
  let inFlight: Promise<NutPowerHealth> | null = null;

  return async () => {
    const t = nowMs();
    if (cached && t - cached.atMs < ttlMs) return cached.value;
    if (!inFlight) {
      inFlight = query(spec, { ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) })
        .then((value) => {
          cached = { value, atMs: nowMs() };
          return value;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };
}
