# 04 · Tool design: what the agent can see and do

The model never touches your system. It perceives the world only through tool
results, and acts on it only through tool calls. So designing the tools
decides what the agent can see, what it can do, and what it costs. And every
part of a tool is a prompt the model reads: the name, the description, the
schema, the errors and the results.

The environment is a small support desk (`envs/desk/`): 40 tickets generated from
a seed. Because the desk is generated, the harness knows the right answers and
can check them. Each script changes one thing about the tools and measures
what the model does.

| file | shows |
|---|---|
| `a-schemas.ts` | A schema is a contract and a storage format. `strict` guarantees the shape, not that it's true. |
| `b-errors.ts` | Errors are prompts: a leaked exception, "not found", a helpful message, or a tool that fixes the input itself. |
| `c-one-vs-many.ts` | One general tool (`bash`) vs. narrow tools vs. one built for the job, on the same two questions. |
| `d-results.ts` | What a result looks like (JSON, lines, pages) sets the cost of every later turn. |
| `e-strict-order.ts` | A trap found while writing this lesson: with `strict` on, optional properties come out in schema order. |
| `tools.test.ts` | The tools' own tests, plus a scripted model recovering from an error. No API calls. |

The desk and its tools started in this folder and moved out when lesson 05
needed them. The tickets, the ID format and the graded questions are in
`envs/desk/desk.ts`, and the tool definitions (`list_tickets`, `get_ticket`,
`search_tickets`, `count_tickets`) are in `envs/desk/tools.ts`. `measure`
(turns, calls, errors, tokens and cost for one run) went to the kit, in
`kit/anthropic/measure.ts`. The fake shell (`shell.ts`, Anthropic's real
`bash` tool definition run against files in memory) went to the kit when
lesson 06e needed it, in `kit/shell.ts`.

```bash
./run lessons/04-tool-design/a-schemas.ts --schema loose     # also: enum, strict, other
./run lessons/04-tool-design/b-errors.ts --errors all --quiet
./run lessons/04-tool-design/b-errors.ts --errors all --documented --quiet
./run lessons/04-tool-design/c-one-vs-many.ts --design bash --question bugs
./run lessons/04-tool-design/c-one-vs-many.ts --design all --question all --runs 3 --quiet
./run lessons/04-tool-design/d-results.ts --format all --tickets 400 --quiet
./run lessons/04-tool-design/e-strict-order.ts --schema all --runs 5
npm test
```

Each run is a fraction of a cent on Haiku 5.5. The full `c` sweep above
(18 runs) is about 3 cents, and the `e` sweep (20 runs) about the same. Every
run is recorded in `traces/raw/`.

## What we found

The decisions these runs support are in the practical guides:
[tool design](../../docs/guides/tool-design.md) and
[schemas](../../docs/guides/schemas.md).

All of these are Haiku 5.5 runs from when the lesson was written. Yours will
differ a little: that's lesson 02's nondeterminism, and the reason `b` to `e`
take `--runs`.

### a · Schemas

Six inbox messages, three of which fit none of the four areas well (an
iPhone crash, dark mode and, arguably, adding an admin).

| `--schema` | what came back |
|---|---|
| `loose` | Prose notes like "Category: Bug (mobile). Priority: High." You can't count them by area without reading every one. |
| `enum` (strict off) | All six calls stayed inside the enums anyway. The iPhone crash was filed under `sync`, dark mode under `login`. |
| `strict` | The same choices as `enum`. Valid, and wrong. |
| `other` | The iPhone crash and dark mode went to `other`, with notes like "Mobile app crash on opening a project". |

- **Strict didn't change anything visible here.** Haiku kept to the enums on
  its own. What `strict` changes is that "it usually does" becomes "it always
  will". Weaker models (lesson 08) and bigger schemas are where you would
  expect the gap to show.
- **A closed enum forces a guess.** Give the model a way to say "none of
  these" (`other` plus a note) or it picks the least-wrong option, and you
  can't tell that row from a confident one.
- **Optional fields are allowed in strict mode** (`area_note` isn't in
  `required`), but their order matters. See `e`.

### b · Errors

"Any news on tickets 12 and 31?", when IDs look like `T-0012`. `get_ticket`'s
description doesn't show the format. Four runs per variant (one, then three
more):

| `--errors` | right answer | turns | what the model did |
|---|---|---|---|
| `leaky` | 0 of 4 | 3–4 | Got `Cannot read properties of undefined (reading 'id')`, retried, then told the user "a problem in the ticket system" was to blame. |
| `terse` | 0 of 4 | 3 | Got "not found", searched the text for "12" and "31", found nothing, and asked the user for the right IDs. |
| `helpful` | 4 of 4 | 3 | Read "IDs look like T-0042 … Did you mean T-0012?" and fetched T-0012 and T-0031 on the next turn. |
| `forgiving` | 4 of 4 | 2 | Never saw an error: the tool read "12" as T-0012 and said so in its result. |

- **An error message is the model's diagnosis.** The leaked exception didn't
  just fail: it sent the model to the wrong conclusion, and that conclusion
  went to the user.
- **`terse` failed politely, which is still a failure.** Asking the user is
  reasonable when the tool gives you nothing to go on.
- **The cheapest error is the one you prevent.** With `--documented`
  (`get_ticket` says "such as T-0042"), every variant took 2 turns with no
  errors, even `leaky`. That's 36 more input tokens per request.
- **Forgiving has a cost too.** If "12" could mean T-0012 or T-0120, the
  tool would be guessing for the model, and silently. That's why it says what
  it did: `(read "12" as T-0012)`.

### c · One tool vs. many

Both questions, three runs per cell, with the final tools and shell:

| question | design | right | turns | calls | total input | cost per run |
|---|---|---|---|---|---|---|
| bugs | `bash` | 3 of 3 | 5–7 | 4–6 | 8.0k–10.8k | $0.0012–0.0015 |
| bugs | `narrow` | 3 of 3 | 2 | 1 | 2.6k | $0.0005 |
| bugs | `task` | 3 of 3 | 2 | 1 | 1.8k | $0.0003 |
| timeouts | `bash` | 1 of 3 | 7–8 | 6–10 | 15.1k–21.8k | $0.0023–0.0030 |
| timeouts | `narrow` | 2 of 3 | 3–4 | 6–14 | 4.6k–10.3k | $0.0008–0.0018 |
| timeouts | `task` | 3 of 3 | 2 | 40 | 8.3k–8.4k | $0.0022–0.0023 |

- **A tool built for the job wins at that job.** `count_tickets` answered the
  bugs question in one call for $0.0003. For the question it wasn't built for,
  it had no search, so the model read all 40 tickets in one parallel turn,
  every run. That was correct, and it was 40 calls. At 4,000 tickets it
  wouldn't be an option.
- **`bash` is the cheapest to declare and the most expensive to use.** Its
  first request was about 710 input tokens, less than `narrow`'s 965,
  because Anthropic-defined tools have no schema to send. Using it took 5–8
  turns and 3–5× the cost. The traces show where the turns went:
  - **Losing track of `cd`.** Every run opened with `cd tickets && …`, then
    sent `cd tickets` again from inside `tickets`. That fails, so the rest of
    the `&&` chain is skipped, and the model spends a turn on `pwd` and `ls`
    working out where it is. Real bash does the same: the tool is a session,
    and state the model forgets about costs turns.
  - **Gaps in the fake shell.** It tried `sed`, `for` and `paste`, which
    the fake shell doesn't have. Real bash would run them, and would also run
    anything else the model wrote.
- **Searching by wording is fragile, whoever does it.** `narrow` missed the
  "times out" tickets in 4 of 9 runs across three batches, even though
  `search_tickets`' description warns that it only matches exact text.
  `bash` missed them in 2 of 3 runs. `task` couldn't search, so it read
  everything and never missed one.
- **Breadth hides what the agent is doing.** Every `bash` call is one string.
  The harness can't tell a read from a write without parsing it, and that's
  the problem lesson 06 runs into.
- **One batch is not a result.** `task` on the bugs question went 3 of 3,
  then 0 of 3, then 3 of 3 across three batches. The 0 of 3 was a real bug,
  and it's what `e` is about.

### d · Results

`list_tickets` with no filters, so the model has to count open bugs per
customer itself. Two runs per cell:

| `--format` | 40 tickets: total input | 400 tickets: total input | 400 tickets: output | right answer |
|---|---|---|---|---|
| `json` | 6,069 | 52,439–52,459 | 5,836–7,810 | 4 of 4 |
| `lines` | 2,205–2,257 | 13,530–13,533 | 3,684–4,882 | 4 of 4 |
| `paged` (50 a page) | 2,227–2,281 | 16,399–16,408 | 5,650–6,867 | 4 of 4 |

- **Haiku counted 400 tickets correctly**, 34 to 33, in every run. I
  expected it to miscount. It didn't, but it spent 3,700–7,800 output tokens
  (mostly thinking) doing it, and output costs five times as much as input. A
  `count_tickets` tool (`c`'s `task` design) does the same count for about 220
  output tokens.
- **JSON costs about 4× more than lines** for the same tickets, because every
  key is repeated on every ticket. A result stays in the transcript, so it's
  paid for again on every later turn.
- **Paging didn't save anything when the model needs everything.** After page
  1's footer it fetched pages 2–8 in one parallel turn. Paging helps when the
  model can stop early, and when a single result would be too large to send.
- **A count up front helps.** The narrow tools in `envs/desk/tools.ts` start
  every list with "18 tickets matching …", so the model never counts lines.

### e · Strict mode and optional properties

`count_tickets` once had three optional filters, and in one batch of `c` it
went 0 of 3 on a question it was built for. The traces showed every call
setting `area: "billing"`, never `status`, even after the model wrote "I
never sent the status filter" and tried again. Five runs per schema:

| `--schema` | right | what the failing calls looked like |
|---|---|---|
| `optional` (strict, status before kind) | 2 of 5 | It wrote `kind` first. `status` never appeared, and `area` did (`billing` twice, `export` once). |
| `loose` (the same, strict off) | 5 of 5 | none failed |
| `reordered` (strict, kind before status) | 3 of 5 | The mirror image: it wrote `status` first, `kind` never appeared, and `area: "billing"` did. One run recovered after 8 turns. |
| `nullable` (strict, every filter required, null allowed) | 5 of 5 | none failed: every call was `status, kind, area: null` |

- **With strict on, properties appear to come out in schema order.** When the
  model reaches for a filter that comes *earlier* in the schema than one it
  already wrote, it can't write it. Something it never asked for comes out
  instead. This is my reading of the calls, not something I've found
  documented, but the mirror-image result in `reordered` is hard to explain
  any other way.
- **The model noticed, and still couldn't fix it.** A retry came out the same
  way. You can't prompt around a constraint on what the model is able to
  output.
- **Strict off has no such problem, but loses the guarantee.** Required but
  nullable keeps the guarantee and removes the choice: every filter is
  written every time, in order. The desk's `list_tickets` and
  `count_tickets` work this way now. It adds about 90 input tokens to
  `list_tickets`' definition.
- **The score said "wrong", and the trace said why.** The grader flagged the
  runs, but the cause was only visible in the transcripts. When a number
  drops, read the failures (lesson 07).

## The design questions, in order

1. **What does the agent need to see?** Return what helps the next decision,
   in the most compact form that still reads well: a line per item, a count
   first, details on request (`get_ticket`).
2. **What can it do, and what can go wrong?** A dedicated tool gives the
   harness typed arguments it can check, gate, log and run in parallel.
   `bash` gives it one opaque string. That's the main reason to promote an
   action out of `bash`, and lesson 06 builds on it.
3. **What will you store?** If tool inputs become records (findings,
   triage), the schema is a storage format. Changing an enum later means
   migrating the old rows or living with two formats.
4. **What will the schema let it say?** Under `strict`, the schema decides
   what the model *can* output, in what order. Prefer required-but-nullable
   to optional, and give enums a way to say "none of these".
5. **How will it fail?** Every error message should say what went wrong and
   what to do next. Better still, document the format so the error never
   happens, or accept the input and say how you read it.

## Try

1. **a:** Run `enum` several times. Does it ever invent an area? Then
   make the schema harder: twelve areas, two of them nearly the same.
2. **a:** Add `mobile` to the areas and rerun `other`. Every row stored before
   the change now means something slightly different. What would you do with
   them?
3. **b:** Make `helpful` drop the "Did you mean" part. Does the model still
   recover in one turn?
4. **c:** Remove the sentence about substring matching from `search_tickets`'s
   description (in `envs/desk/tools.ts`), then run `--design narrow
   --question timeouts --runs 3`. How often does it miss the "times out" tickets?
5. **e:** Move `area` to the front of the `optional` schema (area, status,
   kind). The question never needs `area`. What happens to the first call?
6. **c:** Replace the Anthropic-defined bash tool with a custom tool named
   `shell` whose description lists exactly what `kit/shell.ts` supports. Does the
   model stop trying `for` and `sed`? Does it still lose track of `cd`?
7. **d:** Run `--format paged --tickets 400` with a question the model can
   answer from page 1 ("What's the newest ticket's ID?"). Now does paging
   save anything?

## Break it

- **c:** Set `MAX_OUTPUT` in `kit/shell.ts` to 500 characters. What does the model do
  when every result is cut off?
- **b:** Make `forgiving` read "12" as T-0120 (pad on the right). The tool
  still says what it did. Does the model notice it got the wrong ticket?
- Give two tools nearly the same name and description (`get_ticket` and
  `fetch_ticket`, one of them broken). Which does the model pick, and does it
  switch when one fails?
- **a:** Make the `loose` schema `strict: true`. What does the API say, and
  why?

## Persist vs. iterate in this lesson

- **Persisted:** the schemas of anything you store. In `a` the triage rows
  are the product. In spygame, findings will be. Tool *inputs* that become
  records are the hardest part of a tool to change later.
- **Iterated:** descriptions, error messages and result formats. Change them
  freely, and measure (`--runs`). They're prompts, and only the model's
  behavior tells you whether a change helped.
- **Rebuilt:** the desk itself. It's generated from a seed, so nothing about
  it needs saving, and `env` in each trace record is enough to rebuild it.

## Graduate it

- **The loop graduated.** `runAgent` moved from `lessons/03-fake-model/loop.ts`
  to `kit/anthropic/loop.ts`, since this lesson was its fourth use. It gained
  two things: `system`, and `tools` typed as `ToolUnion[]` so Anthropic-defined
  tools like `bash` fit. Lesson 03's golden trace still replays exactly,
  because `system` is only sent when it's given.
- **Graduated later, for lesson 05:** `measure` went to the kit
  (`kit/anthropic/measure.ts`, with `table` in `kit/term.ts`), since nothing
  about it is specific to the desk. The desk is a domain, so it went to
  `envs/desk/` instead: `desk.ts` is the data and never imports an SDK, and
  `tools.ts` holds the Anthropic-shaped tool definitions.
- **Graduated later, for lesson 06:** the fake shell went to the kit
  (`kit/shell.ts`) when lesson 06e needed it to compare with real bash in a
  sandbox. It's provider-neutral: no SDK, just a Map of files.

## Journal prompts

- What will the spygame player see: what's on screen, or the game's internal
  state? What would each one let it notice, and what would it miss?
- Which spygame actions should be their own tools, and which could go
  through the debug script language as one general tool?
- Which error in your own projects would send a model to the wrong
  conclusion?
- What surprised you?

## Sources tested here

The outside claims this lesson tested, with what its runs found. Each row in
[docs/sources.md](../../docs/sources.md) has the details and its *revisit when*.

- [SWE-agent](../../docs/sources.md#swe-agent-the-paper): purpose-built tools beat a raw
  shell. **Partly**, in `04c`.
- [Manus](../../docs/sources.md#manus-context-engineering-for-ai-agents) and
  [12-Factor Agents](../../docs/sources.md#humanlayer-12-factor-agents): keep errors in the
  context, so the model can learn from them. **Partly**, in `04b`.
- [Evalatro](../../docs/sources.md#alexey-fateev-evalatro): a broken tool surface looks like
  a bad model, so pin the rendered tool schemas with a golden test. The
  first half **held**, once, in `04e`.
