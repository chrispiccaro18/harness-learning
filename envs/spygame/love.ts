// Node client for the live rendered LÖVE spygame bridge (Surfaces B & C).
//
// Starts an ephemeral localhost TCP server (`127.0.0.1:0`), spawns
// `love game --bridge <love_bridge.lua>` with `SPYGAME_BRIDGE_PORT=<port>`,
// and speaks the exact same JSONL protocol as `HeadlessSpygameBridge`.
//
// Accepts a custom `command` / `args` override so offline unit tests can
// exercise real TCP framing, connection handshake, timeouts, and shutdown
// without launching LÖVE.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import { DEFAULT_SPYGAME_DIR } from "./headless.ts";
import {
  type BridgeRequest,
  type BridgeResponse,
  formatRequestLine,
  type GameAction,
  type KeyframeCaptureOptions,
  parseResponseLine,
  type SpygameBridge,
  type StartOptions,
} from "./protocol.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LOVE_BRIDGE_SCRIPT = resolve(THIS_DIR, "love_bridge.lua");

export type LoveBridgeOptions = {
  /** Path to the spygame repo (defaults to `SPYGAME_DIR` or `~/projects/love/spygame`). */
  spygameDir?: string;
  /** Override executable (default: `love`). */
  command?: string;
  /** Override args (default: `["game", "--bridge", DEFAULT_LOVE_BRIDGE_SCRIPT]`). */
  args?: string[];
  /** Override working directory (default: `spygameDir`). */
  cwd?: string;
  /** Optional window size overrides (`PATHHACK_WIDTH` / `PATHHACK_HEIGHT`). */
  width?: number;
  height?: number;
  /** Per-request timeout in ms (default: 45_000). */
  timeoutMs?: number;
  /** Connection handshake timeout in ms (default: 15_000). */
  connectTimeoutMs?: number;
  /**
   * Wrap `love` in `xvfb-run -a` with software OpenGL (`LIBGL_ALWAYS_SOFTWARE=1`)
   * and dummy audio (`SDL_AUDIODRIVER=dummy`). Defaults to auto-detecting headless
   * Linux (`!DISPLAY` or `SPYGAME_XVFB=1`) when no custom `command` is provided.
   */
  xvfb?: boolean;
};

export type ResolvedLoveSpawn = {
  command: string;
  args: string[];
  envOverlay: Record<string, string>;
  usesXvfb: boolean;
};

/** Resolve the executable, argv, and env overlay for launching LÖVE (with optional `xvfb-run` wrapping). */
export function resolveLoveSpawn(
  opts: Pick<LoveBridgeOptions, "command" | "args" | "width" | "height" | "xvfb"> = {},
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedLoveSpawn {
  const baseCommand = opts.command ?? env.SPYGAME_LOVE_BIN ?? "love";
  const baseArgs = opts.args ?? ["game", "--bridge", DEFAULT_LOVE_BRIDGE_SCRIPT];
  const explicitXvfb = opts.xvfb;
  const autoXvfb =
    explicitXvfb === undefined &&
    !opts.command &&
    platform === "linux" &&
    (env.SPYGAME_XVFB === "1" || !env.DISPLAY);
  const usesXvfb = explicitXvfb === true || autoXvfb;

  if (!usesXvfb) {
    return { command: baseCommand, args: baseArgs, envOverlay: {}, usesXvfb: false };
  }

  const w = opts.width ?? 1280;
  const h = opts.height ?? 800;
  return {
    command: "xvfb-run",
    args: ["-a", "-s", `-screen 0 ${w}x${h}x24`, baseCommand, ...baseArgs],
    envOverlay: {
      LIBGL_ALWAYS_SOFTWARE: env.LIBGL_ALWAYS_SOFTWARE ?? "1",
      SDL_AUDIODRIVER: env.SDL_AUDIODRIVER ?? "dummy",
    },
    usesXvfb: true,
  };
}

type Pending = {
  resolve: (res: BridgeResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class LoveSpygameBridge implements SpygameBridge {
  readonly surface = "love" as const;
  private server: Server;
  private socket: Socket | null = null;
  private rl: Interface | null = null;
  private child: ChildProcessWithoutNullStreams | null = null;
  private readyPromise: Promise<void>;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private logs: string[] = [];
  private closed = false;
  private timeoutMs: number;
  private usesXvfb: boolean;

  constructor(opts: LoveBridgeOptions = {}) {
    const spygameDir = opts.spygameDir ?? DEFAULT_SPYGAME_DIR;
    const resolved = resolveLoveSpawn(opts);
    const command = resolved.command;
    const args = resolved.args;
    const cwd = opts.cwd ?? spygameDir;
    this.timeoutMs = opts.timeoutMs ?? 45_000;
    this.usesXvfb = resolved.usesXvfb;
    const connectTimeoutMs = opts.connectTimeoutMs ?? 15_000;

    this.server = createServer();

    this.readyPromise = new Promise<void>((resolveReady, rejectReady) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        if (err) rejectReady(err);
        else resolveReady();
      };

      const connectTimer = setTimeout(() => {
        done(new Error(`LÖVE bridge did not connect within ${connectTimeoutMs}ms${this.logTail()}`));
      }, connectTimeoutMs);

      this.server.once("connection", (sock) => {
        this.socket = sock;
        this.rl = createInterface({ input: sock, crlfDelay: Infinity });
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
        sock.on("close", () => {
          if (!this.closed) {
            this.failAll(new Error(`LÖVE bridge socket closed unexpectedly${this.logTail()}`));
          }
        });
        done();
      });

      this.server.once("error", (err) => done(new Error(`LÖVE bridge server error: ${err.message}`)));

      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          done(new Error("Failed to bind ephemeral TCP port for LÖVE bridge"));
          return;
        }
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          ...resolved.envOverlay,
          SPYGAME_BRIDGE_PORT: String(addr.port),
        };
        if (opts.width) env.PATHHACK_WIDTH = String(opts.width);
        if (opts.height) env.PATHHACK_HEIGHT = String(opts.height);

        const child = spawn(command, args, {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: resolved.usesXvfb,
        });
        this.child = child;
        const capture = (chunk: Buffer) => {
          this.logs.push(chunk.toString("utf8"));
          if (this.logs.length > 150) this.logs.shift();
        };
        child.stdout.on("data", capture);
        child.stderr.on("data", capture);
        child.on("error", (err) => {
          const wrapped = new Error(`LÖVE bridge process error: ${err.message}${this.logTail()}`);
          done(wrapped);
          this.failAll(wrapped);
        });
        child.on("exit", (code, signal) => {
          if (!this.closed) {
            const wrapped = new Error(
              `LÖVE bridge exited unexpectedly (code=${code}, signal=${signal})${this.logTail()}`,
            );
            done(wrapped);
            this.failAll(wrapped);
          }
        });
      });
    });
  }

  /** Recent stdout/stderr output captured from the LÖVE process. */
  output(): string {
    return this.logs.join("");
  }

  private logTail(): string {
    const text = this.output().trim();
    if (!text) return "";
    return `\n--- LÖVE output ---\n${text.slice(-800)}`;
  }

  private failAll(err: Error): void {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      this.pending.delete(id);
      waiter.reject(err);
    }
  }

  private async send(req: BridgeRequest): Promise<BridgeResponse> {
    if (this.closed) {
      throw new Error("LoveSpygameBridge is closed");
    }
    await this.readyPromise;
    if (!this.socket || this.socket.destroyed) {
      throw new Error(`LÖVE bridge socket is not connected${this.logTail()}`);
    }
    const sock = this.socket;
    return new Promise<BridgeResponse>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(req.id);
        rejectPromise(
          new Error(`LÖVE bridge timed out after ${this.timeoutMs}ms on op '${req.op}'${this.logTail()}`),
        );
      }, this.timeoutMs);

      this.pending.set(req.id, { resolve: resolvePromise, reject: rejectPromise, timer });
      sock.write(`${formatRequestLine(req)}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(req.id);
          rejectPromise(new Error(`Failed to write to LÖVE bridge socket: ${err.message}`));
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

  act(action: GameAction, opts?: { capture?: KeyframeCaptureOptions }): Promise<BridgeResponse> {
    return this.send({ id: this.nextId++, op: "act", action, capture: opts?.capture });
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
    this.failAll(new Error("LoveSpygameBridge closed"));
    this.rl?.close();
    this.socket?.destroy();
    this.server.close();
    const child = this.child;
    if (child && child.exitCode === null && !child.killed) {
      // Give `xvfb-run` a brief window to finish its own cleanup trap (stopping Xvfb & removing Xauthority).
      await new Promise<void>((resolveWait) => {
        if (child.exitCode !== null) {
          resolveWait();
          return;
        }
        const timer = setTimeout(() => {
          child.off("exit", onExit);
          resolveWait();
        }, 2_000);
        const onExit = () => {
          clearTimeout(timer);
          resolveWait();
        };
        child.once("exit", onExit);
      });
      if (child.exitCode === null && !child.killed) {
        if (this.usesXvfb && child.pid) {
          try {
            process.kill(-child.pid, "SIGTERM");
          } catch {
            child.kill("SIGTERM");
          }
        } else {
          child.kill("SIGTERM");
        }
      }
    }
  }
}
