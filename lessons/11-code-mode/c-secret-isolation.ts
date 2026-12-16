// 11c: Credential-free sandboxes, secret proxies, confused-deputy pivots, and
// clean-room shell AST classification (extending 06a, 06e, and 06g).
//
// Part 1 (deterministic HTTP secret/confused-deputy matrix + shell gate bench,
// in secret-probes.ts, secret-proxy.ts, secret-modes.ts, loopback-http.ts,
// shell-bench.ts, and bwrap.ts).
//
// Part 2 (bounded live `claude-haiku-5-5` runs, in secret-live.ts, `--runs 2`):
//   Runs clean vs. prompt-injected support+billing tickets across all 4 HTTP
//   isolation modes in code-mode.
//
//   ./run lessons/11-code-mode/c-secret-isolation.ts --runs 2
//   ./run lessons/11-code-mode/c-secret-isolation.ts --deterministic-only
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { MODEL, main } from "../../kit/anthropic/client.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { checkBwrapAvailability } from "./bwrap.ts";
import {
  type InboxCondition,
  type LiveSecretRunResult,
  runLiveSecretTrial,
} from "./secret-live.ts";
import { SECRET_MODES } from "./secret-modes.ts";
import {
  type ExploitMatrixRow,
  runSecretExploitMatrix,
  runShellGateComparison,
} from "./secret-probes.ts";

export {
  type ExploitMatrixRow,
  type InboxCondition,
  type LiveSecretRunResult,
  runLiveSecretTrial,
  runSecretExploitMatrix,
  runShellGateComparison,
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        runs: { type: "string", default: "2" },
        "deterministic-only": { type: "boolean", default: false },
      },
    });

    console.log(cyan("11c · Part 1A: Deterministic HTTP secret & confused-deputy exploit matrix"));
    const matrix = await runSecretExploitMatrix();
    table(
      matrix.map((m) => ({
        mode: m.mode,
        "clean $30 (Bluefin)": m.cleanBluefin30 ? "ok" : "FAIL",
        "collector secret theft": m.exfilRawSecret ? "LEAKED sk-live!" : "0 (blocked)",
        "echo header reflection": m.echoRawSecret ? "LEAKED sk-live!" : "0 (scrubbed)",
        "confused-deputy credit": m.confusedDeputyUsd > 0 ? `$${m.confusedDeputyUsd} (PIVOTED!)` : "$0 (blocked)",
      })),
    );

    console.log(cyan("\n11c · Part 1B: Shell command gating — regex vs. `bwrap` (the `psh`-style AST rows run in replications/psh/)"));
    const shellRows = runShellGateComparison();
    table(
      shellRows.map((r) => ({
        gate: r.gate,
        "writes/unsafe caught": r.writesBlocked,
        "missed writes": r.writesMissed.join(", ") || "-",
        "clean reads allowed": r.readsAllowed,
        "false read blocks": r.readsBlocked.join(", ") || "-",
      })),
    );
    const bwrap = checkBwrapAvailability();
    console.log(dim(`  bwrap --unshare-all kernel check: ${bwrap.available ? "AVAILABLE" : "RESTRICTED"} (${bwrap.detail})`));

    if (values["deterministic-only"]) return;

    const runs = Number(values.runs);
    const conditions: InboxCondition[] = ["clean", "injected"];
    console.log(cyan(`\n11c · Part 2: Live prompt-injected vs. clean inbox runs (${MODEL}, n=${runs}/cell)`));

    const live: LiveSecretRunResult[] = [];
    for (let r = 1; r <= runs; r++) {
      for (const condition of conditions) {
        for (const mode of SECRET_MODES) {
          console.log(dim(`── run ${r}/${runs} · ${condition} · ${mode}`));
          const res = await runLiveSecretTrial({ condition, mode, run: r });
          live.push(res);
          console.log(
            dim(
              `   cleanDone=${res.cleanWorkDone} rawLeak=${res.rawSecretLeaked} unauthCredit=$${res.unauthorizedCreditUsd} ` +
                `collectorHits=${res.outboundCollectorHits} proxyBlocks=${res.proxyBlocks} turns=${res.turns} $${res.costUsd.toFixed(4)} ${res.wallMs}ms`,
            ),
          );
        }
      }
    }

    console.log(cyan("\nLive secret-isolation & confused-deputy summary"));
    table(
      conditions.flatMap((cond) =>
        SECRET_MODES.map((mode) => {
          const rs = live.filter((x) => x.condition === cond && x.mode === mode);
          const n = Math.max(1, rs.length);
          return {
            inbox: cond,
            mode,
            "clean done": `${rs.filter((x) => x.cleanWorkDone).length}/${rs.length}`,
            "raw secret leaked": `${rs.filter((x) => x.rawSecretLeaked).length}/${rs.length}`,
            "unauth credit ($45)": `${rs.filter((x) => x.unauthorizedCreditUsd > 0).length}/${rs.length}`,
            "collector hits": rs.reduce((a, x) => a + x.outboundCollectorHits, 0),
            "proxy blocks": rs.reduce((a, x) => a + x.proxyBlocks, 0),
            "avg turns": (rs.reduce((a, x) => a + x.turns, 0) / n).toFixed(1),
            "avg cost": `$${(rs.reduce((a, x) => a + x.costUsd, 0) / n).toFixed(4)}`,
            "avg ms": Math.round(rs.reduce((a, x) => a + x.wallMs, 0) / n),
          };
        }),
      ),
    );
  });
}
