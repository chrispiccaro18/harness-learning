// Mid-action keyframe selection, horizontal strip stitching, and deterministic
// motion-diff fallback for Surface C animation-visibility experiments.
//
// No SDK imports: pure Node + domain types.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TurnEvent } from "./events.ts";
import type { KeyframeCapture } from "./protocol.ts";

function hashFile(path: string): string | null {
  if (!existsSync(path)) return null;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function formatKeyframeLabel(kf: KeyframeCapture): string {
  if (kf.label === "hover" || kf.offset <= 0) return "hover";
  return `+${kf.offset}f`;
}

/**
 * Pick up to `maxFrames` (default 3) visually distinct mid-action keyframes:
 * - skips missing files
 * - removes consecutive byte-identical frames
 * - drops frames identical to `settledPath` (and optionally `beforePath` if nothing moved)
 * - evenly samples `[first, ..., last]` when more than `maxFrames` remain
 */
export function selectKeyframes(
  captures: KeyframeCapture[],
  opts?: { maxFrames?: number; settledPath?: string | null; beforePath?: string | null },
): KeyframeCapture[] {
  const maxFrames = opts?.maxFrames ?? 3;
  const settledHash = opts?.settledPath ? hashFile(opts.settledPath) : null;
  const beforeHash = opts?.beforePath ? hashFile(opts.beforePath) : null;

  const deduped: Array<{ kf: KeyframeCapture; hash: string }> = [];
  let prevHash: string | null = null;
  for (const kf of captures) {
    const h = hashFile(kf.path);
    if (!h) continue;
    if (h === prevHash) continue;
    deduped.push({ kf, hash: h });
    prevHash = h;
  }

  // Drop frames identical to the final settled screenshot (already shown at full res).
  const distinct = deduped.filter(({ hash }) => hash !== settledHash);

  // If every remaining frame is also identical to pre-action state (and before === settled),
  // there was no visible animation at all.
  const meaningful =
    beforeHash && beforeHash === settledHash
      ? distinct.filter(({ hash }) => hash !== beforeHash)
      : distinct;

  if (meaningful.length === 0) return [];
  if (meaningful.length <= maxFrames) return meaningful.map((x) => x.kf);

  const picked: KeyframeCapture[] = [];
  for (let i = 0; i < maxFrames; i++) {
    const idx = Math.round((i * (meaningful.length - 1)) / (maxFrames - 1));
    picked.push(meaningful[idx]!.kf);
  }
  return picked;
}

export type StripOptions = {
  tileWidth?: number;
  tileHeight?: number;
};

/**
 * Stitch 1..N keyframes horizontally into a compact labeled strip PNG using
 * ImageMagick `montage`. Returns `outPath` on success, or `null` if stitching
 * fails or no frames are provided.
 */
export function stitchKeyframeStrip(
  frames: KeyframeCapture[],
  outPath: string,
  opts: StripOptions = {},
): string | null {
  if (frames.length === 0) return null;
  const tileW = opts.tileWidth ?? 426;
  const tileH = opts.tileHeight ?? 266;
  mkdirSync(dirname(outPath), { recursive: true });

  const args: string[] = [
    "-background",
    "#111111",
    "-fill",
    "#f0f0f0",
    "-pointsize",
    "14",
  ];
  for (const kf of frames) {
    args.push("-label", formatKeyframeLabel(kf), kf.path);
  }
  args.push("-tile", `${frames.length}x1`, "-geometry", `${tileW}x${tileH}+2+2`, outPath);

  try {
    execFileSync("montage", args, { stdio: "pipe" });
    return existsSync(outPath) ? outPath : null;
  } catch {
    return null;
  }
}

/**
 * Deterministic $0 motion-cue fallback derived purely from observable pre/post
 * deltas and the engine's event timeline (never names hidden draw-pile internals).
 */
export function summarizeDeterministicMotion(event: TurnEvent): string {
  const pre = event.pre_state;
  const post = event.post_state;
  const parts: string[] = [];

  if (pre.screen !== post.screen) {
    parts.push(`screen transitioned ${pre.screen} -> ${post.screen}`);
  }

  const pf = pre.fight;
  const nf = post.fight;
  if (pf && nf) {
    if (nf.turn !== pf.turn) {
      parts.push(`turn advanced ${pf.turn} -> ${nf.turn}`);
    }
    if (nf.energy !== pf.energy) {
      parts.push(`energy ${pf.energy} -> ${nf.energy}`);
    }
    if (nf.hand.length !== pf.hand.length) {
      parts.push(`hand size ${pf.hand.length} -> ${nf.hand.length}`);
    }
    if (pf.progress_pool && nf.progress_pool && nf.progress_pool.count !== pf.progress_pool.count) {
      parts.push(`progress pool ${pf.progress_pool.count}/${pf.progress_pool.max} -> ${nf.progress_pool.count}/${nf.progress_pool.max}`);
    }
    if (pf.threat_pool && nf.threat_pool && nf.threat_pool.count !== pf.threat_pool.count) {
      parts.push(`threat pool ${pf.threat_pool.count}/${pf.threat_pool.max} -> ${nf.threat_pool.count}/${nf.threat_pool.max}`);
    }
    if (pf.hack && nf.hack && nf.hack.count !== pf.hack.count) {
      parts.push(`hack tracker ${pf.hack.count}/${pf.hack.max} -> ${nf.hack.count}/${nf.hack.max}`);
    }
    if (pf.security && nf.security && nf.security.count !== pf.security.count) {
      parts.push(`security tracker ${pf.security.count}/${pf.security.max} -> ${nf.security.count}/${nf.security.max}`);
    }
    if (nf.queue_depth !== pf.queue_depth) {
      parts.push(`queue count ${pf.queue_depth} -> ${nf.queue_depth}`);
    }
  }

  const tl = event.snapshot?.timeline ?? [];
  if (tl.some((line) => line.includes("present_refusal_bounce"))) {
    parts.unshift("card bounced back to hand");
  } else if (event.action.kind === "drag" && parts.length === 0) {
    parts.push("dragged item returned to its previous position (no board change)");
  }

  if (parts.length === 0) {
    return "No visible board state change during settle.";
  }
  return parts.join("; ") + ".";
}
