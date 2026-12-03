// 09e's trace miner: it reads worker traces for repeated tool errors and
// workaround sequences, and proposes a tool or a check for each. Split out of
// e-trace-mining.ts in walls step 4f; the code is unchanged.
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine } from "../../envs/desk/desk.ts";
import { readTrace, type TraceRecord } from "../../kit/anthropic/trace.ts";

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
