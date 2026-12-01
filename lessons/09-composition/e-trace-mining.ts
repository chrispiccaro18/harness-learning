// Trace-mining orchestrator & prototype -> production handoff.
//
// Demonstrates two core threads from docs/ecosystem.md:
//   1. Deterministic work becomes code (Thread 2): an orchestrator mines worker
//      traces for repeated tool errors and repeated workaround sequences, then
//      proposes a tool or check. Proposals are NEVER hot-installed mid-session
//      (mutating `tools` mid-session invalidates history & prompt caches, 01d);
//      instead they are evaluated between sessions against an eval suite and
//      gated for human approval.
//   2. Prototype -> production handoff (Thread 3): a loose prototyping worker
//      explores the desk and emits a machine-checkable `HandoffBundle` (rules +
//      deterministic checks + eval cases), not prose or prototype code. A gated
//      production worker then runs inside those hard checks.
//
//   ./run lessons/09-composition/e-trace-mining.ts
//   ./run lessons/09-composition/e-trace-mining.ts --runs 2
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import {
  answerLine,
  createDesk,
  type Desk,
  findIds,
  formatId,
  getTicket,
  listResult,
  parseId,
} from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { type Model, realModel, type Request } from "../../kit/anthropic/fakes.ts";
import { readTrace, type TraceRecord } from "../../kit/anthropic/trace.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { runSubagent } from "./orchestrator.ts";

// ── 1. Deterministic trace miner ────────────────────────────────────────────

export type HarnessProposal = {
  id: string;
  kind: "tool" | "check";
  title: string;
  pattern: string;
  occurrences: number;
  traceIds: string[];
  rationale: string;
  status: "proposed" | "verified_pending_approval" | "rejected";
};

/**
 * Mine a list of trace records for repeated worker friction:
 *  - Repeated `get_ticket` errors caused by bare/unformatted IDs (e.g. "12" vs "T-0012")
 *  - Repeated multi-call `search_tickets` retries for timeout wording variants
 *  - Repeated `ANSWER:` format omissions on final turns
 */
export function mineTraceRecords(records: TraceRecord[]): HarnessProposal[] {
  const proposals: HarnessProposal[] = [];

  // Track tool_use_id -> { name, input } across requests/responses
  const idErrorTraces = new Set<string>();
  let idErrorCount = 0;

  const searchRetryTraces = new Set<string>();
  let searchRetryCount = 0;

  const missingAnswerTraces = new Set<string>();
  let missingAnswerCount = 0;

  // Group records by trace_id (or "default")
  const byTrace = new Map<string, TraceRecord[]>();
  for (const r of records) {
    const key = r.trace_id ?? "trace";
    const list = byTrace.get(key) ?? [];
    list.push(r);
    byTrace.set(key, list);
  }

  for (const [traceId, recs] of byTrace) {
    const toolCallsById = new Map<string, { name: string; input: Record<string, unknown> }>();
    const searchQueries: string[] = [];

    for (const rec of recs) {
      // Collect tool_use calls from assistant messages in response
      for (const block of rec.response?.content ?? []) {
        if (block.type === "tool_use") {
          toolCallsById.set(block.id, {
            name: block.name,
            input: (block.input ?? {}) as Record<string, unknown>,
          });
          if (block.name === "search_tickets") {
            const q = String((block.input as { text?: string })?.text ?? "").toLowerCase();
            if (q) searchQueries.push(q);
          }
        }
      }

      // Inspect tool_result error blocks in subsequent requests
      const lastMsg = rec.request.messages[rec.request.messages.length - 1];
      if (lastMsg?.role === "user" && Array.isArray(lastMsg.content)) {
        for (const block of lastMsg.content) {
          if (block.type === "tool_result" && block.is_error) {
            const call = toolCallsById.get(block.tool_use_id);
            if (call?.name === "get_ticket") {
              const rawId = String(call.input.id ?? "");
              if (!/^T-\d{4}$/i.test(rawId) && /\d+/.test(rawId)) {
                idErrorCount++;
                idErrorTraces.add(traceId);
              }
            }
          }
        }
      }
    }

    // Repeated wording-variant searches in one run (e.g. "timeout" + "timed out" / "times out")
    const timeoutQueries = new Set(searchQueries.filter((q) => /time.?out|timed out|times out/i.test(q)));
    if (timeoutQueries.size >= 2) {
      searchRetryCount++;
      searchRetryTraces.add(traceId);
    }

    // Check final assistant response for ANSWER: line if prompt requested ANSWER:
    const firstUser = recs[0]?.request.messages[0];
    const askedForAnswer =
      typeof firstUser?.content === "string" && firstUser.content.includes("ANSWER:");
    const lastResp = recs[recs.length - 1]?.response;
    if (askedForAnswer && lastResp?.stop_reason === "end_turn") {
      const text = lastResp.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      if (!answerLine(text)) {
        missingAnswerCount++;
        missingAnswerTraces.add(traceId);
      }
    }
  }

  if (idErrorCount >= 1) {
    proposals.push({
      id: "prop-forgiving-get-ticket",
      kind: "tool",
      title: "Normalize ticket IDs inside get_ticket",
      pattern: "Repeated get_ticket is_error on unformatted IDs (e.g. '12' instead of 'T-0012')",
      occurrences: idErrorCount,
      traceIds: [...idErrorTraces],
      rationale: "Deterministic ID normalization belongs in tool code so workers do not burn error turns.",
      status: "proposed",
    });
  }

  if (searchRetryCount >= 1) {
    proposals.push({
      id: "prop-stem-search-tickets",
      kind: "tool",
      title: "Add word-form / stem matching to search_tickets",
      pattern: "Workers repeatedly issue 2+ search_tickets queries for timeout variants ('timeout', 'timed out', 'times out')",
      occurrences: searchRetryCount,
      traceIds: [...searchRetryTraces],
      rationale: "Matching word forms in search code eliminates wording-trap misses and redundant search calls.",
      status: "proposed",
    });
  }

  if (missingAnswerCount >= 1) {
    proposals.push({
      id: "prop-answer-line-check",
      kind: "check",
      title: "Enforce ANSWER: line with a post-run harness check",
      pattern: "Worker ended turn without required ANSWER: line",
      occurrences: missingAnswerCount,
      traceIds: [...missingAnswerTraces],
      rationale: "A deterministic check catches missing ANSWER lines before results reach the orchestrator.",
      status: "proposed",
    });
  }

  return proposals;
}

export function mineTraceFiles(files: string[]): HarnessProposal[] {
  const all = files.flatMap((f) => readTrace(f));
  return mineTraceRecords(all);
}

// ── 2. Invariant: never hot-install tools mid-session ───────────────────────

/**
 * Verify that `tools` never changed mid-session across a run's requests.
 * Mutating tools mid-session invalidates prompt caches and thinking blocks (01d).
 */
export function assertToolsStableAcrossSession(requests: Request[]): { stable: boolean; divergedAtTurn?: number } {
  if (requests.length <= 1) return { stable: true };
  const baseline = JSON.stringify(requests[0]!.tools ?? []);
  for (let i = 1; i < requests.length; i++) {
    if (JSON.stringify(requests[i]!.tools ?? []) !== baseline) {
      return { stable: false, divergedAtTurn: i + 1 };
    }
  }
  return { stable: true };
}

// ── 3. Prototype -> Production HandoffBundle & Between-Sessions Eval Gate ───

export type EvalCase = {
  id: string;
  prompt: string;
  grade: (answer: string, desk: Desk) => boolean;
};

/**
 * The handoff artifact from a prototyping agent / trace miner to a production
 * harness: rules, deterministic checks, and eval cases — NOT prototype code.
 */
export type HandoffBundle = {
  version: string;
  rules: string[];
  proposals: HarnessProposal[];
  evalCases: EvalCase[];
};

export function buildHandoffBundle(proposals: HarnessProposal[]): HandoffBundle {
  return {
    version: "09e-v1",
    rules: [
      "Normalize ticket IDs (e.g. '12' -> 'T-0012') inside get_ticket.",
      "Match timeout word forms ('timeout', 'timed out', 'times out') inside search_tickets.",
      "Require a final ANSWER: line on every worker report.",
    ],
    proposals,
    evalCases: [
      {
        id: "bare-id-lookup",
        prompt: "What is the status (open or closed) of ticket 12 and ticket 31?\nEnd with one line: ANSWER: T-0012=<status>, T-0031=<status>",
        grade(answer, desk) {
          const line = answerLine(answer) ?? "";
          const s12 = desk.byId.get("T-0012")!.status;
          const s31 = desk.byId.get("T-0031")!.status;
          return new RegExp(`T-0012\\s*[:=]\\s*${s12}`, "i").test(line) && new RegExp(`T-0031\\s*[:=]\\s*${s31}`, "i").test(line);
        },
      },
      {
        id: "timeout-word-forms",
        prompt:
          "List every open ticket about something timing out.\nEnd with one line: ANSWER: <space-separated IDs>",
        grade(answer, desk) {
          const expected = desk.tickets.filter((t) => t.status === "open" && desk.timeoutIds.has(t.id)).map((t) => t.id);
          const line = answerLine(answer) ?? "";
          const got = new Set(findIds(line));
          return expected.every((id) => got.has(id)) && got.size === expected.length;
        },
      },
    ],
  };
}

/** Improved ("candidate") tool executor implementing the mined proposals. */
export function candidateExecute(desk: Desk) {
  const base = narrowExecute(desk);
  return (call: Anthropic.ToolUseBlock): string => {
    const input = call.input as Record<string, string | null | undefined>;
    if (call.name === "get_ticket") {
      const raw = input.id ?? "";
      const n = parseId(raw);
      return getTicket(desk, n === undefined ? raw : formatId(n));
    }
    if (call.name === "search_tickets") {
      const text = (input.text ?? "").toLowerCase();
      const isTimeoutQuery = /time.?out|timed out|times out|timing out/.test(text);
      const hits = desk.tickets.filter((t) => {
        const hay = `${t.title}\n${t.body}`.toLowerCase();
        if (isTimeoutQuery) return /time.?out|timed out|times out|timing out/.test(hay);
        return hay.includes(text);
      });
      return listResult(hits, `containing "${input.text}" (word-form matched)`);
    }
    return base(call);
  };
}

/** Baseline ("terse") tool executor before the mined proposals are applied. */
export function baselineExecute(desk: Desk) {
  const base = narrowExecute(desk);
  return (call: Anthropic.ToolUseBlock): string => {
    if (call.name === "get_ticket") {
      const id = String((call.input as { id?: string }).id ?? "");
      const t = desk.byId.get(id);
      if (!t) throw new Error(`Not found: ${id}`);
      return base(call);
    }
    return base(call);
  };
}

export type EvalComparison = {
  arm: "baseline" | "candidate";
  passed: number;
  total: number;
  errors: number;
  calls: number;
  traces: string[];
  toolsStable: boolean;
};

export async function runBetweenSessionsEval(opts: {
  arm: "baseline" | "candidate";
  bundle: HandoffBundle;
  desk: Desk;
  model: Model;
  record?: boolean;
}): Promise<EvalComparison> {
  const { arm, bundle, desk, model, record = true } = opts;
  const tools: Anthropic.Tool[] = [
    LIST_TICKETS,
    arm === "baseline"
      ? {
          ...GET_TICKET,
          description: "Read one ticket in full by its ID.",
        }
      : {
          ...GET_TICKET,
          description: "Read one ticket in full by ID (accepts 'T-0012' or '12').",
        },
    arm === "baseline"
      ? {
          ...SEARCH_TICKETS,
          description: "Find tickets whose title or body contains exact text.",
        }
      : {
          ...SEARCH_TICKETS,
          description: "Find tickets whose title or body contains text (matches common word forms like timeout/timed out/times out).",
        },
  ];
  const execute = arm === "baseline" ? baselineExecute(desk) : candidateExecute(desk);

  let passed = 0;
  let errors = 0;
  let calls = 0;
  const traces: string[] = [];
  let toolsStable = true;

  for (const c of bundle.evalCases) {
    const seenRequests: Request[] = [];
    const res = await runSubagent({
      role: `${arm}-${c.id}`,
      depth: 1,
      model,
      prompt: c.prompt,
      system: "You are a support desk worker. Answer concisely and end with the exact ANSWER line.",
      tools,
      execute,
      maxTurns: 6,
      prepare: (req) => {
        seenRequests.push(structuredClone(req));
        return req;
      },
      traceLabel: `09e-${arm}-${c.id}`,
      env: { kind: "09e-trace-mining", arm, caseId: c.id },
      record,
    });
    if (!assertToolsStableAcrossSession(seenRequests).stable) toolsStable = false;
    if (c.grade(res.answer, desk)) passed++;
    errors += res.stats.errors;
    calls += res.stats.calls;
    if (res.trace) traces.push(res.trace);
  }

  return { arm, passed, total: bundle.evalCases.length, errors, calls, traces, toolsStable };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        runs: { type: "string", default: "2" },
      },
    });
    const runs = Number(values.runs);
    const desk = createDesk(40, 4);
    const model = realModel(client);
    const initialBundle = buildHandoffBundle([]);

    console.log(cyan(`1. Baseline worker runs (${runs} sweeps × ${initialBundle.evalCases.length} cases)`));
    const baseTraces: string[] = [];
    let basePass = 0;
    let baseTotal = 0;
    let baseErrors = 0;
    let baseCalls = 0;
    let baseStable = true;
    for (let i = 0; i < runs; i++) {
      const r = await runBetweenSessionsEval({ arm: "baseline", bundle: initialBundle, desk, model });
      basePass += r.passed;
      baseTotal += r.total;
      baseErrors += r.errors;
      baseCalls += r.calls;
      baseStable = baseStable && r.toolsStable;
      baseTraces.push(...r.traces);
    }

    console.log(cyan("\n2. Trace miner inspecting baseline worker traces"));
    const proposals = mineTraceFiles(baseTraces);
    if (proposals.length === 0) {
      console.log(dim("  No repeated friction patterns found in baseline traces."));
    } else {
      for (const p of proposals) {
        console.log(dim(`  [${p.kind}] ${p.title} — ${p.occurrences}x across ${p.traceIds.length} trace(s)`));
      }
    }

    const handoff = buildHandoffBundle(proposals);
    console.log(cyan(`\n3. Between-sessions eval gate: candidate tools (${runs} sweeps × ${handoff.evalCases.length} cases)`));
    let candPass = 0;
    let candTotal = 0;
    let candErrors = 0;
    let candCalls = 0;
    let candStable = true;
    for (let i = 0; i < runs; i++) {
      const r = await runBetweenSessionsEval({ arm: "candidate", bundle: handoff, desk, model });
      candPass += r.passed;
      candTotal += r.total;
      candErrors += r.errors;
      candCalls += r.calls;
      candStable = candStable && r.toolsStable;
    }

    const improved = candPass >= basePass && (candPass > basePass || candErrors < baseErrors || candCalls < baseCalls);
    for (const p of proposals) {
      p.status = improved ? "verified_pending_approval" : "rejected";
    }

    table([
      {
        arm: "baseline (pre-mine)",
        passed: `${basePass}/${baseTotal}`,
        "tool errors": baseErrors,
        "tool calls": baseCalls,
        "tools stable": baseStable ? "yes" : "NO",
      },
      {
        arm: "candidate (post-mine)",
        passed: `${candPass}/${candTotal}`,
        "tool errors": candErrors,
        "tool calls": candCalls,
        "tools stable": candStable ? "yes" : "NO",
      },
    ]);

    console.log(
      dim(
        `Handoff bundle ${handoff.version}: ${handoff.rules.length} rules, ${handoff.evalCases.length} eval cases, ` +
          `${proposals.length} proposal(s) -> ${improved ? "VERIFIED (awaiting human approval)" : "NOT IMPROVED (rejected)"}.`,
      ),
    );
  });
}
