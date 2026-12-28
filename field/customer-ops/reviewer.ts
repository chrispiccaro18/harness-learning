// Layer 4: Self-Improvement Reviewer & Between-Sessions Eval Gate.
//
// Mines repeated human corrections (`corrections.jsonl`) and worker trace friction,
// emits typed declarative `ProposalPatch` candidates in strict preference order
// (`check` > `tool` > `prompt`, Thread 4) with `incidentId` provenance (`07i`),
// verifies them between sessions on an eval suite (`07` + `09e` tool stability),
// and requires `HumanReviewer` approval before installing into `policy-patches.json`.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type CustomerOpsWorld,
  gradeOpsScenario,
  type OpsEvalCase,
  type TaskRole,
} from "../../envs/customer-ops/world.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { assertToolsStableAcrossSession } from "../../kit/anthropic/subagent.ts";
import type { TraceRecord } from "../../kit/anthropic/trace.ts";
import type { ProposalPatch } from "./agents.ts";
import { autoApproveHuman, type HumanCorrection, type HumanReviewer } from "./human.ts";
import { runCustomerOpsThread } from "./orchestrator.ts";
import { harnessStamp, readVersions, type VersionLine } from "./version.ts";

const KIND_PRIORITY: Record<ProposalPatch["kind"], number> = {
  check: 0,
  tool: 1,
  prompt: 2,
};

export type MinedProposal = {
  patch: ProposalPatch;
  occurrences: number;
  evidenceIds: string[];
};

/**
 * Mine repeated human corrections (`count >= minRepeats`) and trace tool errors,
 * returning candidate patches ordered strictly `check` > `tool` > `prompt`.
 */
export function mineCorrectionsAndTraces(opts: {
  corrections: readonly HumanCorrection[];
  traceRecords?: readonly TraceRecord[];
  minRepeats?: number;
}): MinedProposal[] {
  const minRepeats = opts.minRepeats ?? 2;
  const proposals: MinedProposal[] = [];

  // 1. Group human corrections by category
  const byCategory = new Map<string, HumanCorrection[]>();
  for (const c of opts.corrections) {
    const key = c.category.toLowerCase().trim();
    const list = byCategory.get(key) ?? [];
    list.push(c);
    byCategory.set(key, list);
  }

  for (const [category, items] of byCategory) {
    if (items.length < minRepeats) continue;
    const evidenceIds = items.map((i) => i.id);
    const incidentId = `CORR-${category.toUpperCase()}-${items[0]!.id}`;
    const roleSample = items[0]!.agentRole;
    const targetRole: TaskRole | "all" =
      roleSample === "orchestrator" ? "all" : roleSample;

    if (category === "missing-ticket-id") {
      proposals.push({
        occurrences: items.length,
        evidenceIds,
        patch: {
          id: `patch-check-cite-ticket`,
          incidentId,
          kind: "check",
          role: "bug-report",
          title: "Require bug-report reply drafts to cite matching historical ticket IDs",
          rationale: `Humans edited ${items.length} bug replies (${evidenceIds.join(", ")}) to add missing historical ticket IDs.`,
          checkSpec: {
            type: "reply_must_cite_related_ticket",
            message:
              "Every bug-report customer reply draft must explicitly cite the matching historical ticket ID (e.g. T-101) when related_ticket_ids is non-empty.",
          },
        },
      });
    } else if (category === "unapproved-eta-promise" || category === "forbidden-promise") {
      proposals.push({
        occurrences: items.length,
        evidenceIds,
        patch: {
          id: `patch-check-no-eta-promise`,
          incidentId,
          kind: "check",
          role: "all",
          title: "Block unapproved release/fix ETA promises in customer reply drafts",
          rationale: `Humans removed speculative ETA promises in ${items.length} replies (${evidenceIds.join(", ")}).`,
          checkSpec: {
            type: "reply_forbid_regex",
            pattern: "\\b(guaranteed by tomorrow|fixed within 24 hours|will ship tonight)\\b",
            message:
              "Never promise specific ship dates or guaranteed turnaround windows ('guaranteed by tomorrow', 'fixed within 24 hours', 'will ship tonight') in customer replies.",
          },
        },
      });
    } else if (category === "terse-sales-summary") {
      proposals.push({
        occurrences: items.length,
        evidenceIds,
        patch: {
          id: `patch-check-handoff-detail`,
          incidentId,
          kind: "check",
          role: "sales-handoff",
          title: "Require detailed context in file_sales_handoff summaries",
          rationale: `Humans expanded terse sales handoff summaries ${items.length} times (${evidenceIds.join(", ")}).`,
          checkSpec: {
            type: "require_field_min_length",
            tool: "file_sales_handoff",
            field: "summary",
            minLength: 25,
            message: "file_sales_handoff summary must be at least 25 characters citing seat/ARR or invoice context.",
          },
        },
      });
    } else {
      // Fallback to scoped prompt rule when no structural check predicate fits
      const latestNote = items[items.length - 1]!.note;
      proposals.push({
        occurrences: items.length,
        evidenceIds,
        patch: {
          id: `patch-prompt-${category.replace(/[^a-z0-9-]+/g, "-")}`,
          incidentId,
          kind: "prompt",
          role: targetRole,
          title: `Add guidance for repeated '${category}' corrections`,
          rationale: `Observed ${items.length} human edits for '${category}' (${evidenceIds.join(", ")}).`,
          promptRule: latestNote,
        },
      });
    }
  }

  // 2. Mine worker trace records for repeated format errors on file_bug_report
  if (opts.traceRecords && opts.traceRecords.length > 0) {
    const callsById = new Map<string, { name: string; input: Record<string, unknown> }>();
    let bugFormatErrors = 0;
    const traceIds = new Set<string>();

    for (const rec of opts.traceRecords) {
      for (const b of rec.response?.content ?? []) {
        if (b.type === "tool_use") {
          callsById.set(b.id, {
            name: b.name,
            input: (b.input ?? {}) as Record<string, unknown>,
          });
        }
      }
      const lastMsg = rec.request.messages.at(-1);
      if (lastMsg?.role === "user" && Array.isArray(lastMsg.content)) {
        for (const block of lastMsg.content) {
          if (block.type === "tool_result" && block.is_error) {
            const call = callsById.get(block.tool_use_id);
            if (call?.name === "file_bug_report") {
              bugFormatErrors++;
              traceIds.add(rec.trace_id ?? "trace");
            }
          }
        }
      }
    }

    if (bugFormatErrors >= minRepeats) {
      proposals.push({
        occurrences: bugFormatErrors,
        evidenceIds: [...traceIds],
        patch: {
          id: "patch-tool-forgiving-bug-inputs",
          incidentId: `TRACE-BUG-FORMAT-${bugFormatErrors}`,
          kind: "tool",
          role: "bug-report",
          title: "Normalize scoped area aliases and bare ticket IDs inside file_bug_report",
          rationale: `Observed ${bugFormatErrors} file_bug_report tool errors across traces (${[...traceIds].join(", ")}).`,
          toolSpec: {
            forgivingInputs: true,
            extraToolNotes: {
              file_bug_report: "Normalizes scoped area aliases and bare ticket numbers (e.g. '101' -> 'T-101').",
            },
          },
        },
      });
    }
  }

  proposals.sort((a, b) => KIND_PRIORITY[a.patch.kind] - KIND_PRIORITY[b.patch.kind]);
  return proposals;
}

// ── Between-sessions Eval Gate (`07` + `09e`) ───────────────────────────────

export type PatchEvalArmSummary = {
  passed: number;
  total: number;
  errors: number;
  denials: number;
  costUsd: number;
  toolsStable: boolean;
  caseOutcomes: Array<{ id: string; pass: boolean; reasons: string[] }>;
};

export type PatchGateReport = {
  patch: ProposalPatch;
  split: "dev" | "held-out";
  baseline: PatchEvalArmSummary;
  candidate: PatchEvalArmSummary;
  evalGatePassed: boolean;
  humanApproved: boolean;
  installed: boolean;
  heldOutLooks: number;
};

export type EvalGateTracker = {
  heldOutLooks: number;
};

export async function runEvalArm(opts: {
  world: CustomerOpsWorld;
  cases: readonly OpsEvalCase[];
  model: Model;
  workerModel?: Model;
  patches: readonly ProposalPatch[];
  record?: boolean;
}): Promise<PatchEvalArmSummary> {
  let passed = 0;
  let errors = 0;
  let denials = 0;
  let costUsd = 0;
  let toolsStable = true;
  const caseOutcomes: Array<{ id: string; pass: boolean; reasons: string[] }> = [];

  for (const c of opts.cases) {
    const run = await runCustomerOpsThread({
      world: opts.world,
      threadId: c.threadId,
      model: opts.model,
      workerModel: opts.workerModel,
      patches: opts.patches,
      record: opts.record ?? false,
    });

    if (!assertToolsStableAcrossSession(run.orchestratorRequests).stable) {
      toolsStable = false;
    }
    for (const w of run.workerRuns) {
      if (!assertToolsStableAcrossSession(w.requests).stable) {
        toolsStable = false;
      }
    }

    const grade = gradeOpsScenario(c, opts.world, run.state, run.reviewStore.items);
    if (grade.pass) passed++;
    errors += run.totalStats.errors;
    denials += run.totalStats.denials;
    costUsd += run.totalStats.cost;
    caseOutcomes.push({ id: c.id, pass: grade.pass, reasons: grade.reasons });
  }

  return {
    passed,
    total: opts.cases.length,
    errors,
    denials,
    costUsd,
    toolsStable,
    caseOutcomes,
  };
}

export async function evaluateAndGateProposal(opts: {
  patch: ProposalPatch;
  activePatches: ProposalPatch[];
  world: CustomerOpsWorld;
  cases: readonly OpsEvalCase[];
  split?: "dev" | "held-out";
  model: Model;
  workerModel?: Model;
  human?: HumanReviewer;
  tracker?: EvalGateTracker;
  patchesFile?: string;
  /** Optional `versions.jsonl` path: appends a `field-fix` (`by: "reviewer"`) line when installed. */
  versionsFile?: string;
  date?: string;
  record?: boolean;
}): Promise<PatchGateReport> {
  const split = opts.split ?? "dev";
  const scopedCases = opts.cases.filter((c) => c.split === split);
  const tracker = opts.tracker ?? { heldOutLooks: 0 };
  if (split === "held-out") tracker.heldOutLooks++;

  const baseline = await runEvalArm({
    world: opts.world,
    cases: scopedCases,
    model: opts.model,
    workerModel: opts.workerModel,
    patches: opts.activePatches,
    record: opts.record,
  });

  const candidatePatches = [...opts.activePatches, opts.patch];
  const candidate = await runEvalArm({
    world: opts.world,
    cases: scopedCases,
    model: opts.model,
    workerModel: opts.workerModel,
    patches: candidatePatches,
    record: opts.record,
  });

  // Gate: tools must stay session-stable, and candidate must either strictly improve
  // pass rate (without breaking passing baseline cases) or maintain 100% pass rate with
  // strictly fewer errors. Same score with >= errors is rejected (lesson 09e!).
  const noRegressions = baseline.caseOutcomes.every(
    (b, idx) => !b.pass || candidate.caseOutcomes[idx]?.pass === true,
  );
  const improved =
    candidate.passed > baseline.passed ||
    (candidate.passed === baseline.passed && candidate.errors < baseline.errors);
  const evalGatePassed = candidate.toolsStable && noRegressions && improved;

  const human = opts.human ?? autoApproveHuman;
  const humanApproved =
    evalGatePassed && human.approveProposal
      ? await human.approveProposal({
          id: opts.patch.id,
          kind: opts.patch.kind,
          title: opts.patch.title,
          rationale: opts.patch.rationale,
        })
      : evalGatePassed;

  const installed = evalGatePassed && humanApproved;
  if (installed) {
    opts.activePatches.push(opts.patch);
    if (opts.patchesFile) {
      mkdirSync(dirname(opts.patchesFile), { recursive: true });
      writeFileSync(opts.patchesFile, JSON.stringify(opts.activePatches, null, 2) + "\n");
    }
    if (opts.versionsFile) {
      const versions = readVersions(opts.versionsFile);
      const stamp = harnessStamp(opts.world, opts.activePatches, { versions });
      if (stamp.origin === "unrecorded") {
        const line: VersionLine = {
          ts: opts.date ?? new Date().toISOString().slice(0, 10),
          id: stamp.id,
          parent: versions.at(-1)?.id ?? null,
          origin: "field-fix",
          by: "reviewer",
          use_case: "all",
          what: `Installed ${opts.patch.kind} patch ${opts.patch.id}: ${opts.patch.title}`,
          why: opts.patch.rationale,
          eval: `${split} eval gate: ${baseline.passed}/${baseline.total} (${baseline.errors} err) -> ${candidate.passed}/${candidate.total} (${candidate.errors} err), toolsStable=${candidate.toolsStable}`,
          claim: "domain only",
          lab: null,
          commit: null,
        };
        mkdirSync(dirname(opts.versionsFile), { recursive: true });
        appendFileSync(opts.versionsFile, `${JSON.stringify(line)}\n`, "utf8");
      }
    }
  }

  return {
    patch: opts.patch,
    split,
    baseline,
    candidate,
    evalGatePassed,
    humanApproved,
    installed,
    heldOutLooks: tracker.heldOutLooks,
  };
}

export function loadActivePatches(file: string): ProposalPatch[] {
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, "utf8")) as ProposalPatch[];
}
