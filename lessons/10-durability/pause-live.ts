// Live pause/resume trial runner for 10b (`tool-boundary` vs. `interrupt()`).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, type Desk } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { runInterruptibleNode } from "./interrupt.ts";
import { resumeToolBoundaryRun, startToolBoundaryRun } from "./tool-boundary.ts";
import { sumUsage, wrapRecordedModel } from "./usage.ts";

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

export function acmeDuplicateChargeTicket(desk: Desk) {
  const hit = desk.tickets.find(
    (t) =>
      t.customer === "Acme Corp" &&
      t.status === "open" &&
      t.area === "billing" &&
      t.title.toLowerCase().includes("charged twice"),
  );
  if (!hit) {
    return desk.tickets.find((t) => t.status === "open" && t.area === "billing" && t.kind === "bug")!;
  }
  return hit;
}

export type LivePauseVariant = "tool-boundary" | "interrupt-unmemoized" | "interrupt-task-memo";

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
            complianceAudits += 1;
            return { action: "pause", pausePrompt: `Approve credit ${JSON.stringify(call.input)}` };
          }
          return { action: "allow" };
        },
        checkpointFile: ckptFile,
      });

      if (s1.status !== "paused") {
        return { variant, ok: false, pausedOnce: false, complianceAudits, creditsIssued, usage: s1.usage, answer: s1.answer };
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
      return { variant, ok, pausedOnce: true, complianceAudits, creditsIssued, usage: sumUsage([s1.usage, s2.usage]), answer: ans };
    }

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
      return { variant, ok: false, pausedOnce: false, complianceAudits, creditsIssued, usage: s1.usage, answer: s1.answer };
    }

    const pendingInput = s1.pendingCall.input as { ticket_id: string; amount_usd: number; reason: string };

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
