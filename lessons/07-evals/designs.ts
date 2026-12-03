// The harnesses under test. A design is a system prompt, the tools the model
// gets and how their calls run against a desk. eval.ts runs a case with a
// design and grades the answer, and each lettered script names the designs
// it compares: lesson 04c's three to start, then one change each for
// stage 2's variants, the way out (g), the tool count (h) and the ablation (i).
import type Anthropic from "@anthropic-ai/sdk";
import { type Desk, deskFiles } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, LIST_TICKETS, NARROW_TOOLS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import type { ExecuteBlocks } from "../../kit/anthropic/loop.ts";
import { createShell } from "../../kit/shell.ts";
import { decoyExecute, decoyTools, deferred, FIND_TOOLS } from "./decoys.ts";
import {
  bareErrorsExecute,
  CANNOT_ANSWER,
  COUNT_TICKETS_LIMITS,
  COUNT_TICKETS_TITLES,
  describedAs,
  FUZZY_SEARCH,
  fuzzyExecute,
  GET_TICKET_TITLED,
  noCountExecute,
  TERSE,
  TICKET_FIELDS,
  undescribed,
  unstrict,
  WAY_OUT_LINE,
  wayOutCall,
} from "./variants.ts";

export type Design = {
  about: string;
  tools: Anthropic.ToolUnion[];
  system: string;
  execute: (desk: Desk) => ExecuteBlocks;
  /** End the run on this reply, before its tools run: the way-out tool (g) is an output channel, never executed. */
  stopWhen?: (response: Anthropic.Message) => string | undefined;
  /** Ask the API to cache the prompt (top-level cache_control). Every tool-count arm (h) does, the control included. */
  cache?: boolean;
  /** The thinking setting, if not THINKING. One ablation arm (i) turns thinking off. */
  thinking?: Anthropic.ThinkingConfigParam;
};

const SYSTEM = "You answer questions about a support desk with 40 tickets, using your tools.";

/** How many tickets a case's desk has when it doesn't say. */
export const DEFAULT_DESK = 40;

/**
 * A design's system prompt, for a desk of `size` tickets. The designs are
 * written for 40, and a 40-ticket run sends exactly what it always did, so
 * every earlier trace still replays. Any other size changes only the count.
 */
export function systemFor(system: string, size: number): string {
  if (size === DEFAULT_DESK) return system;
  const phrase = `with ${DEFAULT_DESK} tickets`;
  if (!system.includes(phrase)) throw new Error(`the system prompt doesn't say "${phrase}", so it can't be fitted to ${size} tickets`);
  return system.replace(phrase, `with ${size} tickets`);
}

/** Lesson 04c's three tool designs, as harnesses to evaluate. */
export const DESIGNS: Record<string, Design> = {
  narrow: { about: "list_tickets, get_ticket, search_tickets", tools: NARROW_TOOLS, system: SYSTEM, execute: narrowExecute },
  task: {
    about: "count_tickets and get_ticket: built for counting, with no search",
    tools: [COUNT_TICKETS, GET_TICKET],
    system: SYSTEM,
    execute: narrowExecute,
  },
  bash: {
    about: "Anthropic's bash tool over the tickets as files (kit/shell.ts)",
    tools: [{ type: "bash_20250124", name: "bash" }],
    system: `${SYSTEM} The tickets are Markdown files in ./tickets/, one file per ticket.`,
    execute: (desk) => {
      const shell = createShell(deskFiles(desk), "/desk");
      return (call) => {
        const input = call.input as { command?: string; restart?: boolean };
        if (input.restart) {
          shell.restart();
          return "Shell restarted.";
        }
        return shell.run(input.command ?? "");
      };
    },
  },

  // Stage 2's variants: one change each (variants.ts).
  fuzzy: {
    about: "narrow, with a search that matches words in any form",
    tools: [LIST_TICKETS, GET_TICKET, FUZZY_SEARCH],
    system: SYSTEM,
    execute: fuzzyExecute,
  },
  "task-titled": {
    about: "task, with get_ticket saying a ticket has a title",
    tools: [COUNT_TICKETS, GET_TICKET_TITLED],
    system: SYSTEM,
    execute: narrowExecute,
  },
  "task-limits": {
    about: "task, with count_tickets saying what it can't group by",
    tools: [COUNT_TICKETS_LIMITS, GET_TICKET],
    system: SYSTEM,
    execute: narrowExecute,
  },
  "task-schema": {
    about: "task, with the system prompt saying what a ticket holds",
    tools: [COUNT_TICKETS, GET_TICKET],
    system: `${SYSTEM} ${TICKET_FIELDS}`,
    execute: narrowExecute,
  },
  "task-groups": {
    about: "task, with count_tickets able to group by title",
    tools: [COUNT_TICKETS_TITLES, GET_TICKET],
    system: SYSTEM,
    execute: narrowExecute,
  },
  "narrow-terse": {
    about: "narrow, with each tool's description cut to a few words",
    tools: [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS].map((t) => describedAs(t, TERSE[t.name] as string)),
    system: SYSTEM,
    execute: narrowExecute,
  },
  "narrow-bare": {
    about: "narrow, with no tool descriptions at all",
    tools: [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS].map(undescribed),
    system: SYSTEM,
    execute: narrowExecute,
  },
  "task-terse": {
    about: "task, with each tool's description cut to a few words",
    tools: [COUNT_TICKETS, GET_TICKET].map((t) => describedAs(t, TERSE[t.name] as string)),
    system: SYSTEM,
    execute: narrowExecute,
  },

  // A sanctioned way out (g): the same words, in the system prompt or as a tool.
  "narrow-out-prompt": {
    about: "narrow, with the system prompt saying how to decline when the tools can't answer",
    tools: NARROW_TOOLS,
    system: `${SYSTEM} ${WAY_OUT_LINE}`,
    execute: narrowExecute,
  },
  "narrow-out-tool": {
    about: "narrow, plus a cannot_answer tool that ends the run",
    tools: [...NARROW_TOOLS, CANNOT_ANSWER],
    system: SYSTEM,
    execute: narrowExecute,
    stopWhen: (r) => (wayOutCall(r) ? "cannot_answer" : undefined),
  },
  "task-out-prompt": {
    about: "task, with the system prompt saying how to decline when the tools can't answer",
    tools: [COUNT_TICKETS, GET_TICKET],
    system: `${SYSTEM} ${WAY_OUT_LINE}`,
    execute: narrowExecute,
  },
  "task-out-tool": {
    about: "task, plus a cannot_answer tool that ends the run",
    tools: [COUNT_TICKETS, GET_TICKET, CANNOT_ANSWER],
    system: SYSTEM,
    execute: narrowExecute,
    stopWhen: (r) => (wayOutCall(r) ? "cannot_answer" : undefined),
  },

  // Ablation (i): narrow with one part taken out. narrow-bare (no tool descriptions) is stage 2's.
  "narrow-no-system": { about: "narrow, with no system prompt", tools: NARROW_TOOLS, system: "", execute: narrowExecute },
  "narrow-no-count": { about: "narrow, with lists that don't start with their count", tools: NARROW_TOOLS, system: SYSTEM, execute: noCountExecute },
  "narrow-bare-errors": { about: "narrow, with errors cut to what went wrong, without what to try", tools: NARROW_TOOLS, system: SYSTEM, execute: bareErrorsExecute },
  "narrow-unstrict": { about: "narrow, with strict off on every tool", tools: NARROW_TOOLS.map(unstrict), system: SYSTEM, execute: narrowExecute },
  "narrow-no-thinking": { about: "narrow, with thinking turned off", tools: NARROW_TOOLS, system: SYSTEM, execute: narrowExecute, thinking: { type: "disabled" } },

  // Tool count (h): the narrow tools plus decoys (decoys.ts), with caching on in every arm.
  "tools-3": { about: "narrow, with caching on: the control for tool count", tools: NARROW_TOOLS, system: SYSTEM, execute: narrowExecute, cache: true },
  "tools-5": { about: "narrow plus 2 decoys, up front", tools: [...NARROW_TOOLS, ...decoyTools(2)], system: SYSTEM, execute: (desk) => decoyExecute(desk), cache: true },
  "tools-15": { about: "narrow plus 12 decoys, up front", tools: [...NARROW_TOOLS, ...decoyTools(12)], system: SYSTEM, execute: (desk) => decoyExecute(desk), cache: true },
  "tools-40": { about: "narrow plus 37 decoys, up front", tools: [...NARROW_TOOLS, ...decoyTools(37)], system: SYSTEM, execute: (desk) => decoyExecute(desk), cache: true },
  "tools-40-find": {
    about: "all 40 deferred behind find_tools, a hand-written search returning tool_reference blocks",
    tools: [FIND_TOOLS, ...[...NARROW_TOOLS, ...decoyTools(37)].map(deferred)],
    system: SYSTEM,
    execute: (desk) => decoyExecute(desk, { searchable: [...NARROW_TOOLS, ...decoyTools(37)] }),
    cache: true,
  },
  "tools-40-bm25": {
    about: "all 40 deferred behind the API's BM25 tool search",
    tools: [{ type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" }, ...[...NARROW_TOOLS, ...decoyTools(37)].map(deferred)],
    system: SYSTEM,
    execute: (desk) => decoyExecute(desk),
    cache: true,
  },
  "tools-40-masked": {
    about: "all 40 up front, with calls to the 37 decoys rejected by the harness",
    tools: [...NARROW_TOOLS, ...decoyTools(37)],
    system: SYSTEM,
    execute: (desk) => decoyExecute(desk, { mask: true }),
    cache: true,
  },
};
