// Mid-action keyframe selection, horizontal strip stitching, and deterministic
// motion-diff fallback for Surface C animation-visibility experiments.
//
// No SDK imports: pure Node + domain types.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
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

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

type DecodedPng = { width: number; height: number; rgb: Uint8Array };

/** Decode a non-interlaced 8-bit PNG (Gray, RGB, Indexed, Gray+A, or RGBA) to RGB composited over #111111. */
function decodePngRgb(buf: Buffer): DecodedPng {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) throw new Error("not a PNG");
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];

  for (let off = 8; off + 12 <= buf.length; ) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      if (bitDepth !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error(`unsupported PNG format (depth=${bitDepth}, interlace=${data[12]})`);
      }
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (width <= 0 || height <= 0 || idat.length === 0) throw new Error("incomplete PNG");

  const channels = colorType === 0 || colorType === 3 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (channels === 0) throw new Error(`unsupported PNG colorType ${colorType}`);
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length < height * (stride + 1)) throw new Error("truncated PNG scanlines");

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const row = y * stride;
    const prev = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x]!;
      const a = x >= channels ? recon[row + x - channels]! : 0;
      const b = y > 0 ? recon[prev + x]! : 0;
      const c = y > 0 && x >= channels ? recon[prev + x - channels]! : 0;
      const u =
        filter === 0 ? v :
        filter === 1 ? v + a :
        filter === 2 ? v + b :
        filter === 3 ? v + ((a + b) >>> 1) :
        filter === 4 ? v + paeth(a, b, c) :
        (() => { throw new Error(`unknown PNG filter ${filter}`); })();
      recon[row + x] = u & 0xff;
    }
  }

  const rgb = new Uint8Array(width * height * 3);
  const bg = 0x11;
  for (let i = 0, n = width * height; i < n; i++) {
    let r = bg;
    let g = bg;
    let b = bg;
    let a = 255;
    const p = i * channels;
    if (colorType === 0) {
      r = g = b = recon[p]!;
    } else if (colorType === 2) {
      r = recon[p]!;
      g = recon[p + 1]!;
      b = recon[p + 2]!;
    } else if (colorType === 3) {
      const idx = recon[p]!;
      if (palette && idx * 3 + 2 < palette.length) {
        r = palette[idx * 3]!;
        g = palette[idx * 3 + 1]!;
        b = palette[idx * 3 + 2]!;
      }
      if (trns && idx < trns.length) a = trns[idx]!;
    } else if (colorType === 4) {
      r = g = b = recon[p]!;
      a = recon[p + 1]!;
    } else if (colorType === 6) {
      r = recon[p]!;
      g = recon[p + 1]!;
      b = recon[p + 2]!;
      a = recon[p + 3]!;
    }
    const o = i * 3;
    if (a === 255) {
      rgb[o] = r;
      rgb[o + 1] = g;
      rgb[o + 2] = b;
    } else {
      rgb[o] = Math.round((r * a + bg * (255 - a)) / 255);
      rgb[o + 1] = Math.round((g * a + bg * (255 - a)) / 255);
      rgb[o + 2] = Math.round((b * a + bg * (255 - a)) / 255);
    }
  }
  return { width, height, rgb };
}

function encodePngRgb(width: number, height: number, rgb: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 2; // RGB
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    Buffer.from(rgb.buffer, rgb.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  return Buffer.concat([PNG_SIG, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

// Compact 5x7 bitmap glyphs for keyframe strip labels ("hover", "+18f", etc.).
const FONT_5X7: Record<string, readonly string[]> = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "e": ["00000", "00000", "01110", "10001", "11111", "10000", "01110"],
  "f": ["00110", "01000", "11100", "01000", "01000", "01000", "01000"],
  "h": ["10000", "10000", "10110", "11001", "10001", "10001", "10001"],
  "o": ["00000", "00000", "01110", "10001", "10001", "10001", "01110"],
  "r": ["00000", "00000", "10110", "11001", "10000", "10000", "10000"],
  "v": ["00000", "00000", "10001", "10001", "10001", "01010", "00100"],
};

function drawLabel(canvas: Uint8Array, cw: number, ch: number, text: string, cx: number, topY: number, scale: number): void {
  const s = text.toLowerCase();
  const charW = 6 * scale;
  const startX = Math.round(cx - (s.length * charW - scale) / 2);
  for (let i = 0; i < s.length; i++) {
    const glyph = FONT_5X7[s[i]!] ?? FONT_5X7[" "]!;
    for (let gy = 0; gy < 7; gy++) {
      const row = glyph[gy]!;
      for (let gx = 0; gx < 5; gx++) {
        if (row[gx] !== "1") continue;
        for (let sy = 0; sy < scale; sy++) {
          const py = topY + gy * scale + sy;
          if (py < 0 || py >= ch) continue;
          for (let sx = 0; sx < scale; sx++) {
            const px = startX + i * charW + gx * scale + sx;
            if (px < 0 || px >= cw) continue;
            const o = (py * cw + px) * 3;
            canvas[o] = 0xf0;
            canvas[o + 1] = 0xf0;
            canvas[o + 2] = 0xf0;
          }
        }
      }
    }
  }
}

/**
 * Stitch 1..N keyframes horizontally into a compact labeled strip PNG in pure
 * Node (no ImageMagick / external binary dependency). Returns `outPath` on
 * success, or `null` if stitching fails or no frames are provided.
 */
export function stitchKeyframeStrip(
  frames: KeyframeCapture[],
  outPath: string,
  opts: StripOptions = {},
): string | null {
  if (frames.length === 0) return null;
  const tileW = opts.tileWidth ?? 426;
  const tileH = opts.tileHeight ?? 266;
  const pad = 2;
  const fontScale = tileW >= 180 ? 2 : 1;
  const labelH = fontScale * 7 + 6;
  const cellW = tileW + pad * 2;
  const stripW = frames.length * cellW;
  const stripH = tileH + labelH + pad * 2;

  try {
    const decoded = frames.map((kf) => decodePngRgb(readFileSync(kf.path)));
    const canvas = new Uint8Array(stripW * stripH * 3);
    canvas.fill(0x11);

    for (let i = 0; i < decoded.length; i++) {
      const img = decoded[i]!;
      const scale = Math.min(tileW / img.width, tileH / img.height);
      const dw = Math.max(1, Math.round(img.width * scale));
      const dh = Math.max(1, Math.round(img.height * scale));
      const ox = i * cellW + pad + Math.floor((tileW - dw) / 2);
      const oy = pad + Math.floor((tileH - dh) / 2);

      for (let dy = 0; dy < dh; dy++) {
        const sy = Math.min(img.height - 1, Math.floor((dy * img.height) / dh));
        for (let dx = 0; dx < dw; dx++) {
          const sx = Math.min(img.width - 1, Math.floor((dx * img.width) / dw));
          const src = (sy * img.width + sx) * 3;
          const dst = ((oy + dy) * stripW + (ox + dx)) * 3;
          canvas[dst] = img.rgb[src]!;
          canvas[dst + 1] = img.rgb[src + 1]!;
          canvas[dst + 2] = img.rgb[src + 2]!;
        }
      }
      drawLabel(canvas, stripW, stripH, formatKeyframeLabel(frames[i]!), i * cellW + cellW / 2, pad + tileH + 3, fontScale);
    }

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, encodePngRgb(stripW, stripH, canvas));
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
