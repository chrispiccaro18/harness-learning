// Tool count. Does a harness get worse as its tool list grows, and does
// loading the tools another way help?
//
// The sources (docs/sources.md) say tool selection degrades past 30–50 tools
// for Claude, and an 8B model failed at 46 tools a query it got right with
// 19. Anthropic's tool search loads only what a search finds, and reports
// better accuracy and far fewer tokens on its own large MCP evals.
//
// The arms (designs.ts, decoys.ts): the narrow tools plus 2, 12 or 37 plausible
// decoys, and three ways of loading the 40. Every arm, the control included,
// asks the API to cache the prompt, so the cost column is what a real
// harness would pay.
//
//   tools-3           the control: narrow, with caching on
//   tools-5/15/40     the decoys up front
//   tools-40-find     all 40 deferred, behind find_tools (hand-written, returns tool_reference blocks)
//   tools-40-bm25     all 40 deferred, behind the API's BM25 tool search
//   tools-40-masked   all 40 up front, with decoy calls rejected by the harness
//
// The 40-ticket dev set is saturated, so this can show harm and can't show
// much help. Beside the pass rates, each run's trace gives what the pass
// rate can't: the first request's size, the share of the prompt read from
// cache, the calls to decoys, and the searches.
//
//   ./run lessons/07-evals/h-tool-count.ts                         # every answerable dev case, 5 runs, all seven
//   ./run lessons/07-evals/h-tool-count.ts --arms tools-40,tools-40-find --cases timeouts-open --runs 10
//   ./run lessons/07-evals/h-tool-count.ts --from <sweep>          # an old sweep's traces, free
import { parseArgs } from "node:util";
import { main } from "../../kit/anthropic/client.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { loadAllCases, pickCases } from "./cases.ts";
import { armRows, compareArms } from "./compare.ts";
import { isDecoy } from "./decoys.ts";
import { DESIGNS } from "./designs.ts";
import { type Result, runSweep } from "./eval.ts";
import { groupBy } from "./report.ts";
import { mean, median } from "./stats.ts";
import { regrade, type TracedRun, tracedRuns } from "./traced.ts";

const ARMS = "tools-5,tools-15,tools-40,tools-40-find,tools-40-bm25,tools-40-masked";

main(async () => {
  const { values } = parseArgs({
    options: {
      control: { type: "string", default: "tools-3" },
      arms: { type: "string", default: ARMS },
      set: { type: "string", default: "desk" },
      split: { type: "string", default: "dev" },
      tags: { type: "string" },
      cases: { type: "string" },
      runs: { type: "string", default: "5" },
      parallel: { type: "string", default: "4" },
      from: { type: "string" },
      quiet: { type: "boolean", default: false },
    },
  });
  const control = values.control;
  const arms = values.arms.split(",");
  for (const d of [control, ...arms]) if (!DESIGNS[d]) throw new Error(`no design "${d}": try ${Object.keys(DESIGNS).join(", ")}`);
  const all = loadAllCases();

  let sweep = values.from;
  let results: Result[];
  if (sweep) {
    results = tracedRuns(undefined, sweep).flatMap((r) => regrade(r, all) ?? []);
    if (!results.length) throw new Error(`no eval traces for sweep "${sweep}"`);
  } else {
    // The decoys hold plausible facts (agents, SLA targets), so a case the desk can't answer might look answerable
    // with them. Those cases are left out: this measures choosing tools, not what the decoys know.
    const cases = pickCases(values).filter((c) => c.grade.kind !== "cannot");
    console.log(dim(`${cases.length} cases × ${[control, ...arms].join(", ")} × ${values.runs} runs, interleaved`));
    for (const d of [control, ...arms]) console.log(dim(`  ${d}: ${DESIGNS[d]?.about} (${DESIGNS[d]?.tools.length} tools)`));
    const ran = await runSweep({ cases, designs: [control, ...arms], runs: Number(values.runs), label: "tools", parallel: Number(values.parallel), quiet: values.quiet });
    sweep = ran.sweep;
    console.log(dim(`\nsweep ${sweep}`));
    results = ran.results;
  }

  // What each run's trace says, beyond its verdict.
  const perRun = (run: TracedRun) => {
    const responses = run.records.flatMap((r) => (r.response ? [r.response] : []));
    const blocks = responses.flatMap((m) => m.content);
    const calls = blocks.filter((b) => b.type === "tool_use");
    const prompt = responses.reduce((s, m) => s + promptTokens(m.usage), 0);
    return {
      design: run.env.design,
      first: responses[0] ? promptTokens(responses[0].usage) : 0,
      prompt,
      cached: responses.reduce((s, m) => s + (m.usage.cache_read_input_tokens ?? 0), 0),
      decoys: calls.filter((b) => isDecoy(b.name)).length,
      searches: calls.filter((b) => b.name === "find_tools").length + blocks.filter((b) => b.type === "server_tool_use").length,
      turns: responses.length,
    };
  };
  const traced = groupBy(tracedRuns(undefined, sweep).map(perRun), (x) => x.design);
  const compared = compareArms(results, control, arms);
  const costs = armRows(compared, control);

  console.log(cyan("\nEach design: right answers, harm against the control, and what the tools cost in the prompt"));
  table(
    [control, ...arms].map((design) => {
      const rs = results.filter((r) => r.design === design);
      const xs = traced.get(design) ?? [];
      const s = compared.summary.get(design);
      const totalPrompt = xs.reduce((n, x) => n + x.prompt, 0);
      return {
        design,
        tools: DESIGNS[design]?.tools.length ?? 0,
        passed: `${rs.filter((r) => r.ok).length}/${rs.length}`,
        "cases worse or broken": s ? s.worse + s.broke : "-",
        "first request, tokens": xs.length ? median(xs.map((x) => x.first)) : "-",
        "read from cache": totalPrompt ? `${Math.round((100 * xs.reduce((n, x) => n + x.cached, 0)) / totalPrompt)}%` : "-",
        "decoy calls a run": xs.length ? mean(xs.map((x) => x.decoys)).toFixed(2) : "-",
        "searches a run": xs.length ? mean(xs.map((x) => x.searches)).toFixed(2) : "-",
        "median turns": xs.length ? median(xs.map((x) => x.turns)) : "-",
        "cost a run": `$${(rs.reduce((n, r) => n + r.cost, 0) / Math.max(1, rs.length)).toFixed(4)}`,
        [`vs ${control}`]: design === control ? "1.00×" : (costs.find((c) => c.arm === design)?.[`vs ${control}`] ?? "-"),
      };
    }),
  );

  const moved = compared.rows.filter((row) => arms.some((a) => /[+−]/.test(row[a] ?? "")));
  console.log(cyan(`\nEach case that moved, against ${control}`));
  if (moved.length) table(moved);
  else console.log(dim("  none: every arm passed exactly as often as the control on every case."));
});
