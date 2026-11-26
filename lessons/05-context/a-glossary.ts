// Where should the translation from people's words to the data's live?
//
// People ask about "Juniper tickets" and "account AC-7731". The data says
// area = export and customer = Etna Foods. The glossary (glossary.json) knows
// the mapping. Each --placement puts it somewhere different:
//
//   none        no glossary: the model translates on its own, or guesses
//   prompt      the whole glossary in the system prompt, sent every turn
//   tool        a lookup_term tool the model can call when it wants to
//   forgiving   the tools take people's words and say how they read them
//
//   ./run lessons/05-context/a-glossary.ts --placement prompt --question juniper
//   ./run lessons/05-context/a-glossary.ts --placement all --question all --runs 3 --quiet
//   ./run lessons/05-context/a-glossary.ts --placement prompt,tool --filler 300 --quiet
//
// --filler adds account codes nobody asks about, to see what a bigger
// glossary costs in each place.
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, createDesk, type Desk } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { main } from "../../kit/anthropic/client.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { measure, type Stats } from "../../kit/anthropic/measure.ts";
import { dim, table } from "../../kit/term.ts";
import { type Glossary, loadGlossary, renderGlossary, withFiller } from "./glossary.ts";
import { baseSystem, questions } from "./questions.ts";
import { FORGIVING_TOOLS, forgivingExecute, LOOKUP_TERM, lookupResult } from "./tools.ts";

// ── placements ──────────────────────────────────────────────────────────────

type Placement = { system: string; tools: Anthropic.Tool[]; execute: Execute };

function placements(desk: Desk, g: Glossary): Record<string, Placement> {
  const base = baseSystem(desk);
  const narrow = [LIST_TICKETS, COUNT_TICKETS, GET_TICKET, SEARCH_TICKETS];
  const plain = narrowExecute(desk);
  return {
    none: { system: base, tools: narrow, execute: plain },
    prompt: { system: `${base}\n\n${renderGlossary(g)}`, tools: narrow, execute: plain },
    tool: {
      system: base,
      tools: [...narrow, LOOKUP_TERM],
      execute: (call) => (call.name === "lookup_term" ? lookupResult(g, (call.input as { phrase: string }).phrase) : plain(call)),
    },
    forgiving: { system: base, tools: FORGIVING_TOOLS, execute: forgivingExecute(desk, g) },
  };
}

// ── run ─────────────────────────────────────────────────────────────────────

main(async () => {
  const { values } = parseArgs({
    options: {
      placement: { type: "string", default: "all" },
      question: { type: "string", default: "all" },
      runs: { type: "string", default: "1" },
      filler: { type: "string", default: "0" },
      quiet: { type: "boolean", default: false },
    },
  });
  const desk = createDesk();
  const g = withFiller(loadGlossary(), Number(values.filler));
  const ps = placements(desk, g);
  const qs = questions(desk, g);
  const pick = (arg: string, all: Record<string, unknown>, flag: string) => {
    const names = arg === "all" ? Object.keys(all) : arg.split(",");
    for (const n of names) if (!all[n]) throw new Error(`--${flag} must be all, or some of: ${Object.keys(all).join(", ")}`);
    return names;
  };
  const placementNames = pick(values.placement, ps, "placement");
  const questionNames = pick(values.question, qs, "question");

  type Run = { placement: string; question: string; ok: boolean; expected: string; stats: Stats };
  const runs: Run[] = [];
  for (const placement of placementNames) {
    for (const question of questionNames) {
      for (let run = 1; run <= Number(values.runs); run++) {
        console.log(dim(`\n── ${placement}, ${question}, run ${run}`));
        const { system, tools, execute } = ps[placement]!;
        const stats = await measure({
          label: `glossary-${placement}-${question}`,
          env: { kind: "desk", size: desk.tickets.length, placement, question, glossary: g.version, terms: g.terms.length },
          prompt: qs[question]!.prompt,
          system,
          tools,
          execute,
          maxTurns: 10,
          quiet: values.quiet,
        });
        const { ok, expected } = qs[question]!.check(stats.answer);
        runs.push({ placement, question, ok, expected, stats });
      }
    }
  }

  // One row per placement and question, then one per placement.
  const summary = (rs: Run[], key: Record<string, string>) => {
    const turns = rs.map((r) => r.stats.turns);
    const [lo, hi] = [Math.min(...turns), Math.max(...turns)];
    const avg = (f: (s: Stats) => number) => Math.round(rs.reduce((n, r) => n + f(r.stats), 0) / rs.length);
    return {
      ...key,
      right: `${rs.filter((r) => r.ok).length}/${rs.length}`,
      turns: lo === hi ? lo : `${lo}–${hi}`,
      "first in": avg((s) => s.first),
      "avg in": avg((s) => s.input),
      cost: `$${rs.reduce((n, r) => n + r.stats.cost, 0).toFixed(4)}`,
    };
  };
  console.log();
  table(
    placementNames.flatMap((p) =>
      questionNames.map((q) => summary(runs.filter((r) => r.placement === p && r.question === q), { placement: p, question: q, probes: qs[q]!.probes })),
    ),
  );
  if (questionNames.length > 1) {
    console.log();
    table(placementNames.map((p) => summary(runs.filter((r) => r.placement === p), { placement: p })));
  }

  const wrong = runs.filter((r) => !r.ok);
  if (wrong.length) {
    console.log(dim("\nWrong answers. Read the trace to see why:"));
    for (const r of wrong) {
      const said = answerLine(r.stats.answer) ?? `(${r.stats.reason}, no ANSWER line)`;
      console.log(`${r.placement}/${r.question}: said ${said}; expected ${r.expected}\n  ${dim(r.stats.trace)}`);
    }
  }
});
