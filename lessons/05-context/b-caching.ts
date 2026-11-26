// Prompt caching: pay for a repeated prefix once.
//
// a-glossary.ts's prompt placement sends the whole glossary on every request.
// Here the glossary has 300 filler entries (a prefix of about 11k tokens), and
// the five questions run one after another, the way many conversations share
// one system prompt. Each --cache variant marks the requests differently:
//
//   off        no cache markers: every token at the full input price
//   auto       top-level cache_control: the API puts the marker on the last block
//   system     a marker on the system prompt, so tools + system are cached
//   both       the system marker, plus top-level caching for the conversation
//   stamped    like system, but the prompt starts with the current time
//   shuffled   like system, but the tools come in a different order each request
//
//   ./run lessons/05-context/b-caching.ts --cache all
//   ./run lessons/05-context/b-caching.ts --cache system --detail     every request
//   ./run lessons/05-context/b-caching.ts --cache off,system --verbose   every tool call
//
// The last two are silent invalidators: nothing errors, the cache just never
// hits. When a variant reads nothing from the cache, the script compares that
// request with the one before it and prints where they first differ.
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { createDesk } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { main } from "../../kit/anthropic/client.ts";
import type { Request } from "../../kit/anthropic/fakes.ts";
import { measure, promptTokens, type Stats } from "../../kit/anthropic/measure.ts";
import { firstDifference } from "../../kit/diff.ts";
import { dim, table } from "../../kit/term.ts";
import { loadGlossary, renderGlossary, withFiller } from "./glossary.ts";
import { baseSystem, questions } from "./questions.ts";

const EPHEMERAL = { type: "ephemeral" } as const;
/** The system prompt as one text block with a cache marker on it. */
const marked = (text: string): Anthropic.TextBlockParam[] => [{ type: "text", text, cache_control: EPHEMERAL }];

/** Each variant rewrites the request the loop built, just before it's sent. */
const VARIANTS: Record<string, () => (request: Request) => Request> = {
  off: () => (r) => r,
  auto: () => (r) => ({ ...r, cache_control: EPHEMERAL }),
  system: () => (r) => ({ ...r, system: marked(r.system as string) }),
  both: () => (r) => ({ ...r, system: marked(r.system as string), cache_control: EPHEMERAL }),
  stamped: () => (r) => ({ ...r, system: marked(`Current time: ${new Date().toISOString()}\n\n${r.system}`) }),
  // Tools collected from a registry or a Set can come out in a different
  // order each time. Rotating them by one per request stands in for that.
  shuffled: () => {
    let n = 0;
    return (r) => {
      const tools = [...(r.tools ?? [])];
      const k = n++ % tools.length;
      return { ...r, system: marked(r.system as string), tools: [...tools.slice(k), ...tools.slice(0, k)] };
    };
  },
};

main(async () => {
  const { values } = parseArgs({
    options: {
      cache: { type: "string", default: "all" },
      filler: { type: "string", default: "300" },
      detail: { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
    },
  });
  const names = values.cache === "all" ? Object.keys(VARIANTS) : values.cache.split(",");
  for (const n of names) if (!VARIANTS[n]) throw new Error(`--cache must be all, or some of: ${Object.keys(VARIANTS).join(", ")}`);

  const desk = createDesk();
  const g = withFiller(loadGlossary(), Number(values.filler));
  const qs = questions(desk, g);
  const tools = [LIST_TICKETS, COUNT_TICKETS, GET_TICKET, SEARCH_TICKETS];

  // A line that's the same for every request in a variant, and different
  // between variants and between invocations. It doesn't stop caching within
  // a variant. It stops `both` from reading what `system` wrote, and a rerun
  // from reading the last run's entries, so every variant starts cold. In
  // production you'd want the opposite: one prefix for everyone, so everyone
  // shares one cache entry.
  const session = randomUUID().slice(0, 8);

  type Sent = { variant: string; question: string; turn: number; request: Request; usage: Anthropic.Usage };
  const sent: Sent[] = [];
  const rows = [];
  for (const variant of names) {
    const prepare = VARIANTS[variant]!();
    const system = `Session ${session}-${variant}.\n\n${baseSystem(desk)}\n\n${renderGlossary(g)}`;
    const runs: { ok: boolean; stats: Stats }[] = [];
    for (const [question, q] of Object.entries(qs)) {
      console.log(dim(`── ${variant}, ${question}`));
      const requests: Request[] = [];
      const stats = await measure({
        label: `caching-${variant}-${question}`,
        env: { kind: "desk", size: desk.tickets.length, cache: variant, question, glossary: g.version, terms: g.terms.length },
        prompt: q.prompt,
        system,
        tools,
        execute: narrowExecute(desk),
        maxTurns: 10,
        quiet: !values.verbose,
        prepare: (r) => {
          const p = prepare(r);
          requests.push(p);
          return p;
        },
      });
      stats.usage.forEach((usage, i) => sent.push({ variant, question, turn: i + 1, request: requests[i]!, usage }));
      runs.push({ ok: q.check(stats.answer).ok, stats });
    }
    const sum = (f: (s: Stats) => number) => runs.reduce((n, r) => n + f(r.stats), 0);
    const mine = sent.filter((s) => s.variant === variant);
    rows.push({
      cache: variant,
      right: `${runs.filter((r) => r.ok).length}/${runs.length}`,
      requests: mine.length,
      "read something": `${mine.filter((s) => (s.usage.cache_read_input_tokens ?? 0) > 0).length}/${mine.length}`,
      "prompt tokens": sum((s) => s.input),
      written: sum((s) => s.cacheWrite),
      read: sum((s) => s.cacheRead),
      "full price": sum((s) => s.input - s.cacheWrite - s.cacheRead),
      cost: sum((s) => s.cost),
    });
  }

  console.log();
  const off = rows.find((r) => r.cache === "off")?.cost;
  table(
    rows.map((r) => ({
      ...r,
      cost: `$${r.cost.toFixed(4)}`,
      ...(off ? { "vs off": `${Math.round((r.cost / off) * 100)}%` } : {}),
    })),
  );

  if (values.detail) {
    console.log();
    table(
      sent.map((s) => ({
        cache: s.variant,
        question: s.question,
        turn: s.turn,
        prompt: promptTokens(s.usage),
        written: s.usage.cache_creation_input_tokens ?? 0,
        read: s.usage.cache_read_input_tokens ?? 0,
        "full price": s.usage.input_tokens,
      })),
    );
  }

  // Where did the prefix change? For each variant with markers, find the
  // first request after the first that read nothing, and diff it against the
  // request before it in render order: tools, then system, then messages.
  console.log();
  for (const variant of names.filter((v) => v !== "off")) {
    const mine = sent.filter((s) => s.variant === variant);
    const i = mine.findIndex((s, k) => k > 0 && !(s.usage.cache_read_input_tokens ?? 0));
    if (i < 0) {
      console.log(`${variant}: every request after the first read from the cache.`);
      continue;
    }
    const [before, now] = [mine[i - 1]!, mine[i]!];
    const prefix = (r: Request) => ({ tools: r.tools, system: r.system, messages: r.messages });
    const diff = firstDifference(prefix(before.request), prefix(now.request));
    console.log(`${variant}: request ${i + 1} (${now.question}, turn ${now.turn}) read nothing from the cache.`);
    if (diff) {
      console.log(dim(`  It first differs from request ${i} at ${diff.path}:`));
      console.log(dim(`    before: ${diff.recorded.slice(0, 120)}`));
      console.log(dim(`    now:    ${diff.now.slice(0, 120)}`));
    }
  }
});
