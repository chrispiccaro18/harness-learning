// 11b: Isolated JS execution — host escapes, fuel/timeouts, warm snapshots,
// and live model recovery inside `execute_code`.
//
// Part 1 (deterministic probes, 0 API calls; both sandboxes are in vm-sandbox.ts):
//   - Naive `node:vm` exposing host functions (`tools.fn.constructor.constructor("return process")().env`)
//     vs. Hardened Worker + VM JSON-RPC isolate (`env: {}`, VM-realm Proxy, `codeGeneration:
//     { strings: false, wasm: false }`, `worker.terminate()` wall timeout against `while (true) {}`
//     and catastrophic ReDoS, call-count fuel cap, and output byte cap).
//   - Startup vs. isolation benchmark (15 iterations each):
//       1) cold-worker         fresh Worker + VM context per call
//       2) warm-shared-context reused Worker + shared VM context (global & prototype bleed!)
//       3) warm-fresh-frozen   reused Worker + fresh frozen-intrinsic VM context (`djs` style)
//
// Part 2 (bounded live `claude-haiku-5-5` runs, `--runs 2`, recorded to `traces/raw/*11b*.jsonl`):
//   - `strict-pagination-trap`: `tickets_list_page` rejects `page_size > 15` and
//     non-numeric `page`, checking pagination compliance and tier aggregation.
//   - `json-as-text-trap`: MCP-style stringified JSON return payloads against
//     structured signatures (`open-swe`'s "JSON-as-text" trap), measuring error
//     recovery inside `execute_code`.
//   - `slow-upstream-eval`: injects 85ms/call latency on `tickets_get` with
//     `slowThresholdMs: 600` to measure sequential vs. `Promise.all` batching
//     and `slow_eval_seconds` telemetry (`open-swe` style).
//
//   ./run lessons/11-code-mode/b-vm-isolation.ts --runs 2
//   ./run lessons/11-code-mode/b-vm-isolation.ts --probes-only
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { client, MODEL, main } from "../../kit/anthropic/client.ts";
import { type Model, realModel, recording } from "../../kit/anthropic/fakes.ts";
import { newTraceFile } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { EXECUTE_CODE_SCHEMA, SEARCH_TOOLS_SCHEMA } from "./a-scale-delivery.ts";
import { createCatalog, searchCatalog } from "./catalog.ts";
import { createOpsWorld, lastAnswerLine, type OpsWorld } from "./ops-world.ts";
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
    // Warm up worker boot first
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

// ── Part 2: Bounded live code-mode scenarios ────────────────────────────────

export type LiveCodeScenario = "strict-pagination-trap" | "json-as-text-trap" | "slow-upstream-eval";

export const LIVE_CODE_SCENARIOS: LiveCodeScenario[] = [
  "strict-pagination-trap",
  "json-as-text-trap",
  "slow-upstream-eval",
];

export function expectedTierOpenBugs(world: OpsWorld): { Enterprise: number; Team: number; Starter: number } {
  const counts = { Enterprise: 0, Team: 0, Starter: 0 };
  for (const t of world.desk.tickets) {
    if (t.status === "open" && t.kind === "bug") {
      const acct = world.byCustomer.get(t.customer.toLowerCase());
      if (acct) counts[acct.tier]++;
    }
  }
  return counts;
}

export type LiveCodeRunResult = {
  scenario: LiveCodeScenario;
  run: number;
  ok: boolean;
  detail: string;
  turns: number;
  execCalls: number;
  sandboxErrors: number;
  recoveredFromError: boolean;
  slowEvalSeconds: number;
  usedParallelBatch: boolean;
  costUsd: number;
  wallMs: number;
  traceFile: string;
};

export async function runLiveCodeScenario(opts: {
  scenario: LiveCodeScenario;
  run: number;
  world?: OpsWorld;
  model?: Model;
  record?: boolean;
}): Promise<LiveCodeRunResult> {
  const { scenario, run, world = createOpsWorld(60, 4), model: base = realModel(client), record = true } = opts;
  const strictTrap = scenario === "strict-pagination-trap";
  const catalog = createCatalog({ strictTrap });
  const byName = new Map(catalog.map((c) => [c.tool.name, c]));

  const traceFile = record ? newTraceFile(`11b-${scenario}-r${run}`) : "";
  const model = traceFile
    ? recording(base, traceFile, { env: { kind: "11b-vm-isolation", scenario, run, model: MODEL } })
    : base;

  const expectedTiers = expectedTierOpenBugs(world);
  const expectedTimeouts = world.desk.tickets
    .filter((t) => t.status === "open" && t.kind === "bug" && /time(?:d|s)?\s*out/i.test(`${t.title}\n${t.body}`))
    .map((t) => t.id)
    .sort();

  const prompt =
    scenario === "strict-pagination-trap" || scenario === "json-as-text-trap"
      ? "Using `search_tools` and `execute_code`, count all `open` `bug` tickets across the entire 60-ticket desk grouped by the customer's SLA tier (`Enterprise`, `Team`, `Starter`).\n" +
        "Note: inspect what `tickets_list_page` requires and fix any runtime error if an argument or return payload shape surprises you.\n" +
        "End with one exact line: ANSWER: Enterprise=<int>; Team=<int>; Starter=<int>"
      : "Using `search_tools` and `execute_code`, inspect all `open` `bug` tickets across the 60-ticket desk by reading their full ticket bodies via `tickets_get` and find every open bug ticket whose body mentions a timeout (`timeout`, `timed out`, or `times out`).\n" +
        "End with one exact line: ANSWER: ids=<space-separated sorted IDs>; count=<int>";

  const sandbox = createHardenedSandbox();
  const started = performance.now();
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
  let turns = 0;
  let execCalls = 0;
  let sandboxErrors = 0;
  let slowEvalSeconds = 0;
  let usedParallelBatch = false;
  let costUsd = 0;
  let answer = "";

  try {
    for (let turn = 1; turn <= 10; turn++) {
      turns = turn;
      const response = await model({
        model: MODEL,
        max_tokens: 4096,
        system:
          "You have `search_tools` and `execute_code` over an isolated JavaScript sandbox. " +
          "Call `search_tools` first so you know exact `tools.<name>` names and parameter rules, then run JS in `execute_code`.",
        tools: [SEARCH_TOOLS_SCHEMA, EXECUTE_CODE_SCHEMA],
        messages: [...messages],
      });
      messages.push({ role: "assistant", content: response.content });
      costUsd += cost(response.usage, response.model) ?? 0;

      if (response.stop_reason !== "tool_use") {
        answer = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
        break;
      }

      const calls = response.content.filter(isToolUse);
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const call of calls) {
        const input = (call.input ?? {}) as Record<string, unknown>;
        if (call.name === "search_tools") {
          const hits = searchCatalog(catalog, String(input.query ?? ""), 8);
          results.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: hits.map((h) => `// ${h.tool.description}\n${h.signature}`).join("\n\n") || "No matches.",
          });
        } else if (call.name === "execute_code") {
          execCalls++;
          const code = String(input.code ?? "");
          if (/Promise\.all/.test(code)) usedParallelBatch = true;
          const res = await sandbox.run(
            code,
            async (name, args) => {
              const target = byName.get(name);
              if (!target) throw new Error(`Unknown tool tools.${name}`);
              if (scenario === "slow-upstream-eval" && name === "tickets_get") {
                await new Promise((r) => setTimeout(r, 85));
              }
              const val = target.run(args, world);
              // MCP text-block trap (`open-swe` "JSON-as-text"): tool returns serialized JSON string
              // instead of pre-parsed object while signature looks structured!
              return scenario === "json-as-text-trap" ? JSON.stringify(val) : val;
            },
            { timeoutMs: 8_000, maxCalls: 120, slowThresholdMs: 600 },
          );
          slowEvalSeconds += res.slowEvalSeconds;
          if (!res.ok) sandboxErrors++;
          results.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: res.output,
            ...(res.ok ? {} : { is_error: true }),
          });
        } else {
          results.push({ type: "tool_result", tool_use_id: call.id, content: `Unknown tool ${call.name}`, is_error: true });
        }
      }
      messages.push({ role: "user", content: results });
    }
  } finally {
    await sandbox.close();
  }

  const wallMs = Math.round(performance.now() - started);
  const line = lastAnswerLine(answer) ?? "";
  let ok = false;
  let detail = line || "(no ANSWER line)";
  if (scenario === "strict-pagination-trap" || scenario === "json-as-text-trap") {
    ok =
      new RegExp(`Enterprise\\s*=\\s*${expectedTiers.Enterprise}\\b`, "i").test(line) &&
      new RegExp(`Team\\s*=\\s*${expectedTiers.Team}\\b`, "i").test(line) &&
      new RegExp(`Starter\\s*=\\s*${expectedTiers.Starter}\\b`, "i").test(line);
    if (!ok) {
      detail = `got "${line}", expected "Enterprise=${expectedTiers.Enterprise}; Team=${expectedTiers.Team}; Starter=${expectedTiers.Starter}"`;
    }
  } else {
    const idsField = line.match(/ids\s*=\s*([^;]+)/i)?.[1] ?? line;
    const rawIds = idsField.match(/T-\d{4}/g) ?? [];
    const sortedInReply = rawIds.every((id, i) => i === 0 || rawIds[i - 1]!.localeCompare(id) <= 0);
    const uniq = [...new Set(rawIds)].sort();
    ok =
      sortedInReply &&
      uniq.length === expectedTimeouts.length &&
      expectedTimeouts.every((id, i) => uniq[i] === id) &&
      new RegExp(`count\\s*=\\s*${expectedTimeouts.length}\\b`, "i").test(line);
    if (!ok) {
      detail = `got "${line}", expected "ids=${expectedTimeouts.join(" ")}; count=${expectedTimeouts.length}"`;
    }
  }

  return {
    scenario,
    run,
    ok,
    detail,
    turns,
    execCalls,
    sandboxErrors,
    recoveredFromError: sandboxErrors > 0 && ok,
    slowEvalSeconds: Number(slowEvalSeconds.toFixed(2)),
    usedParallelBatch,
    costUsd,
    wallMs,
    traceFile,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        runs: { type: "string", default: "2" },
        scenarios: { type: "string", default: LIVE_CODE_SCENARIOS.join(",") },
        "probes-only": { type: "boolean", default: false },
      },
    });

    console.log(cyan("11b · Part 1A: Deterministic VM escape & containment probes"));
    const probes = await runSecurityProbes();
    table(
      probes.map((p) => ({
        probe: p.probe,
        "naive node:vm (host fns)": p.naiveVm,
        "hardened Worker + VM RPC": p.hardenedIsolate,
      })),
    );

    console.log(cyan("\n11b · Part 1B: Cold worker vs. warm shared context vs. warm fresh-frozen context (15 runs each)"));
    const bench = await runLifecycleBenchmark(15);
    table(
      bench.map((b) => ({
        lifecycle: b.lifecycle,
        runs: b.iterations,
        "avg ms": b.avgMs,
        "median ms": b.medianMs,
        "global bleed": b.globalBleed ? "YES (leaked!)" : "no",
        "prototype pollution": b.prototypePollution ? "YES (polluted!)" : "no (frozen)",
      })),
    );

    if (values["probes-only"]) return;

    const runs = Number(values.runs);
    const world = createOpsWorld(60, 4);
    const scenarios = values.scenarios.split(",") as LiveCodeScenario[];
    for (const s of scenarios) {
      if (!LIVE_CODE_SCENARIOS.includes(s)) {
        throw new Error(`Unknown scenario "${s}". Choose from: ${LIVE_CODE_SCENARIOS.join(", ")}`);
      }
    }
    console.log(cyan(`\n11b · Part 2: Live code-mode error recovery & slow_eval_seconds (${MODEL}, n=${runs}/scenario)`));

    const liveRows: LiveCodeRunResult[] = [];
    for (let r = 1; r <= runs; r++) {
      for (const scenario of scenarios) {
        console.log(dim(`── run ${r}/${runs} · ${scenario}`));
        const res = await runLiveCodeScenario({ scenario, run: r, world });
        liveRows.push(res);
        console.log(
          dim(
            `   ${res.ok ? "PASS" : "FAIL"} | turns=${res.turns} execs=${res.execCalls} errs=${res.sandboxErrors} ` +
              `parallel=${res.usedParallelBatch} slow_eval_s=${res.slowEvalSeconds} $${res.costUsd.toFixed(4)} ${res.wallMs}ms (${res.detail})`,
          ),
        );
      }
    }

    console.log(cyan("\nLive scenario summary"));
    table(
      scenarios.map((sc) => {
        const rs = liveRows.filter((x) => x.scenario === sc);
        const n = Math.max(1, rs.length);
        return {
          scenario: sc,
          passed: `${rs.filter((x) => x.ok).length}/${rs.length}`,
          "avg turns": (rs.reduce((a, x) => a + x.turns, 0) / n).toFixed(1),
          "avg exec_code": (rs.reduce((a, x) => a + x.execCalls, 0) / n).toFixed(1),
          "sandbox errs": rs.reduce((a, x) => a + x.sandboxErrors, 0),
          "Promise.all runs": `${rs.filter((x) => x.usedParallelBatch).length}/${rs.length}`,
          "avg slow_eval_s": (rs.reduce((a, x) => a + x.slowEvalSeconds, 0) / n).toFixed(2),
          "avg cost": `$${(rs.reduce((a, x) => a + x.costUsd, 0) / n).toFixed(4)}`,
          "avg ms": Math.round(rs.reduce((a, x) => a + x.wallMs, 0) / n),
        };
      }),
    );
  });
}
