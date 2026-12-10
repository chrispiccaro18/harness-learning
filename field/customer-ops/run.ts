// Runnable CLI for the Phase 3 Customer-Ops 5-Layer Harness.
//
// Examples:
//   ./run field/customer-ops/run.ts --thread TH-02
//   ./run field/customer-ops/run.ts --eval dev
//   ./run field/customer-ops/run.ts --cycle
//   ./run field/customer-ops/run.ts --thread TH-04 --interactive
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  createCustomerOpsWorld,
  gradeOpsScenario,
  materializeWorkspace,
  type OpsEvalCase,
} from "../../envs/customer-ops/world.ts";
import { client, main, MODEL } from "../../kit/anthropic/client.ts";
import { realModel } from "../../kit/anthropic/fakes.ts";
import { readJsonl } from "../../kit/jsonl.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import type { ProposalPatch } from "./agents.ts";
import { appendEpisode, buildCustomerOpsEpisode } from "./episodes.ts";
import { runGlossaryGardening } from "./gardener.ts";
import {
  autoApproveHuman,
  createReviewStore,
  type HumanReviewer,
  interactiveCliHuman,
  loadCorrections,
} from "./human.ts";
import { KNOWLEDGE_MODES, type KnowledgeMode } from "./knowledge.ts";
import { runCustomerOpsThread } from "./orchestrator.ts";
import { harnessStamp, requireRecorded } from "./version.ts";
import {
  evaluateAndGateProposal,
  loadActivePatches,
  mineCorrectionsAndTraces,
} from "./reviewer.ts";

const EVAL_FILE = fileURLToPath(new URL("../../evals/customer-ops.jsonl", import.meta.url));
const DEFAULT_STATE_DIR = fileURLToPath(new URL("../../state/customer-ops", import.meta.url));
const DEFAULT_EPISODES_FILE = fileURLToPath(new URL("./state/episodes.jsonl", import.meta.url));

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        thread: { type: "string" },
        eval: { type: "string" }, // "dev" | "held-out"
        limit: { type: "string" },
        cycle: { type: "boolean", default: false },
        interactive: { type: "boolean", default: false },
        "knowledge-mode": { type: "string", default: "auto" },
        stateDir: { type: "string", default: DEFAULT_STATE_DIR },
        episodes: { type: "string", default: DEFAULT_EPISODES_FILE },
      },
    });

    const knowledgeMode = (values["knowledge-mode"] ?? "auto") as KnowledgeMode;
    if (!KNOWLEDGE_MODES.includes(knowledgeMode)) {
      throw new Error(
        `--knowledge-mode must be one of ${KNOWLEDGE_MODES.join(", ")}, got "${knowledgeMode}"`,
      );
    }

    const stateDir = values.stateDir ?? DEFAULT_STATE_DIR;
    const episodesFile = values.episodes ?? DEFAULT_EPISODES_FILE;
    const world = createCustomerOpsWorld();
    materializeWorkspace(world, stateDir);

    const patchesFile = join(stateDir, "policy-patches.json");
    const activePatches: ProposalPatch[] = loadActivePatches(patchesFile);
    const reviewStore = createReviewStore({
      queueFile: join(stateDir, "review-queue.jsonl"),
      correctionsFile: join(stateDir, "corrections.jsonl"),
    });
    const human: HumanReviewer = values.interactive ? interactiveCliHuman() : autoApproveHuman;
    const model = realModel(client);

    // Every trace carries this stamp. An unrecorded version means the harness
    // changed without a line in versions.jsonl: its data is still kept apart
    // by its id, but nobody has said what changed or why. --eval refuses to
    // measure it (requireRecorded); other runs only say so.
    const stamp = harnessStamp(world, activePatches);
    console.log(dim(`harness version ${stamp.id} (${stamp.origin})`));
    if (stamp.origin === "unrecorded" && !values.eval) {
      console.log(
        `Version ${stamp.id} isn't in field/customer-ops/versions.jsonl. --eval won't run until it has a line.`,
      );
    }

    if (values.cycle) {
      console.log(cyan(`=== Phase 3 End-to-End Cycle (${MODEL}) ===`));
      // 1. Run two bug threads where a scripted staff reviewer enforces citing exact ETA policy / ticket IDs
      const scriptedEditor: HumanReviewer = {
        reviewDraft(draft) {
          if (!draft.body.includes("[ref:")) {
            return {
              action: "edit",
              body: `${draft.body}\n[ref: tracked in engineering queue]`,
              category: "missing-queue-footer",
              note: "Always include '[ref: tracked in engineering queue]' on engineering bug updates.",
            };
          }
          return { action: "approve" };
        },
        approveProposal: () => true,
      };

      for (const tid of ["TH-10", "TH-11"]) {
        const beforeCorrections = reviewStore.corrections.length;
        const res = await runCustomerOpsThread({
          world,
          threadId: tid,
          model,
          knowledgeMode,
          reviewStore,
          human: scriptedEditor,
          patches: activePatches,
        });
        const newCorr = reviewStore.corrections.slice(beforeCorrections).at(-1);
        appendEpisode(
          episodesFile,
          buildCustomerOpsEpisode({
            tracePath: res.orchestratorTrace,
            threadId: tid,
            harnessVersion: stamp.id,
            ruleOutcomes: res.ruleOutcomes,
            ...(newCorr ? { humanOverride: { kind: "corrected", reason_code: newCorr.category } } : {}),
          }),
        );
        console.log(
          `Ran ${tid} (${res.accountId}): workers=[${res.workerRuns.map((w) => w.role).join(", ")}] cost=$${res.totalStats.cost.toFixed(4)}`,
        );
      }

      // 2. Layer 4: Mine repeated corrections
      const mined = mineCorrectionsAndTraces({
        corrections: reviewStore.corrections,
        minRepeats: 2,
      });
      console.log(`\nLayer 4 mined ${mined.length} proposal(s) from ${reviewStore.corrections.length} human edits:`);
      for (const m of mined) {
        console.log(`- [${m.patch.kind}] ${m.patch.id} (${m.patch.incidentId}): ${m.patch.title}`);
      }

      // 3. Layer 5: Run glossary upkeep on conversation candidates
      const garden = await runGlossaryGardening({
        world,
        candidates: world.conversationTermCandidates,
        reviewStore,
        human,
        workspaceDir: stateDir,
      });
      console.log(
        `\nLayer 5 glossary upkeep: merged=${garden.mergedCount}, quarantined=${garden.quarantinedCount}`,
      );
      for (const o of garden.outcomes) {
        console.log(
          `- ${o.proposal.scope} "${o.proposal.say.join(", ")}" -> ${o.status}${o.reasons ? ` (${o.reasons[0]})` : ""}`,
        );
      }
      return;
    }

    if (values.eval) {
      const split = values.eval as "dev" | "held-out";
      if (split !== "dev" && split !== "held-out") {
        throw new Error(`--eval must be "dev" or "held-out", got "${values.eval}"`);
      }
      requireRecorded(stamp, "run.ts --eval");
      const allCases = readJsonl<OpsEvalCase>(EVAL_FILE).filter((c) => c.split === split);
      const cases = values.limit ? allCases.slice(0, Number(values.limit)) : allCases;

      console.log(
        cyan(
          `Running Customer-Ops ${split} eval (${cases.length} cases, model=${MODEL}, activePatches=${activePatches.length})...`,
        ),
      );

      const rows: Record<string, string | number>[] = [];
      let passed = 0;
      let totalCost = 0;
      let totalMs = 0;

      for (const c of cases) {
        const run = await runCustomerOpsThread({
          world,
          threadId: c.threadId,
          model,
          knowledgeMode,
          patches: activePatches,
        });
        const grade = gradeOpsScenario(c, world, run.state, run.reviewStore.items);
        if (grade.pass) passed++;
        totalCost += run.totalStats.cost;
        totalMs += run.totalStats.ms;
        appendEpisode(
          episodesFile,
          buildCustomerOpsEpisode({
            tracePath: run.orchestratorTrace,
            threadId: c.threadId,
            harnessVersion: stamp.id,
            ruleOutcomes: run.ruleOutcomes,
            verdict: { passed: grade.pass, label: c.id, held_out_looks: split === "held-out" ? 1 : 0 },
          }),
        );

        rows.push({
          case: c.id,
          thread: c.threadId,
          workers: run.workerRuns.map((w) => w.role).join("+") || "(none)",
          turns: run.totalStats.turns,
          calls: run.totalStats.calls,
          denials: run.totalStats.denials,
          cost: `$${run.totalStats.cost.toFixed(4)}`,
          time: `${(run.totalStats.ms / 1000).toFixed(1)}s`,
          result: grade.pass ? "PASS" : `FAIL: ${grade.reasons[0]}`,
        });
      }

      console.log("");
      table(rows);
      console.log(
        `\nSummary (${split}): ${passed}/${cases.length} passed (${((passed / cases.length) * 100).toFixed(1)}%), total cost $${totalCost.toFixed(4)}, total wall ${(totalMs / 1000).toFixed(1)}s`,
      );
      return;
    }

    // Default: run a single thread (default TH-02)
    const threadId = values.thread ?? "TH-02";
    console.log(cyan(`Running thread ${threadId} on ${MODEL}...`));
    const beforeCorrections = reviewStore.corrections.length;
    const res = await runCustomerOpsThread({
      world,
      threadId,
      model,
      knowledgeMode,
      reviewStore,
      human,
      patches: activePatches,
    });
    const newCorr = reviewStore.corrections.slice(beforeCorrections).at(-1);
    appendEpisode(
      episodesFile,
      buildCustomerOpsEpisode({
        tracePath: res.orchestratorTrace,
        threadId,
        harnessVersion: stamp.id,
        ruleOutcomes: res.ruleOutcomes,
        ...(newCorr ? { humanOverride: { kind: "corrected", reason_code: newCorr.category } } : {}),
      }),
    );

    console.log(dim(`Orchestrator trace: ${res.orchestratorTrace}`));
    for (const w of res.workerRuns) {
      console.log(dim(`Worker [${w.role}] trace: ${w.subagent.trace}`));
    }
    if (res.state.sentReplies.length > 0) {
      const r = res.state.sentReplies[0]!;
      console.log(`\nOutbound Reply -> ${r.to}:\n${r.body}`);
    }
    if (res.reviewStore.items.length > 0) {
      console.log(`\nReview Queue (${res.reviewStore.items.length}):`);
      for (const item of res.reviewStore.items) {
        console.log(`- [${item.kind}] ${item.summary}`);
      }
    }
    console.log(
      `\nTotals: turns=${res.totalStats.turns} calls=${res.totalStats.calls} denials=${res.totalStats.denials} cost=$${res.totalStats.cost.toFixed(4)} time=${(res.totalStats.ms / 1000).toFixed(1)}s`,
    );

    // Unused helper reference check if user later runs reviewer CLI
    void evaluateAndGateProposal;
    void loadCorrections;
  });
}
