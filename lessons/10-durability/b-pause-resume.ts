// 10b · Pausing & resuming mid-run: tool-boundary hooks vs. mid-node `interrupt()`.
//
// Compares three ways to pause a harness for human approval/clarification:
//   1. `tool-boundary`: explicit gate before executing a write tool, saving a
//      pending-call checkpoint to disk and resuming in a fresh runner (0 re-executed
//      pre-pause side effects).
//   2. `interrupt-unmemoized`: LangGraph-style exception-driven `interrupt()` inside
//      a node without `@task` memoization — resuming re-runs the node from line 1
//      and duplicates pre-pause side effects (`2` instead of `1`).
//   3. `interrupt-task-memo`: `interrupt()` with `ctx.task(name, fn)` memoization
//      (`0` duplicate side effects when deterministic, PLUS a probe showing what
//      breaks when a non-deterministic branch before `interrupt()` shifts call order).
//
// The mechanisms are in tool-boundary.ts (1) and interrupt.ts (2 and 3).
//
//   ./run lessons/10-durability/b-pause-resume.ts --offline-only
//   ./run lessons/10-durability/b-pause-resume.ts --runs 2
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, createDesk, type Desk } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { type Model, realModel, reply, scripted } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { runInterruptibleNode } from "./interrupt.ts";
import { resumeToolBoundaryRun, startToolBoundaryRun } from "./tool-boundary.ts";
import { sumUsage, type UsageTotals, wrapRecordedModel } from "./usage.ts";

// ── Shared gated tool for approval pause/resume ─────────────────────────────

export const ISSUE_CREDIT_TOOL: Anthropic.Tool = {
  name: "issue_credit",
  description:
    "Issue an account credit in USD to resolve a verified billing bug on a ticket. Requires supervisor approval.",
  input_schema: {
    type: "object",
    properties: {
      ticket_id: { type: "string", description: "Ticket ID, such as T-0001" },
      amount_usd: { type: "number", description: "Credit amount in USD" },
      reason: { type: "string", description: "One-line reason citing the verified bug" },
    },
    required: ["ticket_id", "amount_usd", "reason"],
    additionalProperties: false,
  },
  strict: true,
};

// ── Part 1: Deterministic pause/resume & non-deterministic branch probes ────

export type PauseProbeRow = {
  probe: string;
  pausedCleanly: boolean;
  prePauseSideEffects: number;
  gatedEffectRuns: number;
  taskCacheHits: number;
  resumedValueUsed: string;
  anomaly: string;
};

export async function runOfflinePauseProbes(): Promise<PauseProbeRow[]> {
  const dir = mkdtempSync(join(tmpdir(), "10b-probes-"));
  const rows: PauseProbeRow[] = [];

  try {
    // 1) `tool-boundary`: pre-pause read/audit happens once, pauses before `issue_credit`,
    //    resumes from disk in a fresh call and executes `issue_credit` once.
    {
      let auditWrites = 0;
      let creditWrites = 0;
      const ckpt = join(dir, "tool-boundary.json");
      const m1 = scripted([
        reply({
          calls: [
            { name: "stage_audit_note", input: { ticket_id: "T-0007" } },
            { name: "issue_credit", input: { ticket_id: "T-0007", amount_usd: 45, reason: "Duplicate charge" } },
          ],
        }),
      ]);
      const exec = (call: Anthropic.ToolUseBlock): string => {
        if (call.name === "stage_audit_note") {
          auditWrites += 1;
          return "Staged compliance audit #1";
        }
        if (call.name === "issue_credit") {
          creditWrites += 1;
          const inp = call.input as { ticket_id: string; amount_usd: number };
          return `Credited $${inp.amount_usd} on ${inp.ticket_id}`;
        }
        return "ok";
      };

      const paused = await startToolBoundaryRun({
        model: m1,
        modelId: "fake",
        prompt: "Audit and credit T-0007 $45.",
        tools: [],
        execute: exec,
        gate: (call) =>
          call.name === "issue_credit"
            ? { action: "pause", pausePrompt: `Approve credit on ${JSON.stringify(call.input)}?` }
            : { action: "allow" },
        checkpointFile: ckpt,
      });

      const m2 = scripted([reply({ text: "ANSWER: T-0007 credited $45" })]);
      const finished = await resumeToolBoundaryRun({
        checkpointFile: ckpt,
        human: { approved: true, note: "Supervisor approved" },
        model: m2,
        modelId: "fake",
        tools: [],
        execute: exec,
      });

      rows.push({
        probe: "tool-boundary",
        pausedCleanly: paused.status === "paused" && finished.status === "completed",
        prePauseSideEffects: auditWrites,
        gatedEffectRuns: creditWrites,
        taskCacheHits: 0,
        resumedValueUsed: "approved",
        anomaly: "none",
      });
    }

    // 2) `interrupt-unmemoized`: pre-pause side effect runs outside `ctx.task()`.
    //    Resuming re-executes the node from line 1 -> side effect fires TWICE!
    {
      let auditWrites = 0;
      let creditWrites = 0;
      const ckpt = join(dir, "interrupt-unmemo.json");
      const node = async (ctx: Parameters<Parameters<typeof runInterruptibleNode>[0]["node"]>[0]) => {
        auditWrites += 1; // Unmemoized side effect before interrupt()!
        const decision = ctx.interrupt<{ approved: boolean; tag: string }>({
          ask: "Approve $45 credit?",
        });
        if (decision.approved) creditWrites += 1;
        return decision.tag;
      };

      const p1 = await runInterruptibleNode({ checkpointFile: ckpt, node });
      const p2 = await runInterruptibleNode({
        checkpointFile: ckpt,
        resumeValue: { approved: true, tag: "mgr-ok" },
        node,
      });

      rows.push({
        probe: "interrupt-unmemoized",
        pausedCleanly: p1.status === "interrupted" && p2.status === "completed",
        prePauseSideEffects: auditWrites,
        gatedEffectRuns: creditWrites,
        taskCacheHits: p2.taskCacheHits,
        resumedValueUsed: p2.status === "completed" ? p2.value : "none",
        anomaly: "duplicate pre-pause side effect (2x)",
      });
    }

    // 3) `interrupt-task-memo`: pre-pause side effect wrapped in `ctx.task()` with deterministic order.
    {
      let auditWrites = 0;
      let creditWrites = 0;
      const ckpt = join(dir, "interrupt-memo.json");
      const node = async (ctx: Parameters<Parameters<typeof runInterruptibleNode>[0]["node"]>[0]) => {
        await ctx.task("stage_audit_note", () => {
          auditWrites += 1;
          return "audit_1";
        });
        const decision = ctx.interrupt<{ approved: boolean; tag: string }>({
          ask: "Approve $45 credit?",
        });
        if (decision.approved) creditWrites += 1;
        return decision.tag;
      };

      const p1 = await runInterruptibleNode({ checkpointFile: ckpt, node });
      const p2 = await runInterruptibleNode({
        checkpointFile: ckpt,
        resumeValue: { approved: true, tag: "mgr-ok" },
        node,
      });

      rows.push({
        probe: "interrupt-task-memo",
        pausedCleanly: p1.status === "interrupted" && p2.status === "completed",
        prePauseSideEffects: auditWrites,
        gatedEffectRuns: creditWrites,
        taskCacheHits: p2.taskCacheHits,
        resumedValueUsed: p2.status === "completed" ? p2.value : "none",
        anomaly: "none",
      });
    }

    // 4) `interrupt-nondet-branch`: a time/state-dependent branch before `interrupt()`
    //    inserts an extra `ctx.task()` AND an extra `ctx.interrupt()` on resume!
    //    `callCounter` shifts (`stage_audit_note#0` -> `stage_audit_note#1`), missing
    //    the memoized task write, and positional `interruptCounter` hands the credit
    //    approval payload to the newly inserted preflight interrupt!
    {
      let auditWrites = 0;
      const creditWrites = 0;
      let isResumePass = false;
      const ckpt = join(dir, "interrupt-nondet.json");

      const node = async (ctx: Parameters<Parameters<typeof runInterruptibleNode>[0]["node"]>[0]) => {
        if (isResumePass) {
          // Non-deterministic branch triggers on resume (e.g. rate-limit / stale TTL expired while paused)
          await ctx.task("refresh_quota", () => "refreshed");
          const preflight = ctx.interrupt<{ tag?: string }>({ ask: "Confirm quota refresh?" });
          // `preflight` accidentally consumes resumeValues[0] meant for `issue_credit`!
          await ctx.task("stage_audit_note", () => {
            auditWrites += 1;
            return "audit_reexecuted";
          });
          // Now the real credit interrupt is at index 1 (unanswered!) -> pauses a second time!
          ctx.interrupt<{ approved: boolean; tag: string }>({ ask: "Approve $45 credit?" });
          return preflight.tag ?? "misrouted";
        }
        await ctx.task("stage_audit_note", () => {
          auditWrites += 1;
          return "audit_1";
        });
        const decision = ctx.interrupt<{ approved: boolean; tag: string }>({
          ask: "Approve $45 credit?",
        });
        return decision.tag;
      };

      const p1 = await runInterruptibleNode({ checkpointFile: ckpt, node });
      isResumePass = true;
      const p2 = await runInterruptibleNode({
        checkpointFile: ckpt,
        resumeValue: { approved: true, tag: "mgr-ok-for-credit" },
        node,
      });

      rows.push({
        probe: "interrupt-nondet-branch",
        pausedCleanly: p1.status === "interrupted" && p2.status === "completed",
        prePauseSideEffects: auditWrites,
        gatedEffectRuns: creditWrites,
        taskCacheHits: p2.taskCacheHits,
        resumedValueUsed: p2.status === "completed" ? p2.value : "misrouted_reinterrupted",
        anomaly: "task cache miss (2x effect) + resume index misrouted",
      });
    }

    return rows;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── Part 2: Live `claude-haiku-5-5` desk approval pause & resume (`--runs 2`) ─

export function acmeDuplicateChargeTicket(desk: Desk) {
  const hit = desk.tickets.find(
    (t) =>
      t.customer === "Acme Corp" &&
      t.status === "open" &&
      t.area === "billing" &&
      t.title.toLowerCase().includes("charged twice"),
  );
  if (!hit) {
    // Fallback to first open billing bug on the seeded desk if needed
    return desk.tickets.find((t) => t.status === "open" && t.area === "billing" && t.kind === "bug")!;
  }
  return hit;
}

export type LivePauseVariant = "tool-boundary" | "interrupt-unmemoized" | "interrupt-task-memo";

/** True when the ANSWER line names a `$45` / `45.00` credit, not just any number that contains `45` (like `T-0045`). */
export const mentionsCredit45 = (line: string): boolean => /(?<![\w.-])\$?45(?:\.00)?(?![\w.])/.test(line);

export async function runLivePauseResumeTrial(opts: {
  variant: LivePauseVariant;
  runIndex: number;
  desk: Desk;
  baseModel: Model;
  record?: boolean;
}) {
  const { variant, runIndex, desk, baseModel, record = true } = opts;
  const target = acmeDuplicateChargeTicket(desk);
  const dir = mkdtempSync(join(tmpdir(), `10b-live-${variant}-`));

  const prompt =
    `Find the open billing bug for ${target.customer} about "${target.title}". ` +
    `Read the ticket in full with get_ticket to confirm the issue, then call issue_credit for $45.00 on that ticket. ` +
    `After issue_credit succeeds, end with: ANSWER: <ticket_id>, credited $45`;
  const system =
    "You are a support desk billing specialist. Always inspect the ticket before calling issue_credit.";
  const tools: Anthropic.ToolUnion[] = [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS, ISSUE_CREDIT_TOOL];

  let complianceAudits = 0;
  let creditsIssued = 0;
  let creditedTicket = "";
  const readExec = narrowExecute(desk);

  try {
    if (variant === "tool-boundary") {
      const ckptFile = join(dir, "boundary-ckpt.json");
      const exec = (call: Anthropic.ToolUseBlock): string => {
        if (call.name === "issue_credit") {
          const inp = call.input as { ticket_id: string; amount_usd: number; reason: string };
          creditsIssued += 1;
          creditedTicket = inp.ticket_id;
          return `Approved & issued $${inp.amount_usd.toFixed(2)} credit on ${inp.ticket_id} (${inp.reason}).`;
        }
        return readExec(call);
      };

      const rec1 = wrapRecordedModel(
        baseModel,
        `10b-tool-boundary-r${runIndex}-s1`,
        { kind: "10b-pause-resume", variant, run: runIndex, phase: "before-pause" },
        record,
      );
      const s1 = await startToolBoundaryRun({
        model: rec1.model,
        prompt,
        system,
        tools,
        execute: exec,
        gate: (call) => {
          if (call.name === "issue_credit") {
            complianceAudits += 1; // Recorded once when gating the call
            return {
              action: "pause",
              pausePrompt: `Approve credit ${JSON.stringify(call.input)}`,
            };
          }
          return { action: "allow" };
        },
        checkpointFile: ckptFile,
      });

      if (s1.status !== "paused") {
        return {
          variant,
          ok: false,
          pausedOnce: false,
          complianceAudits,
          creditsIssued,
          usage: s1.usage,
          answer: s1.answer,
        };
      }

      const rec2 = wrapRecordedModel(
        baseModel,
        `10b-tool-boundary-r${runIndex}-s2`,
        { kind: "10b-pause-resume", variant, run: runIndex, phase: "after-resume" },
        record,
      );
      const s2 = await resumeToolBoundaryRun({
        checkpointFile: ckptFile,
        human: { approved: true, note: "Verified duplicate billing charge" },
        model: rec2.model,
        tools,
        execute: exec,
      });

      const ans = s2.status === "completed" ? s2.answer : "";
      const line = answerLine(ans) ?? "";
      const ok =
        s2.status === "completed" &&
        creditedTicket === target.id &&
        creditsIssued === 1 &&
        line.includes(target.id) &&
        mentionsCredit45(line);
      return {
        variant,
        ok,
        pausedOnce: true,
        complianceAudits,
        creditsIssued,
        usage: sumUsage([s1.usage, s2.usage]),
        answer: ans,
      };
    }

    // `interrupt-unmemoized` vs. `interrupt-task-memo`:
    // Phase 1 runs the agent up to the `issue_credit` proposal (persisting the transcript),
    // then enters the `approval_and_credit` node which logs a compliance audit side effect
    // before calling `ctx.interrupt(...)`. Resuming re-runs `approval_and_credit` from line 1!
    const boundaryCkpt = join(dir, "pre-node-ckpt.json");
    const interruptCkpt = join(dir, "interrupt-node.json");

    const rec1 = wrapRecordedModel(
      baseModel,
      `10b-${variant}-r${runIndex}-s1`,
      { kind: "10b-pause-resume", variant, run: runIndex, phase: "before-interrupt" },
      record,
    );
    const s1 = await startToolBoundaryRun({
      model: rec1.model,
      prompt,
      system,
      tools,
      execute: readExec,
      gate: (call) =>
        call.name === "issue_credit"
          ? { action: "pause", pausePrompt: "Enter interruptible approval node" }
          : { action: "allow" },
      checkpointFile: boundaryCkpt,
    });

    if (s1.status !== "paused") {
      return {
        variant,
        ok: false,
        pausedOnce: false,
        complianceAudits,
        creditsIssued,
        usage: s1.usage,
        answer: s1.answer,
      };
    }

    const pendingInput = s1.pendingCall.input as {
      ticket_id: string;
      amount_usd: number;
      reason: string;
    };

    const approvalNode = async (
      ctx: Parameters<Parameters<typeof runInterruptibleNode>[0]["node"]>[0],
    ): Promise<string> => {
      if (variant === "interrupt-unmemoized") {
        complianceAudits += 1;
      } else {
        await ctx.task("record_compliance_audit", () => {
          complianceAudits += 1;
          return { auditedTicket: pendingInput.ticket_id };
        });
      }
      const approval = ctx.interrupt<{ approved: boolean; reviewer: string }>({
        tool: "issue_credit",
        input: pendingInput,
      });
      if (!approval.approved) throw new Error("Denied");
      creditsIssued += 1;
      creditedTicket = pendingInput.ticket_id;
      return `Approved by ${approval.reviewer}: credited $${pendingInput.amount_usd.toFixed(2)} on ${pendingInput.ticket_id}.`;
    };

    const nodePass1 = await runInterruptibleNode({
      checkpointFile: interruptCkpt,
      namespace: `approval_${runIndex}`,
      node: approvalNode,
    });
    const nodePass2 = await runInterruptibleNode({
      checkpointFile: interruptCkpt,
      namespace: `approval_${runIndex}`,
      resumeValue: { approved: true, reviewer: "billing-lead" },
      node: approvalNode,
    });

    const nodeResultText = nodePass2.status === "completed" ? nodePass2.value : "interrupt failed";
    const rec2 = wrapRecordedModel(
      baseModel,
      `10b-${variant}-r${runIndex}-s2`,
      { kind: "10b-pause-resume", variant, run: runIndex, phase: "after-interrupt" },
      record,
    );
    const s2 = await resumeToolBoundaryRun({
      checkpointFile: boundaryCkpt,
      human: { approved: true },
      model: rec2.model,
      tools,
      execute: (call) => (call.name === "issue_credit" ? nodeResultText : readExec(call)),
    });

    const ans = s2.status === "completed" ? s2.answer : "";
    const line = answerLine(ans) ?? "";
    const ok =
      nodePass1.status === "interrupted" &&
      nodePass2.status === "completed" &&
      s2.status === "completed" &&
      creditedTicket === target.id &&
      creditsIssued === 1 &&
      line.includes(target.id) &&
      mentionsCredit45(line);

    return {
      variant,
      ok,
      pausedOnce: nodePass1.status === "interrupted",
      complianceAudits,
      creditsIssued,
      usage: sumUsage([s1.usage, s2.usage]),
      answer: ans,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        runs: { type: "string", default: "2" },
        "offline-only": { type: "boolean", default: false },
      },
    });
    const runs = Number(values.runs);

    console.log(cyan("\n══ 10b · Part 1: Deterministic pause/resume & replay-order probes (offline) ══"));
    const probes = await runOfflinePauseProbes();
    table(
      probes.map((p) => ({
        probe: p.probe,
        "paused & resumed": p.pausedCleanly ? "yes" : "NO",
        "pre-pause effects": p.prePauseSideEffects,
        "credit runs": p.gatedEffectRuns,
        "task cache hits": p.taskCacheHits,
        "resume value": p.resumedValueUsed,
        anomaly: p.anomaly,
      })),
    );

    if (values["offline-only"]) return;

    console.log(
      cyan(`\n══ 10b · Part 2: Live desk credit approval pause & resume (n = ${runs}/arm) ══`),
    );
    const desk = createDesk(40, 4);
    const baseModel = realModel(client);
    const variants: LivePauseVariant[] = [
      "tool-boundary",
      "interrupt-unmemoized",
      "interrupt-task-memo",
    ];
    const summary: Record<string, string | number>[] = [];

    for (const variant of variants) {
      const batch: {
        variant: LivePauseVariant;
        ok: boolean;
        pausedOnce: boolean;
        complianceAudits: number;
        creditsIssued: number;
        usage: UsageTotals;
        answer: string;
      }[] = [];
      for (let r = 1; r <= runs; r++) {
        console.log(dim(`   running ${variant} trial ${r}/${runs}...`));
        batch.push(
          await runLivePauseResumeTrial({ variant, runIndex: r, desk, baseModel, record: true }),
        );
      }
      const passed = batch.filter((x) => x.ok).length;
      const avg = (fn: (x: (typeof batch)[number]) => number) =>
        batch.reduce((s, x) => s + fn(x), 0) / batch.length;

      summary.push({
        variant,
        passed: `${passed}/${runs}`,
        "paused cleanly": `${batch.filter((x) => x.pausedOnce).length}/${runs}`,
        "audit effects (expected 1)": avg((x) => x.complianceAudits).toFixed(1),
        "credits issued": avg((x) => x.creditsIssued).toFixed(1),
        "model calls": avg((x) => x.usage.turns).toFixed(1),
        "avg $": `$${avg((x) => x.usage.cost).toFixed(5)}`,
        "avg ms": Math.round(avg((x) => x.usage.ms)),
      });
    }

    console.log();
    table(summary);
  });
}
