import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  type DriftBaseline,
  evaluateDrift,
  parseDecisionGaps,
  runDriftCheck,
  type WorkerOllamaSnapshot,
} from "./drift.ts";

describe("observatory deterministic drift checker", () => {
  it("parses outside and partial decision gaps from DECISIONS.md tables", () => {
    const md = [
      "| ID | Layer | Choice | Guide | Envelope | Fit | Gap |",
      "|---|---|---|---|---|---|---|",
      "| `D-01` | L1 | auto | providers | Haiku | `inside` on Haiku; **`outside`** on qwen3 | test qwen3 thinking |",
      "| `D-02` | L1 | stale | control | Haiku | `inside` on Haiku | none |",
      "| `D-03` | L2 | hooks | control | Haiku | `partial` — combined stack untested | screen at n=5 |",
    ].join("\n");
    const gaps = parseDecisionGaps(md, "customer-ops");
    assert.equal(gaps.length, 2);
    assert.equal(gaps[0]!.id, "D-01");
    assert.equal(gaps[0]!.fit, "outside");
    assert.equal(gaps[1]!.id, "D-03");
    assert.equal(gaps[1]!.fit, "partial");
  });

  it("detects SDK drift, model drift, missing models, worker mismatch, and digest drift", () => {
    const baseline: DriftBaseline = {
      updated_at: "2026-12-08T06:00:00Z",
      sdk_version: "0.70.0",
      default_model: "claude-haiku-5-5",
      ollama_digests: {
        "gemma4:e2b-lab16k": "aaa111222333",
        "qwen3:8b-lab16k": "bbb111222333",
      },
    };
    const ollama: WorkerOllamaSnapshot[] = [
      {
        worker: "france",
        url: "http://france:11434",
        reachable: true,
        models: {
          "gemma4:e2b-lab16k": { name: "gemma4:e2b-lab16k", digest: "ccc999888777", size: 100 },
          "qwen3:8b-lab16k": { name: "qwen3:8b-lab16k", digest: "bbb111222333", size: 200 },
        },
      },
      {
        worker: "italy",
        url: "http://italy:11434",
        reachable: true,
        models: {
          "gemma4:e2b-lab16k": { name: "gemma4:e2b-lab16k", digest: "ccc999888777", size: 100 },
          // qwen3 missing on italy
        },
      },
    ];

    const alerts = evaluateDrift({
      sdkVersion: "0.71.0",
      defaultModel: "claude-haiku-5-6",
      ollama,
      allowedModels: ["gemma4:e2b-lab16k", "qwen3:8b-lab16k"],
      decisionGaps: [{ harness: "customer-ops", id: "D-09", fit: "outside", choice: "gardener", gap: "Slice 5" }],
      baseline,
    });
    const kinds = alerts.map((a) => a.kind);
    assert.ok(kinds.includes("sdk-drift"));
    assert.ok(kinds.includes("model-drift"));
    assert.ok(kinds.includes("ollama-missing-model"));
    assert.ok(kinds.includes("ollama-digest-drift"));
    assert.ok(kinds.includes("decision-outside"));

    // Cross-worker digest mismatch
    ollama[1]!.models["gemma4:e2b-lab16k"] = { name: "gemma4:e2b-lab16k", digest: "ddd000111222", size: 100 };
    const mismatchAlerts = evaluateDrift({
      sdkVersion: "0.70.0",
      defaultModel: "claude-haiku-5-5",
      ollama,
      allowedModels: ["gemma4:e2b-lab16k"],
      decisionGaps: [],
      baseline,
    });
    assert.ok(mismatchAlerts.some((a) => a.kind === "ollama-worker-mismatch"));
  });

  it("runs end-to-end offline with fake fetch, writes report JSON and baseline", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "obs-drift-"));
    try {
      const repoRoot = join(tmp, "repo");
      const workDir = join(tmp, "obs");
      mkdirSync(join(repoRoot, "docs"), { recursive: true });
      mkdirSync(join(repoRoot, "field", "customer-ops"), { recursive: true });
      writeFileSync(join(repoRoot, "package.json"), JSON.stringify({ dependencies: { "@anthropic-ai/sdk": "^0.72.0" } }));
      writeFileSync(
        join(repoRoot, "docs", "sources.md"),
        "| Prefetch beats tool calls on 2B | run | Confirmed. *Revisit when* a new Haiku model ships. | `providers.md` |\n",
      );
      writeFileSync(
        join(repoRoot, "field", "customer-ops", "DECISIONS.md"),
        "| `D-09` | L5 | gardener | vocab | offline | **`outside`** | run Slice 5 |\n",
      );

      const fakeFetch = (async () =>
        new Response(
          JSON.stringify({
            models: [
              { name: "gemma4:e2b-lab16k", digest: "sha256:111111111111", size: 4600 },
              { name: "qwen3:8b-lab16k", digest: "sha256:222222222222", size: 5200 },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch;

      const res = await runDriftCheck({
        repoRoot,
        workDir,
        workers: [
          { name: "france", url: "http://france:11434" },
          { name: "italy", url: "http://italy:11434" },
        ],
        fetchFn: fakeFetch,
        now: new Date("2026-12-09T12:00:00Z"),
      });

      assert.ok(existsSync(res.outPath));
      assert.ok(existsSync(res.baselinePath));
      assert.equal(res.report.sdk_version, "^0.72.0");
      assert.equal(res.report.revisit_triggers.length, 1);
      assert.equal(res.report.decision_gaps.length, 1);
      assert.equal(res.report.alerts.filter((a) => a.severity === "warn").length, 0);

      const savedBaseline = JSON.parse(readFileSync(res.baselinePath, "utf8")) as DriftBaseline;
      assert.equal(savedBaseline.ollama_digests["gemma4:e2b-lab16k"], "sha256:111111111111");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
