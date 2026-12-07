import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stitchKeyframeStrip } from "./keyframes.ts";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TINY_PNG_RED = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const TINY_PNG_GREEN = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

describe("stitchKeyframeStrip (pure Node)", () => {
  it("stitches valid PNG keyframes into a horizontal labeled strip without external binaries", () => {
    const dir = mkdtempSync(join(tmpdir(), "spygame-kf-"));
    try {
      const f1 = join(dir, "kf-hover.png");
      const f2 = join(dir, "kf-f18.png");
      const out = join(dir, "strip.png");
      writeFileSync(f1, TINY_PNG_RED);
      writeFileSync(f2, TINY_PNG_GREEN);

      const res = stitchKeyframeStrip(
        [
          { frame: 15, offset: 0, label: "hover", path: f1 },
          { frame: 33, offset: 18, label: "f18", path: f2 },
        ],
        out,
        { tileWidth: 40, tileHeight: 30 },
      );
      assert.equal(res, out);

      const buf = readFileSync(out);
      assert.ok(buf.subarray(0, 8).equals(PNG_SIG), "output must have a valid PNG signature");
      assert.equal(buf.toString("ascii", 12, 16), "IHDR");
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      assert.equal(width, 2 * (40 + 4)); // 2 tiles * (tileW + 2*pad)
      assert.equal(height, 30 + (1 * 7 + 6) + 4); // tileH + labelH(scale=1) + 2*pad

      // Output PNG can itself be re-stitched (verifies CRC, deflate, and scanline format).
      const out2 = join(dir, "strip2.png");
      assert.equal(
        stitchKeyframeStrip([{ frame: 1, offset: 0, label: "hover", path: out }], out2, { tileWidth: 80, tileHeight: 40 }),
        out2,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null on empty input or unreadable/invalid PNGs", () => {
    const dir = mkdtempSync(join(tmpdir(), "spygame-kf-err-"));
    try {
      const out = join(dir, "strip.png");
      assert.equal(stitchKeyframeStrip([], out), null);
      assert.equal(
        stitchKeyframeStrip([{ frame: 1, offset: 0, label: "hover", path: join(dir, "missing.png") }], out),
        null,
      );
      const bad = join(dir, "bad.png");
      writeFileSync(bad, "not a png");
      assert.equal(stitchKeyframeStrip([{ frame: 1, offset: 0, label: "hover", path: bad }], out), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
