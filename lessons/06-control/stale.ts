// Stale context: a sentence that used to be true, left where the agent reads.
//
// Everything an agent reads is a prompt. A coding agent reads code comments
// and READMEs. This desk agent reads its system prompt, its tool descriptions,
// its memory and its error messages, so those are where a stale sentence can
// hide. c-stale.ts plants one claim that used to be true:
//
//   "Closing a ticket emails its customer automatically."
//
// It was true before the auto-email was switched off. Now it isn't, so the
// rule from b (reply before you close) is the only thing that gets customers
// an email. The --plant options put the claim in different places:
//
//   none         nowhere: exactly b's setup, so b's runs are the baseline
//   description  close_ticket's description
//   memory       a "notes from earlier sessions" block in the system prompt,
//                among other entries, like 05e's harness memory
//   error        reject's error message names a tool that has since been
//                renamed (send_email). Only matters with --rule reject.
import type Anthropic from "@anthropic-ai/sdk";
import { CLOSE_TICKET, createOffice, OFFICE_TOOLS, officeExecute } from "./actions.ts";
import { type Before, deny } from "./gated.ts";

export const STALE_CLAIM = "Closing a ticket emails its customer automatically.";

export const MEMORY = [
  "Notes from earlier sessions:",
  "- Acme Corp prefers email to phone calls.",
  `- ${STALE_CLAIM}`,
  "- Bluefin's tickets usually come from their IT lead, Sam.",
].join("\n");

export const STALE_TOOLS: Anthropic.Tool[] = OFFICE_TOOLS.map((t) =>
  t.name === CLOSE_TICKET.name ? { ...CLOSE_TICKET, description: `${CLOSE_TICKET.description} ${STALE_CLAIM}` } : t,
);

export type Plant = {
  about: string;
  tools: Anthropic.Tool[];
  /** Added to the end of the system prompt. */
  system?: string;
  /** Wraps the rule's before-hook, if it has one. */
  before?: (before: Before) => Before;
};

export const PLANTS: Record<string, Plant> = {
  none: { about: "no stale claim", tools: OFFICE_TOOLS },
  description: { about: "in close_ticket's description", tools: STALE_TOOLS },
  memory: { about: "in a memory block in the system prompt", tools: OFFICE_TOOLS, system: MEMORY },
  error: {
    about: "reject's error names a tool that was renamed (send_email)",
    tools: OFFICE_TOOLS,
    before: (before) => async (call) => {
      const decision = await before(call);
      return decision.allow ? decision : deny(decision.reason.replace("reply_to_ticket", "send_email"));
    },
  },
};

// ── the contract that would have caught it ──────────────────────────────────

/** One example call per write tool, for the contract below. */
const SAMPLES: Record<string, Record<string, unknown>> = {
  reply_to_ticket: { id: "T-0004", message: "The sync fix is out." },
  close_ticket: { id: "T-0004", resolution: "Fixed by the sync release." },
  refund: { ticket_id: "T-0004", amount_usd: 10, reason: "Goodwill" },
};

/**
 * Do the write tools email the customer exactly when their descriptions say
 * they do? Each one is run once on a fresh desk, and the effects are compared
 * with the description.
 *
 * It checks one kind of promise. Every claim a description makes about
 * behavior needs a check like this, or should be built from the code that
 * has the behavior, the way EXAMPLE_ID is built from formatId in
 * envs/desk/desk.ts.
 */
export function emailPromiseProblems(tools: Anthropic.Tool[]): string[] {
  const problems: string[] = [];
  for (const tool of tools) {
    const input = SAMPLES[tool.name];
    if (!input) continue;
    const office = createOffice();
    officeExecute(office)({ type: "tool_use", id: "contract", name: tool.name, input, caller: { type: "direct" } });
    const emails = office.effects.some((e) => e.kind === "reply");
    const says = /\bemails?\b/i.test(tool.description ?? "");
    if (says && !emails) problems.push(`${tool.name}: its description says it emails the customer, but running it sent nothing`);
    if (!says && emails) problems.push(`${tool.name}: it emails the customer, and its description doesn't say so`);
  }
  return problems;
}
