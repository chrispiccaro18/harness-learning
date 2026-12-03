// 10a's three checkpoint shapes (a-persistence.ts): an append-only JSONL log
// replayed on resume, a full snapshot every turn (O(N²) bytes over a run), and
// deltas with a snapshot every K turns. Each store counts the bytes it writes
// and keeps on disk, for the benchmark. Moved out of runtime.ts in walls step
// 4b; the code is unchanged.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type Anthropic from "@anthropic-ai/sdk";

// ── 10a: Persistence shapes & tunable durability ────────────────────────────

export type PersistenceShape = "jsonl-replay" | "full-snapshots" | "delta-periodic";
export type DurabilityMode = "sync" | "async" | "exit";

export type LoadedCheckpoint = {
  step: number;
  messages: Anthropic.MessageParam[];
  coldResumeMs: number;
};

export type CheckpointStore = {
  readonly shape: PersistenceShape;
  writeStep: (
    step: number,
    allMessages: Anthropic.MessageParam[],
    deltaMessages: Anthropic.MessageParam[],
  ) => void;
  loadCold: () => LoadedCheckpoint;
  cumulativeBytesWritten: () => number;
  retainedBytesOnDisk: () => number;
  writeOps: () => number;
};

function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const name of readdirSync(dir)) {
    const st = statSync(join(dir, name));
    if (st.isFile()) total += st.size;
  }
  return total;
}

/**
 * 01-resume style append-only JSONL log: each step appends only the new
 * messages added on that turn. Storage grows O(N); cold resume parses every
 * line from step 0..N.
 */
export function createJsonlReplayStore(dir: string): CheckpointStore {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "replay.jsonl");
  let bytesWritten = 0;
  let ops = 0;

  return {
    shape: "jsonl-replay",
    writeStep(step, _allMessages, deltaMessages) {
      let chunk = "";
      for (const message of deltaMessages) {
        chunk += `${JSON.stringify({ step, message })}\n`;
      }
      const buf = Buffer.from(chunk, "utf8");
      appendFileSync(file, buf);
      bytesWritten += buf.byteLength;
      ops += 1;
    },
    loadCold() {
      const t0 = performance.now();
      if (!existsSync(file)) return { step: 0, messages: [], coldResumeMs: performance.now() - t0 };
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      const messages: Anthropic.MessageParam[] = [];
      let step = 0;
      for (const line of lines) {
        const parsed = JSON.parse(line) as { step: number; message: Anthropic.MessageParam };
        if (parsed.step > step) step = parsed.step;
        messages.push(parsed.message);
      }
      return { step, messages, coldResumeMs: performance.now() - t0 };
    },
    cumulativeBytesWritten: () => bytesWritten,
    retainedBytesOnDisk: () => dirBytes(dir),
    writeOps: () => ops,
  };
}

/**
 * Full per-step state snapshots (standard checkpointer without DeltaChannel):
 * writes the entire `messages` array at step `s` to `step-<s>.json` + pointer
 * `latest.json`. Cumulative bytes written and retained history grow O(N²);
 * cold resume reads only the single latest snapshot file.
 */
export function createFullSnapshotStore(dir: string): CheckpointStore {
  mkdirSync(dir, { recursive: true });
  const pointerFile = join(dir, "latest.json");
  let bytesWritten = 0;
  let ops = 0;

  return {
    shape: "full-snapshots",
    writeStep(step, allMessages) {
      const snapName = `step-${String(step).padStart(4, "0")}.json`;
      const snapBuf = Buffer.from(JSON.stringify({ step, messages: allMessages }), "utf8");
      writeFileSync(join(dir, snapName), snapBuf);
      const ptrBuf = Buffer.from(JSON.stringify({ step, file: snapName }), "utf8");
      writeFileSync(pointerFile, ptrBuf);
      bytesWritten += snapBuf.byteLength + ptrBuf.byteLength;
      ops += 1;
    },
    loadCold() {
      const t0 = performance.now();
      if (!existsSync(pointerFile)) return { step: 0, messages: [], coldResumeMs: performance.now() - t0 };
      const ptr = JSON.parse(readFileSync(pointerFile, "utf8")) as { step: number; file: string };
      const snap = JSON.parse(readFileSync(join(dir, ptr.file), "utf8")) as {
        step: number;
        messages: Anthropic.MessageParam[];
      };
      return { step: snap.step, messages: snap.messages, coldResumeMs: performance.now() - t0 };
    },
    cumulativeBytesWritten: () => bytesWritten,
    retainedBytesOnDisk: () => dirBytes(dir),
    writeOps: () => ops,
  };
}

/**
 * LangGraph `DeltaChannel`-inspired hybrid: appends per-step message deltas to
 * `deltas.jsonl` (recording byte offsets) and writes a compacted snapshot every
 * `snapshotEvery` steps. Storage avoids O(N²) per-turn snapshot bloat while
 * bounding cold-resume delta replay to `< snapshotEvery` steps via byte-offset seek.
 */
export function createDeltaPeriodicStore(dir: string, snapshotEvery = 20): CheckpointStore {
  mkdirSync(dir, { recursive: true });
  const deltaFile = join(dir, "deltas.jsonl");
  const snapPtrFile = join(dir, "latest-snapshot.json");
  let bytesWritten = 0;
  let deltaBytesOffset = existsSync(deltaFile) ? statSync(deltaFile).size : 0;
  let ops = 0;

  return {
    shape: "delta-periodic",
    writeStep(step, allMessages, deltaMessages) {
      const deltaLine = `${JSON.stringify({ step, delta: deltaMessages })}\n`;
      const deltaBuf = Buffer.from(deltaLine, "utf8");
      appendFileSync(deltaFile, deltaBuf);
      deltaBytesOffset += deltaBuf.byteLength;
      bytesWritten += deltaBuf.byteLength;
      ops += 1;

      if (step % snapshotEvery === 0) {
        const snapName = `snapshot-${String(step).padStart(4, "0")}.json`;
        const snapBuf = Buffer.from(JSON.stringify({ step, messages: allMessages }), "utf8");
        writeFileSync(join(dir, snapName), snapBuf);
        const ptrBuf = Buffer.from(
          JSON.stringify({ step, file: snapName, deltaOffset: deltaBytesOffset }),
          "utf8",
        );
        writeFileSync(snapPtrFile, ptrBuf);
        bytesWritten += snapBuf.byteLength + ptrBuf.byteLength;
      }
    },
    loadCold() {
      const t0 = performance.now();
      let baseStep = 0;
      let messages: Anthropic.MessageParam[] = [];
      let deltaOffset = 0;

      if (existsSync(snapPtrFile)) {
        const ptr = JSON.parse(readFileSync(snapPtrFile, "utf8")) as {
          step: number;
          file: string;
          deltaOffset: number;
        };
        const snap = JSON.parse(readFileSync(join(dir, ptr.file), "utf8")) as {
          step: number;
          messages: Anthropic.MessageParam[];
        };
        baseStep = snap.step;
        messages = snap.messages;
        deltaOffset = ptr.deltaOffset;
      }

      let maxStep = baseStep;
      if (existsSync(deltaFile)) {
        const raw = readFileSync(deltaFile);
        if (deltaOffset < raw.byteLength) {
          const tail = raw.subarray(deltaOffset).toString("utf8");
          for (const line of tail.split("\n").filter(Boolean)) {
            const entry = JSON.parse(line) as { step: number; delta: Anthropic.MessageParam[] };
            if (entry.step > baseStep) {
              messages.push(...entry.delta);
              if (entry.step > maxStep) maxStep = entry.step;
            }
          }
        }
      }
      return { step: maxStep, messages, coldResumeMs: performance.now() - t0 };
    },
    cumulativeBytesWritten: () => bytesWritten,
    retainedBytesOnDisk: () => dirBytes(dir),
    writeOps: () => ops,
  };
}
