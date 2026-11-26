# Schemas: what the model can say

**The question:** tool inputs and final answers both have a shape. What
should it be, and how should the final answer come back?

**Short answer:** the schema decides what the model is *able* to say, so
make "none of these" and "I don't know" sayable. Make every field required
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

- [04a · Schemas](../../lessons/04-tool-design/README.md#a--schemas): loose,
  enum, strict and `other` on a triage tool.
- [04e · Strict mode and optional properties](../../lessons/04-tool-design/README.md#e--strict-mode-and-optional-properties).
- [05c · Structured outputs](../../lessons/05-context/README.md#c--structured-outputs):
  four ways to return the final answer × five questions × 3 runs.

**Revisit when:** weaker models (lesson 08), where `strict` should matter
more, and the gated agent (lesson 06), where an answer can be an action.
