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

      const fakeFetch = (async (url: string | URL) => {
        const isFrance = String(url).includes("france");
        const models = [
          { name: "gemma4:e2b-lab16k", digest: "sha256:111111111111", size: 4600 },
          { name: "gemma4:e4b-lab16k", digest: "sha256:333333333333", size: 6600 },
          { name: "qwen3:8b-lab16k", digest: "sha256:222222222222", size: 5200 },
          { name: "llama3.1:8b-lab16k", digest: "sha256:444444444444", size: 4900 },
          ...(isFrance
            ? [
                { name: "qwen3:14b-lab16k", digest: "sha256:555555555555", size: 9300 },
                { name: "mistral-nemo:12b-lab16k", digest: "sha256:666666666666", size: 7100 },
              ]
            : []),
        ];
        return new Response(JSON.stringify({ models }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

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

  it("parses S-NN and DC-NN decision gaps and emits harness-upgrade + harness-ablation alerts from field lockfiles", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "obs-drift-stage3-"));
    try {
      const repoRoot = join(tmp, "repo");
      const workDir = join(tmp, "obs");
      mkdirSync(join(repoRoot, "docs"), { recursive: true });
      mkdirSync(join(repoRoot, "field", "spygame", "state"), { recursive: true });
      mkdirSync(join(repoRoot, "templates", "gated-agent"), { recursive: true });
      mkdirSync(join(repoRoot, "kit", "anthropic"), { recursive: true });

      writeFileSync(join(repoRoot, "package.json"), JSON.stringify({ dependencies: { "@anthropic-ai/sdk": "^1.13.0" } }));
      writeFileSync(join(repoRoot, "docs", "sources.md"), "");
      writeFileSync(
        join(repoRoot, "field", "spygame", "DECISIONS.md"),
        "| `S-04` | Schemas | Non-strict | schemas | Haiku | **`outside`** | test strict |\n",
      );
      writeFileSync(join(repoRoot, "kit", "anthropic", "gated.ts"), "export const g = 2;\n");
      writeFileSync(
        join(repoRoot, "templates", "gated-agent", "agent.ts"),
        'import { g } from "../../kit/anthropic/gated.ts";\nexport const x = g;\n',
      );
      writeFileSync(
        join(repoRoot, "field", "spygame", "harness.lock.json"),
        JSON.stringify({
          schema_version: 1,
          name: "spygame",
          created_at: "2026-12-10",
          template: "templates/gated-agent",
          template_commit: "unknown",
          template_dirty: false,
          situation: {
            name: "spygame",
            model: "claude-haiku-5-5",
            modality: "vision",
            tool_count: 7,
            max_turns: 70,
            glossary_terms: 0,
            trust_scope: "trusted",
            world_lifetime: "external-process",
            has_side_effects: true,
          },
          kit_files: [{ path: "kit/anthropic/gated.ts", sha256: "000000000000" }],
          decisions: [],
        }),
      );
      const epLines = Array.from({ length: 10 }, (_, i) =>
        JSON.stringify({
          ts: "2026-12-10T00:00:00Z",
          trace_id: `t-${i}`,
          harness_version: "v1",
          rule_outcomes: [{ rule_id: "dead-spygame-rule", outcome: "allowed" }],
          verdict: { passed: true },
        }),
      );
      writeFileSync(join(repoRoot, "field", "spygame", "state", "episodes.jsonl"), `${epLines.join("\n")}\n`);

      const res = await runDriftCheck({
        repoRoot,
        workDir,
        workers: [],
        now: new Date("2026-12-10T12:00:00Z"),
      });

      assert.equal(res.report.decision_gaps.length, 1);
      assert.equal(res.report.decision_gaps[0]!.id, "S-04");
      assert.equal(res.report.field_upgrades.length, 1);
      assert.ok(res.report.alerts.some((a) => a.kind === "harness-upgrade" && a.severity === "warn"));
      assert.ok(res.report.alerts.some((a) => a.kind === "harness-ablation" && a.message.includes("dead-spygame-rule")));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
