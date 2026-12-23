// Shared runtime guard for local Ollama cheese agents & idle-time GPU runners
// across `spain`, `france`, and `italy` (docs/cheeses.md).
//
// Enforces three safety layers so background agents never fight `rioja` sweeps
// or drain the UPS during a power outage:
//   1. Systemd preflight (`ConditionPathExists=!/srv/harness-lab/.sweep.lock`)
//      via `renderCheeseSystemdUnits()`.
//   2. Cooperative yield between Ollama calls (`checkCheeseGuard()` /
//      `runWithCheeseYield()`), checking `.sweep.lock` before every iteration.
//   3. NUT UPS gating via `scripts/nut.ts` (`on_battery` / `low_battery`),
//      with TTL caching so multi-step loops don't spam TCP to `portugal`.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createCachedNutReader, type NutPowerHealth, queryNutPower } from "../nut.ts";

export const DEFAULT_SWEEP_LOCK_PATH = "/srv/harness-lab/.sweep.lock";

export type SweepLockState = {
  locked: boolean;
  lockPath: string;
  owner?: string;
};

export type CheeseYieldReason = "sweep_lock" | "ups_on_battery" | "ups_low_battery" | "ups_unreachable";

export type CheeseGuardResult =
  | {
      ok: true;
      ups_status?: string;
    }
  | {
      ok: false;
      reason: CheeseYieldReason;
      detail: string;
    };

export type CheeseGuardOptions = {
  /** Check `.sweep.lock` before running (default: true; set false on `spain`). */
  checkLock?: boolean;
  /** Override lock file path (defaults to `CHEESE_SWEEP_LOCK_PATH` / `RIOJA_WORKER_LOCK_PATH` / `/srv/harness-lab/.sweep.lock`). */
  lockPath?: string;
  /** Optional `rioja` home dir on `spain` (e.g. `/srv/chorizo`) to check `lock/owner.json` without SSH. */
  riojaHome?: string;
  /** Target worker name (e.g. `"italy"` or `"france"`) when checking `riojaHome/lock/owner.json`. */
  workerName?: string;
  /** NUT UPS target (e.g. `ups@100.79.55.68`). Pass `""` to disable UPS checks. Defaults to `process.env.NUT_UPS`. */
  nutUps?: string;
  /** If true, also yield when the UPS is unreachable (default: false, matching rioja). */
  nutFailClosed?: boolean;
  /** Optional injected NUT reader (used by tests or TTL-cached loops). */
  readPower?: () => Promise<NutPowerHealth>;
  /** Timeout for NUT TCP probe in ms (default: 2000). */
  nutTimeoutMs?: number;
};

/** Inspect `spain`'s `<riojaHome>/lock/owner.json` to see if `rioja` is sweeping `workerName`. */
export function checkRiojaWorkerLock(riojaHome: string, workerName?: string): SweepLockState {
  const lockFile = join(riojaHome, "lock", "owner.json");
  if (!existsSync(lockFile)) return { locked: false, lockPath: lockFile };
  try {
    const owner = JSON.parse(readFileSync(lockFile, "utf8")) as {
      job?: string;
      workers?: string[];
    };
    if (workerName && Array.isArray(owner.workers) && owner.workers.length > 0 && !owner.workers.includes(workerName)) {
      return { locked: false, lockPath: lockFile };
    }
    return {
      locked: true,
      lockPath: lockFile,
      ...(owner.job ? { owner: `rioja job ${owner.job}${workerName ? ` (${workerName})` : ""}` } : {}),
    };
  } catch {
    return { locked: true, lockPath: lockFile, owner: "unreadable owner.json" };
  }
}

/** Inspect whether `rioja` currently holds the worker `.sweep.lock` file. */
export function checkSweepLock(lockPath?: string): SweepLockState {
  const target =
    lockPath ??
    process.env.CHEESE_SWEEP_LOCK_PATH?.trim() ??
    process.env.RIOJA_WORKER_LOCK_PATH?.trim() ??
    DEFAULT_SWEEP_LOCK_PATH;
  if (!target || !existsSync(target)) {
    return { locked: false, lockPath: target };
  }
  let owner: string | undefined;
  try {
    const firstLine = readFileSync(target, "utf8").split(/\r?\n/, 1)[0]?.trim();
    if (firstLine) owner = firstLine.slice(0, 120);
  } catch {
    // unreadable lock still counts as locked
  }
  return { locked: true, lockPath: target, ...(owner ? { owner } : {}) };
}

/** Check `.sweep.lock` and NUT UPS status. Never throws. */
export async function checkCheeseGuard(opts: CheeseGuardOptions = {}): Promise<CheeseGuardResult> {
  const shouldCheckLock = opts.checkLock ?? true;
  if (shouldCheckLock) {
    const lock = checkSweepLock(opts.lockPath);
    if (lock.locked) {
      return {
        ok: false,
        reason: "sweep_lock",
        detail: `${lock.lockPath} is held${lock.owner ? ` (${lock.owner})` : ""}`,
      };
    }
  }

  if (opts.riojaHome) {
    const rLock = checkRiojaWorkerLock(opts.riojaHome, opts.workerName);
    if (rLock.locked) {
      return {
        ok: false,
        reason: "sweep_lock",
        detail: `${rLock.lockPath} is held${rLock.owner ? ` (${rLock.owner})` : ""}`,
      };
    }
  }

  const nutTarget = opts.nutUps !== undefined ? opts.nutUps.trim() : (process.env.NUT_UPS?.trim() ?? "");
  const readPower =
    opts.readPower ??
    (nutTarget
      ? () => queryNutPower(nutTarget, { ...(opts.nutTimeoutMs !== undefined ? { timeoutMs: opts.nutTimeoutMs } : {}) })
      : undefined);

  if (readPower) {
    const power = await readPower();
    if (power.status === "unreachable") {
      if (opts.nutFailClosed) {
        return {
          ok: false,
          reason: "ups_unreachable",
          detail: `NUT UPS ${power.ups_name} unreachable: ${power.error}`,
        };
      }
      return { ok: true, ups_status: `unreachable (${power.error})` };
    }
    if (power.low_battery) {
      return {
        ok: false,
        reason: "ups_low_battery",
        detail: `UPS ${power.ups_name} reports low battery (${power.ups_status})`,
      };
    }
    if (power.on_battery) {
      return {
        ok: false,
        reason: "ups_on_battery",
        detail: `UPS ${power.ups_name} is on battery (${power.ups_status}${power.battery_charge_pct !== null ? `, ${power.battery_charge_pct}%` : ""})`,
      };
    }
    return { ok: true, ups_status: power.ups_status };
  }

  return { ok: true };
}

export type CooperativeYieldResult<R> = {
  completed: R[];
  yielded: boolean;
  yieldReason?: CheeseYieldReason;
  yieldDetail?: string;
  remainingCount: number;
};

/**
 * Run a sequence of bounded local-GPU work items cooperatively, checking
 * `.sweep.lock` and NUT UPS before every item. If a sweep starts or power
 * switches to battery mid-batch, stops cleanly after the current item finishes
 * and returns partial results so callers can checkpoint and exit 0.
 */
export async function runWithCheeseYield<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  opts: CheeseGuardOptions & {
    /** TTL for NUT UPS caching across iterations in ms (default: 20_000). */
    nutCacheTtlMs?: number;
    onYield?: (reason: CheeseYieldReason, detail: string, completedCount: number) => void;
  } = {},
): Promise<CooperativeYieldResult<R>> {
  const nutTarget = opts.nutUps !== undefined ? opts.nutUps.trim() : (process.env.NUT_UPS?.trim() ?? "");
  const readPower =
    opts.readPower ??
    (nutTarget
      ? createCachedNutReader(nutTarget, {
          ttlMs: opts.nutCacheTtlMs ?? 20_000,
          ...(opts.nutTimeoutMs !== undefined ? { timeoutMs: opts.nutTimeoutMs } : {}),
        })
      : undefined);

  const completed: R[] = [];
  for (let i = 0; i < items.length; i++) {
    const guard = await checkCheeseGuard({
      ...(opts.checkLock !== undefined ? { checkLock: opts.checkLock } : {}),
      ...(opts.lockPath !== undefined ? { lockPath: opts.lockPath } : {}),
      ...(opts.riojaHome !== undefined ? { riojaHome: opts.riojaHome } : {}),
      ...(opts.workerName !== undefined ? { workerName: opts.workerName } : {}),
      ...(opts.nutFailClosed !== undefined ? { nutFailClosed: opts.nutFailClosed } : {}),
      nutUps: "",
      ...(readPower ? { readPower } : {}),
    });
    if (!guard.ok) {
      opts.onYield?.(guard.reason, guard.detail, completed.length);
      return {
        completed,
        yielded: true,
        yieldReason: guard.reason,
        yieldDetail: guard.detail,
        remainingCount: items.length - i,
      };
    }
    completed.push(await worker(items[i]!, i));
  }

  return {
    completed,
    yielded: false,
    remainingCount: 0,
  };
}

export type CheeseSystemdSpec = {
  /** Unit basename without suffix (e.g. `cabrales-digest` or `parmigiano-traces`). */
  unitName: string;
  description: string;
  /** `ExecStart=` command line. */
  execStart: string;
  /** Systemd `OnCalendar=` expression (e.g. `*-*-* 07:15:00` or `Mon,Thu *-*-* 07:00:00`). */
  onCalendar: string;
  /** Whether to add `ConditionPathExists=!/srv/harness-lab/.sweep.lock` (true on `france`/`italy`, false on `spain`). */
  respectSweepLock: boolean;
  /** Paths writable under `ProtectSystem=strict` (default: `["/srv/observatory"]`). */
  readWritePaths?: readonly string[];
  /** Extra `Environment=` key/value pairs. */
  env?: Record<string, string>;
  /** Optional `RandomizedDelaySec=` (default: `"2m"`). */
  randomizedDelay?: string;
  /** Override lock path in `ConditionPathExists=!...` (default: `/srv/harness-lab/.sweep.lock`). */
  lockPath?: string;
  user?: string;
  workingDirectory?: string;
};

/** Render hardened `.service` and `.timer` systemd unit files for a local cheese agent. */
export function renderCheeseSystemdUnits(spec: CheeseSystemdSpec): { service: string; timer: string } {
  const user = spec.user ?? "agent-worker";
  const workDir = spec.workingDirectory ?? "/srv/harness-lab/repo";
  const rwPaths = (spec.readWritePaths && spec.readWritePaths.length > 0 ? spec.readWritePaths : ["/srv/observatory"]).join(" ");
  const lockPath = spec.lockPath ?? DEFAULT_SWEEP_LOCK_PATH;
  const envLines = Object.entries(spec.env ?? {}).map(([k, v]) => `Environment=${k}=${v}`);

  const unitLines = [
    "[Unit]",
    `Description=${spec.description}`,
    "After=network-online.target tailscaled.service ollama.service",
    "Wants=network-online.target",
    ...(spec.respectSweepLock ? [`ConditionPathExists=!${lockPath}`] : []),
    "",
    "[Service]",
    "Type=oneshot",
    `User=${user}`,
    `Group=${user}`,
    `WorkingDirectory=${workDir}`,
    ...envLines,
    `ExecStart=${spec.execStart}`,
    "NoNewPrivileges=true",
    "ProtectSystem=strict",
    `ReadWritePaths=${rwPaths}`,
    "ProtectHome=true",
    "PrivateTmp=true",
  ];

  const timerLines = [
    "[Unit]",
    `Description=Timer for ${spec.unitName}: ${spec.description}`,
    "",
    "[Timer]",
    `OnCalendar=${spec.onCalendar}`,
    `RandomizedDelaySec=${spec.randomizedDelay ?? "2m"}`,
    "Persistent=true",
    "",
    "[Install]",
    "WantedBy=timers.target",
  ];

  return {
    service: `${unitLines.join("\n")}\n`,
    timer: `${timerLines.join("\n")}\n`,
  };
}
