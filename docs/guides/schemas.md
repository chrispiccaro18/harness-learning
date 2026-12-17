# Schemas: what the model can say

**The question:** tool inputs and final answers both have a shape. What
should it be, and how should the final answer come back?

**Short answer:** the schema decides what the model is *able* to say, so
make "none of these" and "I don't know" sayable. A text answer line too:
give it the words to decline. Make every field required
but nullable instead of optional. Use `output_config.format` when code reads
the answer.

## How the final answer comes back

| | use it when | avoid it when | measured |
|---|---|---|---|
| **A text line** (`ANSWER: …`) | Prototypes, or answers that people read. | Anything code acts on. A regex can't tell a hedge ("if you meant billing, it's Acme") from an answer. | 4 right, 6 didn't know, 5 wrong |
| **`output_config.format`**, with nullable fields and a doubts field | Code stores, routes or grades the answer. Works on every model with structured outputs, and was the cheapest structured option. | The model should choose between several kinds of ending (see the next row). | 5 / 6 / 4, and every wrong answer said why |
| **A final-answer tool** (strict) | Finishing is one action among several: answer, escalate, ask a clarifying question, each its own tool. | You only need JSON. It cost about a third more, the harness must stop on the call (`stopWhen`), and forcing it with `tool_choice` is a 400 on Opus 5.5 and Sonnet 5.5. | 6 / 5 / 4 |
| **A schema with no way to say "unknown"** | Never, if anything stores it. | Always. "I don't know" turned into `customer: "Unknown"` and `count: 0`, while the prose said "I could not identify a customer". | 5 / **0** / **10** |

## If cost doesn't matter

Use `output_config.format` with nullable fields and a narrow `unconfirmed`
field (only what the data didn't confirm). When it isn't empty, retry once
with more context, or with a bigger model.

## Rules either way

- **`strict` guarantees the shape, not the truth.** "Usually valid" becomes
  "always valid". In 60 runs nothing ever failed to parse, and what changed
  the results was the shape: valid and wrong is still wrong.
- **A closed enum forces a guess.** Add `other` plus a note, or the model
  picks the least-wrong option, and you can't tell that row from a confident
  one.
- **A text answer with a slot forces one too, so say how to decline.**
  Asked "which area has the most tickets escalated to engineering?" with
  `ANSWER: <area>`, the model wrote "the desk has no escalation data", and
  then `ANSWER: login (a proxy based on bug count…)`. Where a tool looked
  able to answer, it filled the slot in 22 of 40 runs. One sentence saying
  how to decline, in the system prompt or as a `cannot_answer` tool the
  harness stops on, took that to 1 of 80, with no false alarm in 280 runs
  that had an answer (07g). Use the tool when a person should read what was
  missing: the harness gets the report without parsing text. Keep the
  report off the answer line, because it names fields and dates a grader
  reads as guesses.
- **A way out only catches what the model notices.** It answered "login"
  for "which issue has the most tickets" with the way out in place, because
  it didn't know tickets have titles. The fix there is the tool saying what
  it can't do ([tool design](tool-design.md)).
- **Guard `stopWhen` so a co-batched `cannot_answer` never drops sibling tool
  calls (`q-004`).** When `cannot_answer` halts the loop via `stopWhen` before
  tools execute, any sibling tool calls in the same turn are silently discarded.
  Across 180 Haiku 5.5 runs (`q-004`), all `15/15` false declines were
  `[draft_customer_reply, cannot_answer]` co-batches — including multi-part
  threads where `issue_credit` had already committed on Turn 2 before `stopWhen`
  dropped the reply on Turn 3 (`4/10` under `09a`'s general wording vs. `0/10`
  under core-question wording), and `2/10` runs where Haiku ignored `"Never call
  cannot_answer alongside other tools"` to emit a dummy `"Not applicable"`
  `cannot_answer` block (`1/60` in `q-005` did the same). Only halting via
  `stopWhen` when `cannot_answer` is the **sole** tool call in the turn (running
  sibling calls and returning `is_error` on bundled `cannot_answer`) recovered
  `5/6` co-batched runs (`59/60` pass). Use prose to define *policy* (whether an
  unanswered side question is a decline or a note in the reply) and code to
  enforce *sole-call halting*.
- **Required and nullable, not optional.** With `strict`, properties come
  out in schema order. An optional field the model thinks of "too late" gets
  dropped, and a field nobody asked for can appear in its place. Use
  `anyOf: [schema, {type: "null"}]`, since `type: ["string", "null"]` with an
  enum is a 400. (This is inferred from the calls, not documented.)
- **Field descriptions are prompts.** With null allowed, the model still put
  "Juniper" in `customer`, because it read the field as "the customer the
  answer is about".
- **A doubts field needs a narrow job.** "Assumptions" was filled in every
  run, right answers included. Only a field that's empty when the data
  answered the question works as an alarm.
- **The schema is a storage format.** Once rows are stored, changing an enum
  or adding a null means migrating the old rows or living with two formats.
- **A new schema is slow once.** First use took 7–10 seconds, and later
  calls about 2 (the docs say compiled schemas are cached for 24 hours).

## Evidence

- [04a · Schemas](../../lessons/04-tool-design/README.md#a--schemas) `[strength: mechanism + behavior: preliminary · n=3/arm (60 runs) · 1 session · claude-haiku-5-5]`:
  loose, enum, strict and `other` on a triage tool.
- [04e · Strict mode and optional properties](../../lessons/04-tool-design/README.md#e--strict-mode-and-optional-properties) `[strength: mechanism · deterministic · 1 session · claude-haiku-5-5]`:
  schema property order under `strict` decoding and `anyOf` nullability.
- [05c · Structured outputs](../../lessons/05-context/README.md#c--structured-outputs) `[strength: cost + behavior: preliminary · n=3/question across 5 questions (15/arm) · 1 session · claude-haiku-5-5]`:
  four ways to return the final answer × five questions × 3 runs.
- [07g · A way out](../../lessons/07-evals/README.md#g--a-way-out) `[strength: behavior: confirmed · n=5–20/cell (675 runs) · 2 sessions · claude-haiku-5-5]`:
  a decline line or a `cannot_answer` tool, on questions the desk can't answer
  and on ones it can.
- [08c–d · Local provider `strict` & enum probes](../../lessons/08-providers/README.md#c--do-guardrails-let-a-cheaper-model-do-the-job) `[strength: mechanism + behavior: preliminary · n=1 run of 6 items (08c) & n=2/case (08d) · 1 session · gemma4:e2b]`:
  Ollama `/v1/messages` ignoring `strict`, plus enum leaks seen in 1 run of 6
  inbox messages and thinking-off capitalization in `08d`.
- [`q-004` · `cannot_answer` wording & co-call guard](../../field/customer-ops/runs/q-004.md) `[strength: mechanism + cost + behavior: confirmed · n=10/scenario (60/arm, 180 runs) · 1 session · claude-haiku-5-5]`:
  core-question wording (`58/60`) vs. `09a` wording (`53/60`, `p = 0.165`) vs.
  sole-call `stopWhen` code guard (`59/60`), showing all `15/15` false declines
  were co-batched `[draft_customer_reply, cannot_answer]` turns (`20/20` true
  declines on every arm).
- [`q-020` · experiment 05 (code-side enum validation vs. `strict: true`)](https://github.com/chrispiccaro18/harness-learning/tree/f5dc109/experiments/05-code-validated-schemas) `[strength: cost + behavior: confirmed · n=10/arm (30 runs, $0.0261) · 1 session · claude-haiku-5-5]`:
  `code-validated-other` (`4/10` overall, `10/10` schema-valid, `0` rejections,
  `$0.0090`) matched `strict-other` (`6/10`, `10/10` valid, `$0.0093`; `-20.0 pp`,
  `p = 0.6573`) vs. `enum-unvalidated` (`0/10` out-of-domain clean, `10/10` valid,
  `$0.0078`). Confirms `strict`-off + code validation has zero validity or cost
  penalty on Haiku 5.5, while `"other"` alone still leaves borderline out-of-domain
  items mapped into closed areas in `40–60%` of runs. *Revisit when* run on local
  Ollama (`gemma4:e2b-lab16k`, where `08c` saw invalid enum leaks).
- [`q-045` · `claude-sonnet-5-5` `canary-07h-tool-count` screen (`spain`)](../../scripts/sweeps/runs/q-045.canary-sonnet-5-5.md) `[strength: cost + behavior: screened · n=5 (110 runs/model) · 1 sweep on spain · claude-sonnet-5-5, claude-haiku-5-5]`:
  `07h` 40-tool schema tolerance held identically on Sonnet 5.5 (`105/110`,
  `95.5%`, `$0.0231`/run) vs. Haiku 5.5 (`105/110`, `95.5%`, `$0.0013`/run;
  `0.0 pp`, `p = 1.0000`).
- [`q-071` · `sc-023` code-side argument validation vs. repair on `gpt-5.4-nano` (`france`)](../../scripts/sweeps/runs/q-071.arg-repair-confirm.md) `[strength: cost + behavior: confirmed · n=10/task (40 runs/arm, 120 runs) · 1 fresh sweep on france · gpt-5.4-nano]`:
  across 4 casual-phrasing desk tasks (`$0.0382` total), `strict-error`
  code-side validation with clear schema format descriptions went `40/40`
  (`100.0%`, `$0.0003`/run, `2.6s`) with `0` schema/argument errors — tying
  `silent-repair` and `repair-with-hint` (`40/40` each, `0` repairs,
  `p = 1.0000`) and confirming well-described schemas suffice without silent
  coercion on `gpt-5.4-nano`.

**Revisit when:** weaker models (lesson 08), where `strict` should matter
more, and the gated agent (lesson 06), where an answer can be an action.

*Updated after 07g:* the two rules on the text answer's slot and the way
out are new. They extend "make 'I don't know' sayable" from schemas to the
`ANSWER:` line, and add its limit. They rest on Haiku 5.5, 4 questions
where a tool almost fits, and 5 runs a cell. *Revisit when* the way out is
offered across a long session, where it might fire more, or to a smaller
model (08).

*Updated after 08:* Ollama's `/v1/messages` converter ignores `strict: true`.
On `gemma4:e2b` ([08c](../../lessons/08-providers/README.md#c--do-guardrails-let-a-cheaper-model-do-the-job),
1 run of 6 inbox messages, plus `08d`), invalid enum values leaked through:
`enum` produced 5/6 schema-valid calls (inventing `area: "feature"` outside
the 4-area enum) and forced 2/3 out-of-domain items into wrong areas, while
`other` produced 6/6 valid calls and routed 2/3 out-of-domain items to
`"other"`. With thinking disabled in `08d`, `gemma4:e2b` also emitted
capitalized enum values (`kind: "Bug", status: "Open"`). On any provider
without constrained decoding, the harness itself must validate tool inputs
rather than relying on `strict`. *Revisit when* testing a local provider's
native grammar/JSON-schema mode or running larger `n`.
