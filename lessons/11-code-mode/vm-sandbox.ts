// Isolated JavaScript execution for code-mode: comparing a naive in-process
// node:vm context against a hardened Worker + VM JSON-RPC isolate, plus cold
// worker creation vs. warm context reuse (and global/prototype bleed).
//
// Why a plain `node:vm` context with host functions is not a sandbox:
//   Any host function or object handed into `vm.createContext({ tools })`
//   carries `.constructor.constructor`, which is the host realm's `Function`
//   constructor. `tools.fn.constructor.constructor("return process")().env`
//   walks straight out of the VM into the host process.
//
// How `createHardenedSandbox` hardens execution using built-in Node 26 modules:
//   1. Runs inside a `node:worker_threads` Worker launched with `env: {}` (zero
//      host environment variables) and V8 heap `resourceLimits`.
//   2. Validates `code` syntactically as an `AsyncFunction` body (blocking
//      `})()` wrapper breakouts), builds the `tools` Proxy *inside* the VM
//      realm (`BOOTSTRAP_SCRIPT`), wraps raw IPC dispatch in a VM-realm
//      `try/catch` (never leaking Worker-realm `Error` instances), and settles
//      guest Promises inside the VM realm via `SafePromise` + `SafeJSON` so the
//      Worker never `await`s a guest thenable.
//   3. All tool calls cross a JSON-only message boundary (`{ rpcId, name, wireArgs }`),
//      counted against a per-run `maxCalls` fuel cap and `maxOutputBytes` cap.
//   4. Main thread enforces a hard wall-clock `timeoutMs` via `worker.terminate()`,
//      so synchronous `while (true) {}` or catastrophic regex backtracking
//      terminates cleanly without hanging the harness event loop.
//   Scope caveat: `Worker` (`env: {}`) + `node:vm` isolates `process.env` and
//   bounds CPU/heap for LLM glue scripts; hostile untrusted code still requires
//   a Wasm VM (`djs`) or OS/micro-VM sandbox (`bwrap`/`gondolin`) because a Node
//   Worker shares the host OS kernel/filesystem unless OS-confined.
import { createContext, Script } from "node:vm";
import { Worker } from "node:worker_threads";

export type ToolHandler = (name: string, args: Record<string, unknown>) => Promise<unknown> | unknown;

export type SandboxRunResult = {
  ok: boolean;
  output: string;
  logs: string[];
  calls: number;
  wallMs: number;
  slowEvalSeconds: number;
  timedOut: boolean;
  error?: string;
};

export type SandboxOptions = {
  timeoutMs?: number;
  maxCalls?: number;
  maxOutputBytes?: number;
  /** Threshold above which wall time is counted into slowEvalSeconds (`open-swe` style). */
  slowThresholdMs?: number;
  /** Mode for warm-context experiments in 11b: "fresh-frozen" (default) or "shared-mutable". */
  contextMode?: "fresh-frozen" | "shared-mutable";
};

function capBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const sliced = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
  return `${sliced}\n...[truncated at ${maxBytes} bytes]`;
}

function formatValue(val: unknown): string {
  if (typeof val === "string") return val;
  if (val === undefined) return "undefined";
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

/**
 * Intentionally naive `node:vm` runner for 11b's security comparison: passes
 * host-realm `tools` functions directly into `vm.createContext`.
 * Demonstrates the classic `.constructor.constructor("return process")()` escape.
 */
export async function runNaiveVm(
  code: string,
  hostTools: Record<string, (args: Record<string, unknown>) => Promise<unknown> | unknown>,
  timeoutMs = 500,
): Promise<{ ok: boolean; output: string; error?: string }> {
  const logs: string[] = [];
  const ctx = createContext({
    tools: hostTools,
    console: { log: (...xs: unknown[]) => logs.push(xs.map(formatValue).join(" ")) },
  });
  try {
    const wrapped = `(async () => {\n${code}\n})()`;
    const result = await new Script(wrapped).runInContext(ctx, { timeout: timeoutMs });
    const text = [...logs, ...(result === undefined ? [] : [formatValue(result)])].join("\n");
    return { ok: true, output: text };
  } catch (err) {
    return { ok: false, output: logs.join("\n"), error: (err as Error).message };
  }
}

// Worker source run via `new Worker(WORKER_SOURCE, { eval: true, env: {} })`.
// Plain JS string so no loader flags or external temp files are needed.
const WORKER_SOURCE = `
"use strict";
const { parentPort } = require("node:worker_threads");
const vm = require("node:vm");
const HostAsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

// Bootstrap executed *inside* the VM realm.
// - __dispatch is hidden in an IIFE parameter and wrapped in try/catch so a
//   synchronous host/worker RangeError never leaks a Worker-realm Error instance.
// - executeGuest settles Promises inside the VM realm via SafePromise.resolve()
//   so the Worker never awaits a VM-realm thenable (blocking thenable escapes).
const BOOTSTRAP_SCRIPT = new vm.Script(\`(function(__dispatch, __freezeIntrinsics) {
  "use strict";
  const SafePromise = Promise;
  const SafePromiseResolve = SafePromise.resolve.bind(SafePromise);
  const SafePromiseThen = SafePromise.prototype.then;
  const SafeError = Error;
  const SafeObject = Object;
  const SafeJSON = JSON;
  const SafeJSONStringify = SafeJSON.stringify;
  const SafeJSONParse = SafeJSON.parse;
  const SafeString = String;
  const logs = [];
  const safeConsole = SafeObject.freeze({
    log: (...args) => {
      logs.push(args.map((x) => (typeof x === "string" ? x : SafeJSONStringify(x))).join(" "));
    },
    warn: (...args) => {
      logs.push(args.map((x) => (typeof x === "string" ? x : SafeJSONStringify(x))).join(" "));
    },
    error: (...args) => {
      logs.push(args.map((x) => (typeof x === "string" ? x : SafeJSONStringify(x))).join(" "));
    }
  });

  const toolsProxy = new Proxy(SafeObject.create(null), {
    get(_target, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      return function toolCall(args) {
        let wireArgs = "{}";
        if (args !== undefined) {
          wireArgs = SafeJSONStringify(args);
        }
        return new SafePromise((resolve, reject) => {
          try {
            __dispatch(
              SafeString(prop),
              wireArgs,
              (ok, payloadJson) => {
                if (ok) {
                  resolve(payloadJson === undefined ? undefined : SafeJSONParse(payloadJson));
                } else {
                  reject(new SafeError(SafeString(payloadJson)));
                }
              }
            );
          } catch (_hostErr) {
            reject(new SafeError("Host tool dispatch failed"));
          }
        });
      };
    },
    set() { return false; },
    defineProperty() { return false; }
  });

  globalThis.tools = toolsProxy;
  globalThis.console = safeConsole;

  if (__freezeIntrinsics) {
    SafeObject.freeze(SafeObject.prototype);
    SafeObject.freeze(Array.prototype);
    SafeObject.freeze(Function.prototype);
    SafeObject.freeze(SafePromise.prototype);
    SafeObject.freeze(String.prototype);
  }

  return {
    takeLogs: () => logs.splice(0, logs.length),
    executeGuest(guestFn, onSettled) {
      const started = SafePromiseThen.call(SafePromiseResolve(undefined), () => guestFn());
      SafePromiseThen.call(
        started,
        (val) => {
          try {
            let serialized;
            if (val === undefined) serialized = undefined;
            else if (typeof val === "string") serialized = val;
            else serialized = SafeJSONStringify(val, null, 2);
            onSettled(true, serialized, "");
          } catch (serErr) {
            let msg = "Result serialization error";
            try { msg = SafeString(serErr && serErr.message ? serErr.message : serErr); } catch {}
            onSettled(false, undefined, msg);
          }
        },
        (err) => {
          let msg = "Unknown execution error";
          try {
            msg = err && typeof err === "object" && "message" in err ? SafeString(err.message) : SafeString(err);
          } catch {}
          onSettled(false, undefined, msg);
        }
      );
    }
  };
})\`);

let sharedCtx = null;
let sharedHarness = null;
const pendingRpc = new Map();
let nextRpcId = 1;

function dispatchToMain(toolName, wireArgs, settle) {
  const rpcId = nextRpcId++;
  pendingRpc.set(rpcId, settle);
  parentPort.postMessage({ kind: "rpc_request", rpcId, name: String(toolName), wireArgs: String(wireArgs) });
}

function makeFreshContext(freezeIntrinsics) {
  const ctx = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false }
  });
  const initFn = BOOTSTRAP_SCRIPT.runInContext(ctx);
  const harness = initFn(dispatchToMain, freezeIntrinsics);
  return { ctx, harness };
}

parentPort.on("message", (msg) => {
  if (msg.kind === "rpc_response") {
    const settle = pendingRpc.get(msg.rpcId);
    if (settle) {
      pendingRpc.delete(msg.rpcId);
      settle(Boolean(msg.ok), msg.payload);
    }
    return;
  }

  if (msg.kind === "exec") {
    const { execId, code, contextMode } = msg;
    let target;
    if (contextMode === "shared-mutable") {
      if (!sharedCtx) {
        const created = makeFreshContext(false);
        sharedCtx = created.ctx;
        sharedHarness = created.harness;
      }
      target = { ctx: sharedCtx, harness: sharedHarness };
    } else {
      target = makeFreshContext(true);
    }

    try {
      // Parse-only check on the raw body so \`})()\` wrapper breakouts fail with
      // SyntaxError before wrapping as a VM-realm async function expression.
      new HostAsyncFunction(String(code));
      const fnScript = new vm.Script("(async function () {\\n" + code + "\\n})", { filename: "execute_code.js" });
      const guestFn = fnScript.runInContext(target.ctx);
      target.harness.executeGuest(guestFn, (ok, serialized, errMsg) => {
        const logs = target.harness.takeLogs();
        if (ok) {
          parentPort.postMessage({ kind: "exec_done", execId, ok: true, output: serialized, logs });
        } else {
          parentPort.postMessage({ kind: "exec_done", execId, ok: false, error: String(errMsg), logs });
        }
      });
    } catch (err) {
      const logs = target.harness.takeLogs();
      const message = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
      parentPort.postMessage({ kind: "exec_done", execId, ok: false, error: message, logs });
    }
  }
});
`;

export type CodeSandbox = {
  run: (code: string, onTool: ToolHandler, opts?: SandboxOptions) => Promise<SandboxRunResult>;
  close: () => Promise<void>;
};

/**
 * Reusable hardened Worker sandbox. Keeps a warm Worker thread ready (avoiding
 * ~11ms Worker boot per call) while isolating each run in a fresh frozen-
 * intrinsic VM context by default, and automatically terminates & respawns the
 * Worker if a script hits `timeoutMs`.
 */
export function createHardenedSandbox(workerOpts: { maxOldGenerationSizeMb?: number } = {}): CodeSandbox {
  let worker: Worker | null = null;
  let execSeq = 0;

  const ensureWorker = (): Worker => {
    if (!worker) {
      worker = new Worker(WORKER_SOURCE, {
        eval: true,
        env: {}, // Critical: never inherit process.env secrets into the Worker
        resourceLimits: {
          maxOldGenerationSizeMb: workerOpts.maxOldGenerationSizeMb ?? 64,
          maxYoungGenerationSizeMb: 16,
        },
      });
    }
    return worker;
  };

  const killWorker = async () => {
    if (worker) {
      const w = worker;
      worker = null;
      await w.terminate();
    }
  };

  return {
    async run(code, onTool, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? 3_000;
      const maxCalls = opts.maxCalls ?? 50;
      const maxOutputBytes = opts.maxOutputBytes ?? 8_192;
      const slowThresholdMs = opts.slowThresholdMs ?? 1_000;
      const contextMode = opts.contextMode ?? "fresh-frozen";

      const started = performance.now();
      const w = ensureWorker();
      const execId = ++execSeq;
      let calls = 0;

      return new Promise<SandboxRunResult>((resolve) => {
        let settled = false;
        const finish = (res: Omit<SandboxRunResult, "wallMs" | "slowEvalSeconds">) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          w.off("message", onMessage);
          w.off("error", onError);
          w.off("exit", onExit);
          const wallMs = Math.max(0.01, performance.now() - started);
          const slowEvalSeconds = wallMs >= slowThresholdMs ? wallMs / 1000 : 0;
          resolve({ ...res, wallMs, slowEvalSeconds });
        };

        const timer = setTimeout(() => {
          w.off("exit", onExit);
          w.off("error", onError);
          w.off("message", onMessage);
          void killWorker().finally(() => {
            finish({
              ok: false,
              output: "",
              logs: [],
              calls,
              timedOut: true,
              error: `Execution timed out after ${timeoutMs}ms (worker terminated). Narrow the loop or paginate fewer items.`,
            });
          });
        }, timeoutMs);

        const onError = (err: Error) => {
          void killWorker().finally(() => {
            finish({
              ok: false,
              output: "",
              logs: [],
              calls,
              timedOut: false,
              error: `Worker runtime error: ${err.message}`,
            });
          });
        };

        const onExit = (exitCode: number) => {
          if (!settled) {
            worker = null;
            finish({
              ok: false,
              output: "",
              logs: [],
              calls,
              timedOut: false,
              error: `Worker exited unexpectedly with code ${exitCode} (likely V8 memory limit exceeded).`,
            });
          }
        };

        const onMessage = async (msg: Record<string, unknown>) => {
          if (msg.kind === "rpc_request") {
            const rpcId = Number(msg.rpcId);
            const name = String(msg.name ?? "");
            calls++;
            if (calls > maxCalls) {
              w.postMessage({
                kind: "rpc_response",
                rpcId,
                ok: false,
                payload: `Fuel budget exceeded: script made ${calls} tool calls (max ${maxCalls}). Batch or narrow your loop.`,
              });
              return;
            }
            try {
              const parsedArgs = JSON.parse(String(msg.wireArgs ?? "{}")) as Record<string, unknown>;
              const value = await onTool(name, parsedArgs);
              const payload = value === undefined ? undefined : JSON.stringify(value);
              if (!settled) w.postMessage({ kind: "rpc_response", rpcId, ok: true, payload });
            } catch (err) {
              if (!settled) {
                w.postMessage({
                  kind: "rpc_response",
                  rpcId,
                  ok: false,
                  payload: (err as Error).message,
                });
              }
            }
            return;
          }

          if (msg.kind === "exec_done" && msg.execId === execId) {
            const logs = Array.isArray(msg.logs) ? (msg.logs as string[]) : [];
            if (msg.ok) {
              const parts = [...logs];
              if (msg.output !== undefined) parts.push(String(msg.output));
              const combined = capBytes(parts.join("\n") || "(completed with undefined return; use `return ...` or `console.log(...)`)", maxOutputBytes);
              finish({ ok: true, output: combined, logs, calls, timedOut: false });
            } else {
              const errText = String(msg.error ?? "Unknown execution error");
              const combined = capBytes([...logs, `Error: ${errText}`].join("\n"), maxOutputBytes);
              finish({ ok: false, output: combined, logs, calls, timedOut: false, error: errText });
            }
          }
        };

        w.on("message", onMessage);
        w.on("error", onError);
        w.on("exit", onExit);
        w.postMessage({ kind: "exec", execId, code, contextMode });
      });
    },
    close: killWorker,
  };
}

/** Cold one-shot helper: creates a fresh Worker, runs once, and terminates it. */
export async function runColdIsolatedCode(
  code: string,
  onTool: ToolHandler,
  opts: SandboxOptions = {},
): Promise<SandboxRunResult> {
  const sb = createHardenedSandbox();
  try {
    return await sb.run(code, onTool, opts);
  } finally {
    await sb.close();
  }
}
