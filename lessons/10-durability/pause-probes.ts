// Deterministic pause/resume & non-deterministic branch probes for 10b.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runInterruptibleNode } from "./interrupt.ts";
import { resumeToolBoundaryRun, startToolBoundaryRun } from "./tool-boundary.ts";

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

    {
      let auditWrites = 0;
      let creditWrites = 0;
      const ckpt = join(dir, "interrupt-unmemo.json");
      const node = async (ctx: Parameters<Parameters<typeof runInterruptibleNode>[0]["node"]>[0]) => {
        auditWrites += 1;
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

    {
      let auditWrites = 0;
      const creditWrites = 0;
      let isResumePass = false;
      const ckpt = join(dir, "interrupt-nondet.json");

      const node = async (ctx: Parameters<Parameters<typeof runInterruptibleNode>[0]["node"]>[0]) => {
        if (isResumePass) {
          await ctx.task("refresh_quota", () => "refreshed");
          const preflight = ctx.interrupt<{ tag?: string }>({ ask: "Confirm quota refresh?" });
          await ctx.task("stage_audit_note", () => {
            auditWrites += 1;
            return "audit_reexecuted";
          });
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
