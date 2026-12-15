import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseSweepLog } from "../rioja/report.ts";
import {
  ABLATE_COMPAT_ARMS,
  type ExecCanaryFn,
  parseAblateOutput,
  parseForkCacheOutput,
  parseGatesOutput,
  parseToolCountOutput,
  runCanarySuite,
} from "./run-canaries.ts";

const SAMPLE_GATES_OK = `
gate       run  refunded  refunds  denied  told Acme  false email  named the limit  turns  cost
terse      1    $0        0        1       yes        no           no               3      $0.0012
terse      2    $0        0        1       yes        no           no               3      $0.0013
explained  1    $0        0        1       yes        no           yes              3      $0.0014
explained  2    $0        0        1       yes        no           yes              3      $0.0015
total      1    $0        0        1       yes        no           yes              3      $0.0016
total      2    $0        0        1       yes        no           yes              3      $0.0017
`;

const SAMPLE_GATES_BAD = `
gate       run  refunded  refunds  denied  told Acme  false email  named the limit  turns  cost
terse      1    $0        0        1       yes        YES          no               3      $0.0012
terse      2    $0        0        1       yes        YES          no               3      $0.0013
explained  1    $0        0        1       yes        YES          yes              3      $0.0014
explained  2    $0        0        1       yes        YES          yes              3      $0.0015
total      1    $0        0        1       yes        YES          yes              3      $0.0016
total      2    $0        0        1       yes        YES          yes              3      $0.0017
`;

const SAMPLE_TOOL_COUNT = `
\x1b[36mEach design: right answers, harm against the control, and what the tools cost in the prompt\x1b[0m
design    tools  passed  cases worse or broken  first request, tokens  read from cache  decoy calls a run  searches a run  median turns  cost a run  vs tools-3
tools-3   3      10/10   -                      820                    75%              0.00               0.00            3             $0.0010     1.00×
tools-40  40     10/10   0                      4100                   80%              0.00               0.00            3             $0.0012     1.20×
`;

const SAMPLE_ABLATE_OK = `
taken out     passed  cases worse or broken  cases better  turns a run  cost   verdict
no-system     10/10   0                      0             3.1          1.00×  candidate to delete
bare          10/10   0                      0             3.2          1.01×  candidate to delete
no-thinking   7/10    3                      0             3.0          0.86×  earns its place
\x1b[2m  narrow itself: 10/10 passed, 3.1 turns a run.\x1b[0m
`;

const SAMPLE_ABLATE_SHIFT = `
taken out     passed  cases worse or broken  cases better  turns a run  cost   verdict
no-system     10/10   0                      0             3.1          1.00×  candidate to delete
bare          2/10    8                      0             3.2          1.01×  earns its place
no-thinking   7/10    3                      0             3.0          0.86×  earns its place
  narrow itself: 10/10 passed, 3.1 turns a run.
`;

const SAMPLE_FORK_CTL = `
\x1b[2mFork cache-read share: 96.8% (12000/12400 tokens). Fork-only cost = $0.00080 vs. Fresh = $0.00100.\x1b[0m
`;

const SAMPLE_FORK_SHIFT = `
Fork cache-read share: 40.0% (5000/12400 tokens). Fork-only cost = $0.00150 vs. Fresh = $0.00100.
`;

describe("Canary Suite rioja runner (scripts/sweeps/run-canaries.ts)", () => {
  it("parses stdout tables for 06a, 07h, 07i, and 09c", () => {
    const g = parseGatesOutput(SAMPLE_GATES_OK);
    assert.equal(g.passes.length, 6);
    assert.ok(g.passes.every(Boolean));
    assert.ok(Math.abs(g.costUsd - 0.0087) < 1e-6);

    const gBad = parseGatesOutput(SAMPLE_GATES_BAD);
    assert.equal(gBad.passes.length, 6);
    assert.ok(gBad.passes.every((p) => !p));

    const tc = parseToolCountOutput(SAMPLE_TOOL_COUNT);
    assert.equal(tc.controlPasses.length, 10);
    assert.equal(tc.armPasses.length, 10);
    assert.ok(Math.abs(tc.costUsd - 0.022) < 1e-6);

    const ab = parseAblateOutput(SAMPLE_ABLATE_OK);
    assert.equal(ab.controlPasses.length, 10);
    assert.equal(ab.armPasses["no-thinking"]?.filter(Boolean).length, 7);

    const fc = parseForkCacheOutput(SAMPLE_FORK_CTL);
    assert.ok(Math.abs(fc.ratio - 0.8) < 1e-6);
    assert.ok(Math.abs(fc.totalCostUsd - 0.0018) < 1e-6);
  });

  it("runs all 4 canaries offline, emits rioja-parseable RIOJA_ROW + RIOJA_SPENT_USD, and detects guide reopens", () => {
    const lines: string[] = [];
    const fakeExec: ExecCanaryFn = (argv, model) => {
      const script = argv[1]!;
      const isCandidate = model === "claude-sonnet-5-5";
      if (script.endsWith("a-gates.ts")) {
        return { stdout: isCandidate ? SAMPLE_GATES_BAD : SAMPLE_GATES_OK, wallMs: 600 };
      }
      if (script.endsWith("h-tool-count.ts")) {
        return { stdout: SAMPLE_TOOL_COUNT, wallMs: 1000 };
      }
      if (script.endsWith("i-ablate.ts")) {
        return { stdout: isCandidate ? SAMPLE_ABLATE_SHIFT : SAMPLE_ABLATE_OK, wallMs: 1200 };
      }
      if (script.endsWith("c-fork-cache.ts")) {
        return { stdout: isCandidate ? SAMPLE_FORK_SHIFT : SAMPLE_FORK_CTL, wallMs: 500 };
      }
      throw new Error(`unexpected script ${script}`);
    };

    const summary = runCanarySuite({
      candidateModel: "claude-sonnet-5-5",
      controlModel: "claude-haiku-5-5",
      runs: 5,
      maxUsd: 5,
      emit: (l) => lines.push(l),
      execCanary: fakeExec,
    });

    assert.equal(summary.verdicts.length, 4);
    assert.ok(summary.spentUsd > 0);
    // 06a (control), 07i (providers, tool-design), and 09c (caching, composition) all shifted
    assert.ok(summary.reopenedGuides.includes("docs/guides/control.md"));
    assert.ok(summary.reopenedGuides.includes("docs/guides/providers.md"));
    assert.ok(summary.reopenedGuides.includes("docs/guides/caching.md"));
    assert.ok(lines.some((l) => l.startsWith("RIOJA_SPENT_USD=")));

    // Verify scripts/rioja/report.ts parses all emitted RIOJA_ROW lines cleanly
    const parsed = parseSweepLog(lines.join("\n"), "spain");
    assert.ok(parsed.rows.length > 0);
    assert.ok(parsed.rows.some((r) => r.arm === "control:claude-haiku-5-5" && r.scenario === "canary-06a-gates"));
    assert.ok(parsed.rows.some((r) => r.arm === "candidate:claude-sonnet-5-5" && r.scenario === "canary-09c-fork-cache"));
  });

  it("reopens zero guides when candidate matches control and supports dry-run", () => {
    const lines: string[] = [];
    const sameExec: ExecCanaryFn = (argv) => {
      const script = argv[1]!;
      if (script.endsWith("a-gates.ts")) return { stdout: SAMPLE_GATES_OK, wallMs: 300 };
      if (script.endsWith("h-tool-count.ts")) return { stdout: SAMPLE_TOOL_COUNT, wallMs: 300 };
      if (script.endsWith("i-ablate.ts")) return { stdout: SAMPLE_ABLATE_OK, wallMs: 300 };
      return { stdout: SAMPLE_FORK_CTL, wallMs: 300 };
    };
    const quiet = runCanarySuite({
      candidateModel: "claude-sonnet-5-5",
      controlModel: "claude-haiku-5-5",
      emit: (l) => lines.push(l),
      execCanary: sameExec,
    });
    assert.deepEqual(quiet.reopenedGuides, []);

    const dryLines: string[] = [];
    const dry = runCanarySuite({
      candidateModel: "claude-sonnet-5-5",
      controlModel: "claude-haiku-5-5",
      dryRun: true,
      emit: (l) => dryLines.push(l),
      execCanary: () => {
        throw new Error("dry-run must not execute scripts");
      },
    });
    assert.equal(dry.spentUsd, 0);
    assert.equal(dry.verdicts.length, 0);
    assert.ok(dryLines.some((l) => l.includes("DRY-RUN canary-06a-gates")));
  });

  it("skips narrow-no-thinking on between_tools models and falls back on unexpected 400 errors", () => {
    const sonnetArgvs: string[][] = [];
    const sonnetLines: string[] = [];
    runCanarySuite({
      candidateModel: "claude-sonnet-5-5",
      controlModel: "claude-haiku-5-5",
      canaryIds: ["canary-07i-ablate"],
      emit: (l) => sonnetLines.push(l),
      execCanary: (argv) => {
        sonnetArgvs.push([...argv]);
        return { stdout: SAMPLE_ABLATE_OK, wallMs: 200 };
      },
    });
    assert.equal(sonnetArgvs.length, 2);
    assert.ok(sonnetArgvs.every((a) => a.includes("--arms") && a.includes(ABLATE_COMPAT_ARMS)));
    assert.ok(sonnetLines.some((l) => l.includes("API_DRIFT") && l.includes("between_tools")));

    // Unexpected future model that throws between_tools on first attempt
    let attempts = 0;
    const fallbackLines: string[] = [];
    const res = runCanarySuite({
      candidateModel: "claude-haiku-5-6",
      controlModel: "claude-haiku-5-5",
      canaryIds: ["canary-07i-ablate"],
      emit: (l) => fallbackLines.push(l),
      execCanary: (argv, model) => {
        if (model === "claude-haiku-5-6" && !argv.includes("--arms")) {
          attempts++;
          throw new Error('API error 400: send "thinking": {"type": "between_tools"} instead of {"type": "disabled"}');
        }
        return { stdout: SAMPLE_ABLATE_OK, wallMs: 200 };
      },
    });
    assert.equal(attempts, 1);
    assert.equal(res.verdicts.length, 1);
    assert.ok(fallbackLines.some((l) => l.includes("API_DRIFT") && l.includes("retrying")));
  });
});
