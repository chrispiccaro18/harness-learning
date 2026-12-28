// `manchego` — Spanish cheese cluster-ops summary agent on `spain`.
//
// 1. Deterministically collects live systemd service/timer status, failed units,
//    disk / RAID-1 health, NUT UPS power status, and recent journal errors across
//    spain (local) and france, italy, portugal (over Tailscale SSH).
// 2. Hands the compact structured JSON snapshot to spain's local GPU via Ollama
//    (`http://127.0.0.1:11434`, default `gemma4:e2b-lab16k`, zero `.sweep.lock`
//    contention with france/italy, $0 API cost) to write a concise plain-English
//    Cluster Ops Brief. Falls back cleanly to a deterministic summary if Ollama
//    is unavailable.
// 3. Writes `<workDir>/scratch/ops/YYYY-MM-DD.json` for the Private Tasting Room
//    (`:8443` Health & Telemetry tab).
//
// Usage:
//   npm run ops:manchego
//   npm run ops:manchego -- --work-dir /srv/observatory --no-llm

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { ollamaModel } from "../../kit/ollama/model.ts";
import { queryNutPower } from "../nut.ts";

const execFileAsync = promisify(execFile);

export type HostOpsSnapshot = {
  host: string;
  reachable: boolean;
  error?: string;
  uptime?: string;
  root_disk_pct?: number;
  root_disk_avail?: string;
  archive_disk_pct?: number;
  archive_disk_avail?: string;
  raid_status?: string;
  last_backup_at?: string;
  backup_age_hours?: number;
  failed_units: string[];
  services: Record<string, string>;
  recent_errors: string[];
};

export type ClusterOpsSnapshot = {
  collected_at: string;
  ups: {
    target: string | null;
    status: string;
    battery_charge_pct: number | null;
    on_battery: boolean;
  };
  hosts: HostOpsSnapshot[];
};

export type ManchegoOpsBrief = {
  kind: "manchego-ops-brief";
  agent: "manchego";
  generated_at: string;
  overall_status: "green" | "amber" | "red";
  model: string | null;
  wall_s: number;
  summary_markdown: string;
  llm_error?: string;
  snapshot: ClusterOpsSnapshot;
};

const HOST_SERVICES: Record<string, readonly string[]> = {
  spain: [
    "rioja.service",
    "rioja-close-done.timer",
    "tasting-room.service",
    "tasting-room-ctl.service",
    "tasting-room-publish.timer",
    "observatory-watch.timer",
    "spain-archive-backup.timer",
    "cluster-log-archive.timer",
    "ollama.service",
  ],
  france: ["ollama.service"],
  italy: ["ollama.service"],
  portugal: ["caddy.service", "nut-server.service"],
};

/** Compute deterministic overall cluster status from collected host & UPS facts. */
export function computeOverallStatus(snapshot: ClusterOpsSnapshot): "green" | "amber" | "red" {
  if (snapshot.ups.on_battery) return "red";
  for (const h of snapshot.hosts) {
    if (!h.reachable) return "red";
    if ((h.root_disk_pct ?? 0) >= 90 || (h.archive_disk_pct ?? 0) >= 90) return "red";
    if (h.raid_status && /degraded|\[.*_.*\]/i.test(h.raid_status)) return "red";
  }
  for (const h of snapshot.hosts) {
    if (h.failed_units.length > 0) return "amber";
    if ((h.root_disk_pct ?? 0) >= 80 || (h.archive_disk_pct ?? 0) >= 80) return "amber";
    if (h.backup_age_hours !== undefined && h.backup_age_hours > 36) return "amber";
    for (const [unit, st] of Object.entries(h.services)) {
      if (unit.endsWith(".service")) {
        if (st !== "active") return "amber";
      } else if (st !== "active" && st !== "inactive" && st !== "unknown") {
        return "amber";
      }
    }
    if (h.recent_errors.length > 0) return "amber";
  }
  return "green";
}

/** Deterministic fallback brief when local Ollama is skipped or unavailable. */
export function renderDeterministicBrief(snapshot: ClusterOpsSnapshot, status: "green" | "amber" | "red"): string {
  const lines: string[] = [];
  const reachable = snapshot.hosts.filter((h) => h.reachable).length;
  lines.push(`- **Cluster status (${status.toUpperCase()}):** ${reachable}/${snapshot.hosts.length} hosts reachable; UPS \`${snapshot.ups.status}\`${snapshot.ups.battery_charge_pct !== null ? ` (${snapshot.ups.battery_charge_pct}%)` : ""}.`);
  for (const h of snapshot.hosts) {
    if (!h.reachable) {
      lines.push(`- **\`${h.host}\`:** UNREACHABLE (${h.error ?? "ssh failed"}).`);
      continue;
    }
    const disk = h.root_disk_pct !== undefined ? `root ${h.root_disk_pct}% (${h.root_disk_avail ?? "?"} free)` : "disk ?";
    const arch = h.archive_disk_pct !== undefined ? `, /srv/archive ${h.archive_disk_pct}% (${h.archive_disk_avail ?? "?"} free)` : "";
    const raid = h.raid_status ? `, RAID ${h.raid_status}` : "";
    const backup =
      h.backup_age_hours !== undefined
        ? `, backup ${h.backup_age_hours.toFixed(1)}h ago${h.backup_age_hours > 36 ? " (STALE)" : ""}`
        : "";
    const failed = h.failed_units.length > 0 ? `, **${h.failed_units.length} failed unit(s): ${h.failed_units.join(", ")}**` : ", 0 failed units";
    const errs = h.recent_errors.length > 0 ? `, ${h.recent_errors.length} journal error(s) in 24h` : "";
    lines.push(`- **\`${h.host}\`:** ${disk}${arch}${raid}${backup}${failed}${errs}.`);
  }
  return lines.join("\n");
}

/** Parse the compact delimiter-separated output from our probe shell command. */
export function parseHostProbeOutput(
  host: string,
  raw: string,
  expectedServices: readonly string[],
  nowMs: number = Date.now(),
): HostOpsSnapshot {
  const sections: Record<string, string[]> = {};
  let current = "";
  for (const line of raw.split(/\r?\n/)) {
    const m = /^===([A-Z_]+)===$/.exec(line.trim());
    if (m) {
      current = m[1]!;
      sections[current] = [];
      continue;
    }
    if (current) sections[current]!.push(line);
  }

  const snap: HostOpsSnapshot = {
    host,
    reachable: true,
    failed_units: [],
    services: {},
    recent_errors: [],
  };

  const uptimeLine = (sections.UPTIME ?? []).find((l) => l.trim());
  if (uptimeLine) snap.uptime = uptimeLine.trim();

  for (const l of sections.DF ?? []) {
    const parts = l.trim().split(/\s+/);
    if (parts.length >= 6) {
      const pct = Number.parseInt(parts[4]!.replace("%", ""), 10);
      const avail = parts[3]!;
      const mount = parts[5]!;
      if (mount === "/" && Number.isFinite(pct)) {
        snap.root_disk_pct = pct;
        snap.root_disk_avail = avail;
      } else if (mount === "/srv/archive" && Number.isFinite(pct)) {
        snap.archive_disk_pct = pct;
        snap.archive_disk_avail = avail;
      }
    }
  }

  const raidLines = (sections.RAID ?? []).filter((l) => /\[[U_]+\]/.test(l));
  if (raidLines.length > 0) {
    const m = /\[[U_]+\]/.exec(raidLines[0]!);
    if (m) snap.raid_status = m[0]!;
  }

  const backupLine = (sections.BACKUP ?? []).find((l) => l.trim());
  if (backupLine) {
    const trimmed = backupLine.trim();
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs)) {
      snap.last_backup_at = trimmed;
      snap.backup_age_hours = Math.max(0, Math.round(((nowMs - parsedMs) / 3_600_000) * 10) / 10);
    }
  }

  for (const l of sections.FAILED ?? []) {
    const t = l.trim().replace(/^●\s*/, "");
    if (!t) continue;
    const unit = t.split(/\s+/)[0];
    if (unit) snap.failed_units.push(unit);
  }

  const svcStates = (sections.SERVICES ?? []).map((l) => l.trim()).filter(Boolean);
  for (let i = 0; i < expectedServices.length; i++) {
    snap.services[expectedServices[i]!] = svcStates[i] ?? "unknown";
  }

  snap.recent_errors = (sections.ERRORS ?? [])
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("-- "))
    .slice(-5);

  return snap;
}

function buildProbeCommand(services: readonly string[], checkRaid: boolean): string {
  const svcList = services.join(" ");
  return [
    "echo ===UPTIME===; uptime -p 2>/dev/null || true",
    "echo ===DF===; df -h / /srv/archive 2>/dev/null | tail -n +2 | uniq || true",
    checkRaid ? "echo ===RAID===; cat /proc/mdstat 2>/dev/null || true" : "",
    checkRaid ? "echo ===BACKUP===; cat /srv/archive/backups/.last-success 2>/dev/null || true" : "",
    "echo ===FAILED===; systemctl --failed --no-legend --plain 2>/dev/null || true",
    services.length > 0 ? `echo ===SERVICES===; for s in ${svcList}; do systemctl is-active "$s" 2>/dev/null || true; done` : "",
    "echo ===ERRORS===; journalctl -p err --since '24 hours ago' -n 5 --no-pager -q 2>/dev/null || true",
  ]
    .filter(Boolean)
    .join("; ");
}

async function probeHost(host: string, localHost: string, sshOpts: { user: string; key?: string; knownHosts?: string }): Promise<HostOpsSnapshot> {
  const services = HOST_SERVICES[host] ?? [];
  const cmd = buildProbeCommand(services, host === "spain");
  try {
    let out: string;
    if (host === localHost) {
      const res = await execFileAsync("bash", ["-c", cmd], { encoding: "utf8", timeout: 10_000 });
      out = res.stdout;
    } else {
      const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=5"];
      if (sshOpts.key && existsSync(sshOpts.key)) args.push("-i", sshOpts.key, "-o", "IdentitiesOnly=yes");
      if (sshOpts.knownHosts && existsSync(sshOpts.knownHosts)) args.push("-o", `UserKnownHostsFile=${sshOpts.knownHosts}`);
      args.push(`${sshOpts.user}@${host}`, cmd);
      const res = await execFileAsync("ssh", args, { encoding: "utf8", timeout: 15_000 });
      out = res.stdout;
    }
    return parseHostProbeOutput(host, out, services);
  } catch (err) {
    return {
      host,
      reachable: false,
      error: err instanceof Error ? err.message.split("\n")[0] : String(err),
      failed_units: [],
      services: {},
      recent_errors: [],
    };
  }
}

export async function collectClusterSnapshot(opts: {
  hosts?: readonly string[];
  localHost?: string;
  nutUps?: string;
  sshUser?: string;
  sshKey?: string;
  sshKnownHosts?: string;
  now?: Date;
} = {}): Promise<ClusterOpsSnapshot> {
  const hosts = opts.hosts ?? ["spain", "france", "italy", "portugal"];
  const localHost = opts.localHost ?? "spain";
  const sshOpts = {
    user: opts.sshUser ?? process.env.CLUSTER_SSH_USER ?? "chris",
    key: opts.sshKey ?? process.env.CLUSTER_SSH_KEY ?? "/srv/chorizo/.ssh/id_ed25519",
    knownHosts: opts.sshKnownHosts ?? process.env.CLUSTER_SSH_KNOWN_HOSTS ?? "/srv/chorizo/.ssh/known_hosts",
  };

  const nutTarget = opts.nutUps ?? process.env.NUT_UPS?.trim() ?? "ups@100.79.55.68";
  let ups: ClusterOpsSnapshot["ups"] = { target: nutTarget || null, status: "unconfigured", battery_charge_pct: null, on_battery: false };
  if (nutTarget) {
    const h = await queryNutPower(nutTarget, { timeoutMs: 3_000 });
    ups = h.status === "ok"
      ? {
          target: nutTarget,
          status: h.ups_status ?? "OL",
          battery_charge_pct: h.battery_charge_pct,
          on_battery: h.on_battery,
        }
      : {
          target: nutTarget,
          status: `unreachable (${h.error})`,
          battery_charge_pct: null,
          on_battery: false,
        };
  }

  const hostSnaps = await Promise.all(hosts.map((h) => probeHost(h, localHost, sshOpts)));
  return {
    collected_at: (opts.now ?? new Date()).toISOString(),
    ups,
    hosts: hostSnaps,
  };
}

const MANCHEGO_SYSTEM = `You are Manchego, the concise cluster operations steward on spain for Harness Lab.
Given a JSON telemetry snapshot of the 4-host Tailscale cluster (spain, france, italy, portugal), write a crisp 4-6 bullet Markdown brief for a human operator checking on their phone:
- Start with one headline bullet stating overall health (GREEN / AMBER / RED) and UPS power status.
- Summarize key services/timers (rioja, close-done, tasting-room, observatory, backups, ollama, caddy) and highlight any failed units or recent errors.
- Note disk / RAID-1 headroom if anything is notable.
- End with "Action needed: none." or 1-2 concrete next steps.
Rules: NEVER invent hostnames, numbers, or errors not present in the JSON. Keep the entire brief under 160 words.`;

export async function generateManchegoBrief(opts: {
  snapshot: ClusterOpsSnapshot;
  model?: Model;
  modelName?: string;
  now?: Date;
}): Promise<ManchegoOpsBrief> {
  const t0 = Date.now();
  const overall = computeOverallStatus(opts.snapshot);
  let summaryMarkdown = renderDeterministicBrief(opts.snapshot, overall);
  let usedModel: string | null = null;
  let llmError: string | undefined;

  if (opts.snapshot.ups.on_battery) {
    llmError = "skipped LLM synthesis: UPS on battery (OB)";
  } else if (opts.model && opts.modelName) {
    try {
      const res = await opts.model({
        model: opts.modelName,
        max_tokens: 1024,
        thinking: { type: "disabled" },
        system: MANCHEGO_SYSTEM,
        messages: [
          {
            role: "user",
            content: `Overall deterministic status: ${overall.toUpperCase()}\n\nCluster snapshot JSON:\n${JSON.stringify(opts.snapshot, null, 2)}`,
          },
        ],
      });
      const text = textOf(res).trim();
      if (text.length > 20) {
        summaryMarkdown = text;
        usedModel = opts.modelName;
      } else {
        llmError = "empty LLM summary; used deterministic fallback";
      }
    } catch (err) {
      llmError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    kind: "manchego-ops-brief",
    agent: "manchego",
    generated_at: (opts.now ?? new Date()).toISOString(),
    overall_status: overall,
    model: usedModel,
    wall_s: Math.round((Date.now() - t0) / 100) / 10,
    summary_markdown: summaryMarkdown,
    ...(llmError ? { llm_error: llmError } : {}),
    snapshot: opts.snapshot,
  };
}

export async function runManchego(opts: {
  workDir: string;
  ollamaHost?: string;
  modelName?: string;
  noLlm?: boolean;
  localHost?: string;
  nutUps?: string;
  now?: Date;
}): Promise<{ brief: ManchegoOpsBrief; outPath: string }> {
  const snapshot = await collectClusterSnapshot({
    ...(opts.localHost ? { localHost: opts.localHost } : {}),
    ...(opts.nutUps !== undefined ? { nutUps: opts.nutUps } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const modelName = opts.modelName ?? process.env.MANCHEGO_MODEL ?? "gemma4:e2b-lab16k";
  const ollamaHost = opts.ollamaHost ?? process.env.MANCHEGO_OLLAMA_HOST ?? "http://127.0.0.1:11434";
  const model = opts.noLlm ? undefined : ollamaModel({ host: ollamaHost, model: modelName });

  const brief = await generateManchegoBrief({
    snapshot,
    ...(model ? { model, modelName } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });

  const date = brief.generated_at.slice(0, 10);
  const outPath = join(opts.workDir, "scratch", "ops", `${date}.json`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(brief, null, 2)}\n`, "utf8");
  return { brief, outPath };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const ROOT = fileURLToPath(new URL("../..", import.meta.url));
  const { values } = parseArgs({
    options: {
      "work-dir": { type: "string" },
      model: { type: "string" },
      "ollama-host": { type: "string" },
      "no-llm": { type: "boolean", default: false },
    },
  });
  const workDir = values["work-dir"] ?? process.env.OBSERVATORY_DIR ?? ROOT;
  runManchego({
    workDir,
    ...(values.model ? { modelName: values.model } : {}),
    ...(values["ollama-host"] ? { ollamaHost: values["ollama-host"] } : {}),
    noLlm: Boolean(values["no-llm"]),
  }).then(({ brief, outPath }) => {
    console.log(
      `manchego: status=${brief.overall_status} model=${brief.model ?? "deterministic"} wall=${brief.wall_s}s${brief.llm_error ? ` (fallback: ${brief.llm_error})` : ""}`,
    );
    console.log(brief.summary_markdown);
    console.log(`wrote ${relative(workDir, outPath)}`);
  });
}
