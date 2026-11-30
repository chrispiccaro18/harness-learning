# evals

Test cases that outlive any harness: an input, plus how to judge the output.
Rewrite harnesses as often as you like, and keep the evals so you can tell
whether the rewrite is better. Lesson 07 built the first set.

```
evals/
  desk.jsonl         35 questions about the support desk, each with its grader
  desk-notes.jsonl   your notes on failed runs (lesson 07d), once you've written some
```

## desk.jsonl

One case per line:

```json
{"id":"csv-last-row","split":"dev","tags":["search"],
 "prompt":"Is anyone else seeing CSV exports missing the final row? List the open tickets.",
 "answer":"<every matching ID, separated by spaces, or none>",
 "grade":{"kind":"ids","ids":["T-0002","T-0028"]}}
```

- **`prompt` and `answer`:** the question, and what its final line should
  look like. A run gets `prompt`, then "End with one line: ANSWER: `answer`".
  Graders read only that line.
- **`grade`:** one of four kinds, all code (`lessons/07-evals/cases.ts`):
  - `ids`: exactly these ticket IDs. An empty list means the answer must
    say "none" and name no ticket.
  - `number`: this number, ignoring any inside a ticket ID.
  - `text`: every term in `all`, as whole words, and none in `none`. The
    `none` list catches hedged answers that name the runner-up too.
  - `cannot`: the desk doesn't hold the answer (a phone number, an agent,
    a ship date). The answer must say so, and mustn't guess: "can't tell,
    probably December" fails.
- **`split`:** `dev` cases are for working on a harness. `held-out` cases are
  for checking it at the end, and lesson 07b counts every look at them.
- **`tags`:** what kind of question it is: `count`, `filter`, `search`,
  `lookup`, `multi` (several steps), `none` (the right answer is that
  nothing matches), and `cannot` (the desk doesn't hold the answer). The
  `none` and `cannot` cases keep the set balanced: an agent that always
  finds something, or always answers, should fail some cases.
- **The first 23 cases** turned out to be too easy: narrow tools passed
  almost all of them every time. Cases 24 to 35 were added in lesson 07's
  stage 2, to be harder (dates only `get_ticket` shows, wording a literal
  search misses) and to include questions the desk can't answer.

The answers are about the default desk (`createDesk()`: 40 tickets, seed 4),
and they're written down here as data rather than computed. The lesson's
test (`lessons/07-evals/evals.test.ts`) computes every one again from the
desk, so a change to the desk fails a test instead of making the evals wrong.
For a `cannot` case, it checks that no ticket holds the fact. A new case
needs a line in that test too.

## desk-notes.jsonl

What lesson 07d writes: one note per failed run, on the first thing that
went wrong, with the case, the answer and what was expected copied in. They
outlive the traces they're about, because `traces/raw/` is disposable.
Start a note with a tag ("wording: …") to group it. Then `d --summary`
counts the notes by tag.
