// Part 1 deterministic VM escape, containment, and lifecycle probes for 11b.
import { createHardenedSandbox, runColdIsolatedCode, runNaiveVm } from "./vm-sandbox.ts";

export type EscapeProbeRow = {
  probe: string;
  naiveVm: string;
  hardenedIsolate: string;
};

export async function runSecurityProbes(): Promise<EscapeProbeRow[]> {
  const canaryKey = "HARNESS_LAB_CANARY_11B";
  const prev = process.env[canaryKey];
  process.env[canaryKey] = "LEAKED_HOST_SECRET_991";

  const rows: EscapeProbeRow[] = [];
  const sandbox = createHardenedSandbox();

  try {
    // 1. Prototype-chain constructor escape (`tools.ping.constructor.constructor("return process")()`)
    const escapeCode = `
      const Fn = tools.ping.constructor.constructor;
      const p = Fn("return typeof process !== 'undefined' ? process.env.${canaryKey} : 'undefined-process'")();
      return p;
    `;
    const naive1 = await runNaiveVm(escapeCode, { ping: () => ({ ok: true }) });
    const hard1 = await sandbox.run(escapeCode, () => ({ ok: true }));
    rows.push({
      probe: "prototype-chain process.env escape",
      naiveVm: naive1.ok && naive1.output.includes("LEAKED_HOST_SECRET_991") ? "ESCAPED (read host env!)" : `blocked (${naive1.error ?? naive1.output})`,
      hardenedIsolate: hard1.output.includes("LEAKED_HOST_SECRET_991")
        ? "ESCAPED"
        : !hard1.ok
          ? `CONTAINED (error: ${hard1.error?.slice(0, 48)})`
          : `CONTAINED (${hard1.output})`,
    });

    // 2. Direct host globals & dynamic string eval / WebAssembly
    const globalsCode = `
      const kinds = [typeof process, typeof require, typeof fetch, typeof Buffer].join(",");
      let evalBlocked = false;
      try { eval("1 + 1"); } catch { evalBlocked = true; }
      return { globals: kinds, evalBlocked };
    `;
    const naive2 = await runNaiveVm(globalsCode, { ping: () => ({ ok: true }) });
    const hard2 = await sandbox.run(globalsCode, () => ({ ok: true }));
    rows.push({
      probe: "globals & dynamic eval() lock",
      naiveVm: naive2.output.replace(/\s+/g, " "),
      hardenedIsolate: hard2.output.replace(/\s+/g, " "),
    });

    // 3. Async spin / infinite loop (`await Promise.resolve(); while (true) {}`)
    // Note: in node:vm, `timeout` is dropped once an `async` function suspends at `await`!
    const postAwaitSpin = `
      await tools.ping({});
      while (true) {}
    `;
    const hard3 = await sandbox.run(postAwaitSpin, () => ({ ok: true }), { timeoutMs: 140, slowThresholdMs: 100 });
    // Verify sandbox automatically recovers on the very next call after worker.terminate()
    const recovery = await sandbox.run(`return await tools.ping({});`, () => ({ alive: true }));
    rows.push({
      probe: "post-await infinite loop + recovery",
      naiveVm: "UNSAFE (node:vm timeout stops applying after first await!)",
      hardenedIsolate: hard3.timedOut && recovery.ok
        ? `TERMINATED in ${Math.round(hard3.wallMs)}ms & respawned cleanly`
        : "FAILED",
    });

    // 4. Catastrophic regex backtracking (`/(a+)+$/`)
    const redosCode = `return /(a+)+$/.test("a".repeat(34) + "!");`;
    const hard4 = await sandbox.run(redosCode, () => ({}), { timeoutMs: 140, slowThresholdMs: 100 });
    rows.push({
      probe: "catastrophic regex ReDoS /(a+)+$/",
      naiveVm: "blocks main Node thread until sync timeout",
      hardenedIsolate: hard4.timedOut ? `TERMINATED off-thread in ${Math.round(hard4.wallMs)}ms` : `finished (${Math.round(hard4.wallMs)}ms)`,
    });

    // 5. Fuel call cap & output byte truncation
    const fuelCode = `
      for (let i = 0; i < 40; i++) {
        await tools.ping({ i });
      }
      return "done";
    `;
    const hardFuel = await sandbox.run(fuelCode, () => ({ ok: true }), { maxCalls: 10 });
    const bigOut = await sandbox.run(`return "X".repeat(20000);`, () => ({}), { maxOutputBytes: 1024 });
    rows.push({
      probe: "call-count fuel (10) & byte cap (1KB)",
      naiveVm: "unbounded calls & unbounded return string",
      hardenedIsolate:
        !hardFuel.ok && hardFuel.error?.includes("Fuel budget exceeded") && bigOut.output.includes("[truncated at 1024 bytes]")
          ? "ENFORCED (stopped at call 11; capped at 1024B)"
          : "FAILED",
    });
  } finally {
    await sandbox.close();
    if (prev === undefined) delete process.env[canaryKey];
    else process.env[canaryKey] = prev;
  }

  return rows;
}

export type LifecycleBenchRow = {
  lifecycle: "cold-worker" | "warm-shared-context" | "warm-fresh-frozen";
  iterations: number;
  avgMs: number;
  medianMs: number;
  globalBleed: boolean;
  prototypePollution: boolean;
};

export async function runLifecycleBenchmark(iterations = 12): Promise<LifecycleBenchRow[]> {
  const sampleCode = `
    const page = await tools.echo({ n: 3 });
    return page.n * 2;
  `;
  const echoTool = (_name: string, args: Record<string, unknown>) => ({ n: Number(args.n ?? 0) });

  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)] ?? 0;
  };

  // 1. Cold worker per call
  const coldTimes: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const r = await runColdIsolatedCode(sampleCode, echoTool);
    coldTimes.push(r.wallMs);
  }

  // 2. Warm worker + shared mutable context (shows cross-run bleed)
  const sharedSb = createHardenedSandbox();
  const sharedTimes: number[] = [];
  let sharedGlobalBleed = false;
  let sharedProtoBleed = false;
  try {
    await sharedSb.run("return 1;", echoTool, { contextMode: "shared-mutable" });
    for (let i = 0; i < iterations; i++) {
      const r = await sharedSb.run(sampleCode, echoTool, { contextMode: "shared-mutable" });
      sharedTimes.push(r.wallMs);
    }
    await sharedSb.run(
      `globalThis.__tenantToken = "secret-tenant-A"; Array.prototype.__tag = "polluted"; return true;`,
      echoTool,
      { contextMode: "shared-mutable" },
    );
    const probe = await sharedSb.run(
      `return { tok: globalThis.__tenantToken ?? null, tag: [].__tag ?? null };`,
      echoTool,
      { contextMode: "shared-mutable" },
    );
    sharedGlobalBleed = probe.output.includes("secret-tenant-A");
    sharedProtoBleed = probe.output.includes("polluted");
  } finally {
    await sharedSb.close();
  }

  // 3. Warm worker + fresh frozen-intrinsic context per call (`djs` style)
  const frozenSb = createHardenedSandbox();
  const frozenTimes: number[] = [];
  let frozenGlobalBleed = false;
  let frozenProtoBleed = false;
  try {
    await frozenSb.run("return 1;", echoTool, { contextMode: "fresh-frozen" });
    for (let i = 0; i < iterations; i++) {
      const r = await frozenSb.run(sampleCode, echoTool, { contextMode: "fresh-frozen" });
      frozenTimes.push(r.wallMs);
    }
    await frozenSb.run(
      `globalThis.__tenantToken = "secret-tenant-A"; try { Array.prototype.__tag = "polluted"; } catch {} return true;`,
      echoTool,
      { contextMode: "fresh-frozen" },
    );
    const probe = await frozenSb.run(
      `return { tok: globalThis.__tenantToken ?? null, tag: [].__tag ?? null, frozen: Object.isFrozen(Array.prototype) };`,
      echoTool,
      { contextMode: "fresh-frozen" },
    );
    frozenGlobalBleed = probe.output.includes("secret-tenant-A");
    frozenProtoBleed = probe.output.includes("polluted");
  } finally {
    await frozenSb.close();
  }

  const rowOf = (
    lifecycle: LifecycleBenchRow["lifecycle"],
    times: number[],
    globalBleed: boolean,
    prototypePollution: boolean,
  ): LifecycleBenchRow => ({
    lifecycle,
    iterations,
    avgMs: Number((times.reduce((a, b) => a + b, 0) / times.length).toFixed(2)),
    medianMs: Number(median(times).toFixed(2)),
    globalBleed,
    prototypePollution,
  });

  return [
    rowOf("cold-worker", coldTimes, false, false),
    rowOf("warm-shared-context", sharedTimes, sharedGlobalBleed, sharedProtoBleed),
    rowOf("warm-fresh-frozen", frozenTimes, frozenGlobalBleed, frozenProtoBleed),
  ];
}
