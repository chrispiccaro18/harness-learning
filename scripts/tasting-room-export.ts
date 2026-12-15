// Static public exporter for the Harness Lab Tasting Room (GitHub Pages).
//
// Generates a one-way sanitized static bundle (`index.html`, `state.json`,
// `changes.md`, `.nojekyll`) so the public dashboard never opens an inbound
// port into the home network. Strips Tailscale IPs, RFC1918 IPs, `*.ts.net`
// hostnames, local `/srv/`/`/etc/`/`/home/` paths, PIDs, raw error stacks,
// and internal UPS names/voltages.
//
// Usage:
//   node scripts/tasting-room-export.ts --out <dir> [--home <rioja-home>] [--repo <repo-dir>] [--nut <ups@host>]

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DECISION_CARDS, type DecisionOption, type EvidenceStrength } from "./builder/cards.ts";
import { type NutPowerHealth, queryNutPower } from "./nut.ts";
import { loadTastingRoomState, renderTastingRoomHtml, type TastingRoomState } from "./tasting-room.ts";

export type PublicExplorerCard = {
  id: string;
  category: string;
  guide: string;
  question: string;
  options: readonly DecisionOption[];
};

export type PublicExplorerCatalog = {
  generated_at: string;
  repo_blob_base: string;
  card_count: number;
  strength_counts: Record<EvidenceStrength, number>;
  cards: PublicExplorerCard[];
};

/** Build a sanitized, static-safe catalog of all Builder Decision Cards for the public Tradeoff Explorer. */
export function buildTradeoffExplorerCatalog(now = new Date().toISOString()): PublicExplorerCatalog {
  const strength_counts: Record<EvidenceStrength, number> = {
    mechanism: 0,
    confirmed: 0,
    screened: 0,
    cost: 0,
    preliminary: 0,
  };
  const cards: PublicExplorerCard[] = DECISION_CARDS.map((c) => {
    for (const o of c.options) {
      strength_counts[o.strength] = (strength_counts[o.strength] ?? 0) + 1;
    }
    return {
      id: c.id,
      category: c.category,
      guide: c.guide,
      question: c.question,
      options: c.options,
    };
  });
  return {
    generated_at: now,
    repo_blob_base: "https://github.com/chrispiccaro18/harness-learning/blob/master/",
    card_count: cards.length,
    strength_counts,
    cards,
  };
}

export type PublicPowerHealth =
  | {
      status: "online" | "on_battery" | "low_battery";
      load_pct: number | null;
      battery_charge_pct: number | null;
      watts: number | null;
      checked_at: string;
    }
  | {
      status: "unavailable";
      checked_at: string;
    };

export type PublicJobSummary = {
  job: string;
  queue_id: string;
  state: string;
  attempt: number;
  spent_usd: number;
  sha: string;
  run_sha256?: string;
  started_at?: string;
  ended_at?: string;
  isolation?: { proxy: boolean; container: string | null };
  trace_count?: number;
};

export type PublicTastingRoomState = {
  generated_at: string;
  publish_cadence_s?: number;
  lock: { busy: boolean; job?: string; started_at?: string } | null;
  queue: TastingRoomState["queue"];
  jobs: PublicJobSummary[];
  power?: PublicPowerHealth;
};

const TAILSCALE_IP_RE = /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g;
const PRIVATE_IP_RE = /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g;
const TS_HOST_RE = /\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b/gi;
const LOCAL_PATH_RE = /(?:^|[\s(`"'])\/(?:srv|etc|home|var|tmp)\/[A-Za-z0-9_./-]+/g;
const PID_RE = /\bpid\s+\d+\b/gi;

/** Strip Tailscale/LAN IPs, tailnet hostnames, local filesystem paths, and PIDs. */
export function sanitizeText(text: string): string {
  return text
    .replace(TAILSCALE_IP_RE, "[redacted-ip]")
    .replace(PRIVATE_IP_RE, "[redacted-ip]")
    .replace(TS_HOST_RE, "[redacted-host]")
    .replace(LOCAL_PATH_RE, (m) => {
      const lead = m[0] === "/" ? "" : m[0]!;
      return `${lead}[redacted-path]`;
    })
    .replace(PID_RE, "pid [redacted]");
}

function sanitizeNullableText(text: string | null): string | null {
  return text === null ? null : sanitizeText(text);
}

/** Reduce full NUT health to coarse public telemetry (no ups_name, voltage, or raw errors). */
export function sanitizePowerForPublic(power: NutPowerHealth): PublicPowerHealth {
  if (power.status !== "ok") {
    return { status: "unavailable", checked_at: power.checked_at };
  }
  const status = power.low_battery ? "low_battery" : power.on_battery ? "on_battery" : "online";
  return {
    status,
    load_pct: power.load_pct,
    battery_charge_pct: power.battery_charge_pct,
    watts: power.watts,
    checked_at: power.checked_at,
  };
}

/** Produce a strictly sanitized public snapshot from live TastingRoomState. */
export function sanitizeStateForPublic(state: TastingRoomState): PublicTastingRoomState {
  const lock = state.lock
    ? {
        busy: true,
        job: state.lock.job,
        started_at: state.lock.started_at,
      }
    : null;

  const jobs: PublicJobSummary[] = state.jobs.map((j) => ({
    job: j.job,
    queue_id: j.queue_id,
    state: j.state,
    attempt: j.attempt,
    spent_usd: j.spent_usd,
    sha: j.sha.slice(0, 7),
    ...(j.run_sha256 ? { run_sha256: j.run_sha256.slice(0, 8) } : {}),
    ...(j.started_at ? { started_at: j.started_at } : {}),
    ...(j.ended_at ? { ended_at: j.ended_at } : {}),
    ...(j.isolation ? { isolation: { proxy: Boolean(j.isolation.proxy), container: j.isolation.container ?? null } } : {}),
    ...(j.trace_count !== undefined ? { trace_count: j.trace_count } : {}),
  }));

  return {
    generated_at: state.generated_at,
    lock,
    queue: {
      ...state.queue,
      open: state.queue.open.map((q) => ({
        ...q,
        claim: sanitizeText(q.claim),
        expect: sanitizeNullableText(q.expect),
        falsified_if: sanitizeNullableText(q.falsified_if),
      })),
      recent_closed: state.queue.recent_closed.map((c) => ({
        ...c,
        claim: sanitizeText(c.claim),
      })),
    },
    jobs,
    ...(state.power ? { power: sanitizePowerForPublic(state.power) } : {}),
  };
}

function defaultGitShow(repo: string): (relPath: string) => string | null {
  return (relPath: string) => {
    try {
      return execFileSync("git", ["-C", repo, "show", `origin/master:${relPath}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch {
      const localPath = join(repo, relPath);
      return existsSync(localPath) ? readFileSync(localPath, "utf8") : null;
    }
  };
}

export type ExportOpts = {
  home: string;
  repo: string;
  outDir: string;
  nutUps?: string;
  cadenceSec?: number;
  now?: () => string;
  gitShow?: (relPath: string) => string | null;
  readPower?: () => Promise<NutPowerHealth>;
};

/** Export a sanitized static Tasting Room bundle (`index.html`, `state.json`, `changes.md`, `.nojekyll`). */
export async function exportPublicTastingRoom(opts: ExportOpts): Promise<{
  outDir: string;
  files: string[];
  state: PublicTastingRoomState;
}> {
  const show = opts.gitShow ?? defaultGitShow(opts.repo);
  const rawState = loadTastingRoomState({
    home: opts.home,
    repo: opts.repo,
    ...(opts.now ? { now: opts.now } : {}),
    gitShow: show,
  });

  if (opts.readPower) {
    rawState.power = await opts.readPower();
  } else if (opts.nutUps) {
    rawState.power = await queryNutPower(opts.nutUps, { timeoutMs: 2_000 });
  }

  const publicState: PublicTastingRoomState = {
    ...sanitizeStateForPublic(rawState),
    ...(opts.cadenceSec !== undefined && Number.isFinite(opts.cadenceSec) && opts.cadenceSec > 0
      ? { publish_cadence_s: Math.round(opts.cadenceSec) }
      : {}),
  };
  const changesRaw = show("docs/changes.md") ?? "# No docs/changes.md found\n";
  const changesSanitized = sanitizeText(changesRaw);
  const explorerCatalog = buildTradeoffExplorerCatalog(publicState.generated_at);

  mkdirSync(opts.outDir, { recursive: true });
  const files = ["index.html", "state.json", "changes.md", "explorer.json", ".nojekyll"];
  writeFileSync(join(opts.outDir, "index.html"), renderTastingRoomHtml({ mode: "static" }), "utf8");
  writeFileSync(join(opts.outDir, "state.json"), `${JSON.stringify(publicState, null, 2)}\n`, "utf8");
  writeFileSync(join(opts.outDir, "changes.md"), changesSanitized, "utf8");
  writeFileSync(join(opts.outDir, "explorer.json"), `${JSON.stringify(explorerCatalog, null, 2)}\n`, "utf8");
  writeFileSync(join(opts.outDir, ".nojekyll"), "", "utf8");

  return { outDir: opts.outDir, files, state: publicState };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({
    options: {
      out: { type: "string", default: "site" },
      home: { type: "string" },
      repo: { type: "string" },
      nut: { type: "string" },
      "cadence-sec": { type: "string" },
    },
  });
  const home = values.home ?? process.env.RIOJA_HOME ?? "/srv/chorizo";
  const repo = values.repo ?? process.env.RIOJA_REPO ?? process.cwd();
  const nutUps = (values.nut ?? process.env.NUT_UPS)?.trim() || undefined;
  const rawCadence = values["cadence-sec"] ?? process.env.TASTING_ROOM_CADENCE_SEC;
  const cadenceSec = rawCadence ? Number.parseInt(rawCadence, 10) : undefined;
  const res = await exportPublicTastingRoom({
    home,
    repo,
    outDir: values.out,
    ...(nutUps ? { nutUps } : {}),
    ...(cadenceSec && Number.isFinite(cadenceSec) ? { cadenceSec } : {}),
  });
  console.log(`exported sanitized Tasting Room snapshot to ${res.outDir} (${res.files.join(", ")})`);
}
