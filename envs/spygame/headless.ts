// Node child-process client for the headless LuaJIT spygame bridge (Surface A).
//
// Spawns `bridge.lua` under PATH//HACK's cached LuaJIT binary and speaks
// line-delimited JSON over stdin/stdout. Also accepts a custom `command` +
// `args` override so offline unit tests can exercise real stdio framing,
// stderr isolation, timeouts, and shutdown without touching LÖVE or spygame.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  type BridgeRequest,
  type BridgeResponse,
  formatRequestLine,
  type GameAction,
  parseResponseLine,
  type SpygameBridge,
  type StartOptions,
} from "./protocol.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SPYGAME_DIR = process.env.SPYGAME_DIR ?? join(homedir(), "projects", "love", "spygame");
export const DEFAULT_BRIDGE_SCRIPT = resolve(THIS_DIR, "bridge.lua");

export type HeadlessBridgeOptions = {
  /** Path to the spygame repo (defaults to `SPYGAME_DIR` or `~/projects/love/spygame`). */
  spygameDir?: string;
  /** Override the executable (default: `<spygameDir>/.harness-lua/bin/luajit`). */
  command?: string;
  /** Override child args (default: `[bridge.lua]`). */
  args?: string[];
  /** Override working directory (default: `spygameDir`). */
  cwd?: string;
  /** Per-request timeout in ms (default: 30_000). */
  timeoutMs?: number;
};

type Pending = {
  resolve: (res: BridgeResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class HeadlessSpygameBridge implements SpygameBridge {
  readonly surface = "headless" as const;
  private child: ChildProcessWithoutNullStreams;
  private rl: Interface;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private stderrChunks: string[] = [];
  private closed = false;
  private timeoutMs: number;

  constructor(opts: HeadlessBridgeOptions = {}) {
    const spygameDir = opts.spygameDir ?? DEFAULT_SPYGAME_DIR;
    const command = opts.command ?? join(spygameDir, ".harness-lua", "bin", "luajit");
    const args = opts.args ?? [DEFAULT_BRIDGE_SCRIPT];
    const cwd = opts.cwd ?? spygameDir;
    this.timeoutMs = opts.timeoutMs ?? 30_000;

    if (!opts.command && !existsSync(command)) {
      throw new Error(
        `Headless LuaJIT binary not found at ${command}. ` +
          `Run ./tools/harness_lua.sh inside ${spygameDir} or pass 'command' explicitly.`,
      );
    }

    this.child = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });

    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrChunks.push(chunk.toString("utf8"));
      if (this.stderrChunks.length > 100) this.stderrChunks.shift();
    });

    this.rl.on("line", (line: string) => {
      if (!line.trim()) return;
      let res: BridgeResponse;
      try {
        res = parseResponseLine(line);
      } catch (err) {
        this.failAll(err as Error);
        return;
      }
      const waiter = this.pending.get(res.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.pending.delete(res.id);
        waiter.resolve(res);
      }
    });

    this.child.on("error", (err) => {
      this.failAll(new Error(`spygame bridge process error: ${err.message}${this.stderrTail()}`));
    });

    this.child.on("exit", (code, signal) => {
      if (!this.closed) {
        this.failAll(
          new Error(`spygame bridge exited unexpectedly (code=${code}, signal=${signal})${this.stderrTail()}`),
        );
      }
    });
  }

  /** Recent stderr output captured from the bridge subprocess (diagnostics only). */
  stderr(): string {
    return this.stderrChunks.join("");
  }

  private stderrTail(): string {
    const text = this.stderr().trim();
    if (!text) return "";
    return `\n--- bridge stderr ---\n${text.slice(-800)}`;
  }

  private failAll(err: Error): void {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      this.pending.delete(id);
      waiter.reject(err);
    }
  }

  private send(req: BridgeRequest): Promise<BridgeResponse> {
    if (this.closed) {
      return Promise.reject(new Error("HeadlessSpygameBridge is closed"));
    }
    return new Promise<BridgeResponse>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(req.id);
        rejectPromise(new Error(`spygame bridge timed out after ${this.timeoutMs}ms on op '${req.op}'${this.stderrTail()}`));
      }, this.timeoutMs);

      this.pending.set(req.id, { resolve: resolvePromise, reject: rejectPromise, timer });
      this.child.stdin.write(`${formatRequestLine(req)}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(req.id);
          rejectPromise(new Error(`Failed to write to spygame bridge stdin: ${err.message}`));
        }
      });
    });
  }

  start(opts: StartOptions): Promise<BridgeResponse> {
    return this.send({ id: this.nextId++, op: "start", ...opts });
  }

  observe(opts?: { screenshot?: string }): Promise<BridgeResponse> {
    return this.send({ id: this.nextId++, op: "observe", screenshot: opts?.screenshot });
  }

  act(action: GameAction, _opts?: { capture?: unknown }): Promise<BridgeResponse> {
    return this.send({ id: this.nextId++, op: "act", action });
  }

  snapshot(): Promise<BridgeResponse> {
    return this.send({ id: this.nextId++, op: "snapshot" });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      await Promise.race([
        this.send({ id: this.nextId++, op: "quit" }),
        new Promise((r) => setTimeout(r, 1_500)),
      ]);
    } catch {
      // ignore errors during shutdown
    }
    this.closed = true;
    this.failAll(new Error("HeadlessSpygameBridge closed"));
    this.rl.close();
    this.child.stdin.end();
    if (this.child.exitCode === null && !this.child.killed) {
      this.child.kill("SIGTERM");
    }
  }
}
