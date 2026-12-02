# Vocabulary: people's words vs. the data's

**The question:** a customer says "Juniper", "account AC-7731" or "timing
out". The data says `area: export`, `customer: Etna Foods`, and "timed out" /
"timeout" / "times out". Where does the translation live?

**Short answer:** put in the prompt what the model *doesn't know it doesn't
know* (how your data words things), put behind a tool what it will recognize
as unfamiliar (product names, codes), and let code do anything with one
right answer (formats).

## Options

| | use it when | avoid it when | cost |
|---|---|---|---|
| **Nothing** | The words are everyday ones ("signing in", "unresolved"). The model translates those itself. | Any private name or code. The model fails either safely ("couldn't find AC-7731") or silently (a confident "0" for Juniper). | none |
| **Glossary in the prompt** | It's small, or it describes how your data words things. Best accuracy and fewest turns. | It's big and uncached: every token is sent on every turn. | grows with its size × turns. Uncached, it stops being cheapest at roughly 1,600 tokens (an estimate from two batches). Cache it (see [caching](caching.md)). |
| **Lookup tool** | It's big, and its entries look unfamiliar (product names, account codes, jargon), so the model knows to look them up. | The term looks like plain English. The model never looked up "timing out", and missed "times out". | flat, whatever the glossary's size |
| **Forgiving tools** (take people's words and say how they read them) | The mapping has one right answer that code can compute: ID formats, field values, every wording of a phrase. | You can't say how you read the input. A silent guess is worse than an error. | none extra, but a word only resolves in the field it's given |
| **Hard retrieve-before-use gate** (`retrieve_knowledge` required by a `before` hook before domain tools run) | Many specialist roles share a large (`300+` entry) glossary, or models skip optional lookup tools. Startup prompt stays small (`~2.3k` vs. `~19.9k` tokens) and lookup is guaranteed in code. | Single-turn tasks that never needed the glossary: every run pays the retrieval step. | flat per run. At 346 terms across 3 specialist roles, 14% less than a cached prompt over 10 batches, and about 3% less with a warm cache and no retry loop (`q-003`) |
| **Ephemeral FTS5 + Claim-hash stamps** (`node:sqlite` `porter unicode61` index per call + scoped collision tags) | Large multi-tenant glossaries and customer notes where roles differ in `tools` and notes can drift from live state. Stemming catches word forms (`"freeze"` → `"freezing up"`). | Models that ignore optional search tools on everyday-looking words (*revisit on small local models*). | lowest measured at 346 terms: `$0.0964` vs. `$0.1145` for the cached prompt over 60 runs (15% less, `q-003`), and about 3% less with a warm cache and no retry loop |

## If cost doesn't matter

For **one agent role** with a stable `tools` list, put the glossary in the
prompt with explicit scope-override tags (`OVERRIDES GLOBAL`), cache it, and
keep forgiving tools as well.

*Updated after Phase 3 Slice 1:* When **several specialist agents** carry
different `tools` lists (`sales-handoff`, `bug-report`, `workflow-suggest`),
Anthropic's `tools → system → messages` cache order creates a **separate cache
prefix per role**, multiplying cold cache writes on a large `system` glossary
(`~19.9k` tokens × 3 roles). With all 346 terms in view, the model also
doubted a legitimate 0-hit ticket search and searched again: 5–14 tool calls
against 5–9 for the retrieval designs (`q-003`). On-demand scoped retrieval
(`fts5-claims`, `retrieve-gate`) cut startup tokens `8.5×`.

*Changed 2026-12-02 (`q-003`, 10 runs per arm per scenario):* the retrieval
designs cost **14–15%** less per run than cached `scoped-prompt`, not 31%,
at the same pass rate (60/60 each). `q-002`'s 31% came from 2 batches, and
the first batch, where each role writes its cache, costs about 50% more:
weighted like `q-002`, `q-003`'s numbers give 29%. The saving comes from
those cache writes and the retry loops: with a warm cache and no retry loop,
the designs were about 3% apart. So retrieval saves more the more often a role's cache goes cold and
the more a task invites searching again. A single busy role on tasks that
don't retry pays about the same either way. The earlier text also read
`123.7k` cumulative input tokens as crossing a 100K long-prompt pricing
tier. That sum covers every request in the run, and no single request came
near 100K.

## Rules either way

- **Formats belong in code, from one source.** When you own both sides,
  generate the format and parse it with the same code (`formatId` /
  `parseId` in `envs/desk/desk.ts`), and test that they round-trip. Shared
  code keeps the running system in step. It doesn't fix data already stored.
- **Aliases are data, and renaming a stored value is a migration.** Adding
  "Juniper Pro" is an edit to `glossary.json`. Renaming `export` changes the
  tickets, the schemas, the glossary and every trace that says `export`.
- **Test the glossary against the data.** A contract test catches a value
  that doesn't exist, a wording no record uses, or a word listed twice. It
  can't catch a mapping that's wrong but valid ("Juniper" → `billing`), or a
  wording that's missing.
- **Record the glossary's version in each trace's `env`,** so you can tell
  which glossary a run saw.
- **When a forgiving tool can't read a word, say where it belongs.** "Can't
  tell what customer 'Juniper' means" cost the model extra turns. "Juniper
  means area = export" would have saved them.
- **Make the gap visible.** A structured answer with a null and a list of
  assumptions turned "0" into "treated Juniper as a customer name": something
  a harness can act on (see [schemas](schemas.md)).

## Evidence

- [05a · Glossary](../../lessons/05-context/README.md#a--glossary): four
  placements × five questions × 3 runs, and the 300-entry filler runs.
- [04b · Errors](../../lessons/04-tool-design/README.md#b--errors): "ticket 12"
  vs. `T-0012`, and forgiving vs. helpful errors.
- [05c · Structured outputs](../../lessons/05-context/README.md#c--structured-outputs):
  what the answer says when the model doesn't know a word.
- [Phase 3 · Slice 1 Knowledge Comparison](../../field/customer-ops/README.md#slice-1-comparison-knowledge-scopes-346-term-glossary--stale-claims-compare-knowledgets):
  4 arms (`raw-concat`, `scoped-prompt`, `retrieve-gate`, `fts5-claims`) × 6
  scenarios × 2 batches (`48` runs) at 346 terms across 3 specialist roles.
- [Slice 1 rerun, `q-003`](../../field/customer-ops/README.md#rerun-at-10-batches-q-003):
  the same comparison at 10 batches (`240` runs, `claude-haiku-5-5`,
  harness `12292d0119ee`, 2026-12-02), with the cost split into cold and
  warm batches and by scenario.

**Revisit when:** running `fts5-claims` vs. `retrieve-gate` on a small local
model (`gemma4:e2b`, lesson 08) where optional `search_knowledge` compliance may
drop without `retrieve-gate`'s hard `before` hook, or when stale notes describe
un-instrumented facts that no live tool call contradicts. Also when the
scenarios get harder than Slice 1's six (every `q-003` run passed, so they
can't show an accuracy gap), or when a role's cache hit rate differs much
from 9 warm batches in 10.
