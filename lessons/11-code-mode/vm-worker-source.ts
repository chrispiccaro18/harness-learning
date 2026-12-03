// The code the hardened sandbox's Worker runs (vm-sandbox.ts): a VM context per
// run with frozen intrinsics, string code generation off, and tool calls sent
// to the host over JSON-RPC. It's a string so the Worker needs no loader or
// temp file. Split out of vm-sandbox.ts in walls step 4e; the code is
// unchanged.

// Worker source run via `new Worker(WORKER_SOURCE, { eval: true, env: {} })`.
// Plain JS string so no loader flags or external temp files are needed.
export const WORKER_SOURCE = `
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
