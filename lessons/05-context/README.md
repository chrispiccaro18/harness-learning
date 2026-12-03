# 05 · Context: what's in the window

The model knows only what's in the request: the system prompt, the tool
definitions and the transcript so far. Every turn sends all of it again. So
what you put in the window, and where, is the biggest lever on cost, speed
and quality.

This lesson starts with a problem every harness that talks to people runs
into: their words aren't the data's words. A customer says "Juniper" and
"account AC-7731". The data says `area: export` and `customer: Etna Foods`.
Something has to translate, and where that translation lives is a context
decision: it can sit in the prompt, behind a tool, or inside the tools.

It uses the support desk from lesson 04, which moved to `envs/desk/` so both
lessons can share it: the tickets are in `envs/desk/desk.ts`, and the tools
are in `envs/desk/tools.ts`.

| file | shows |
|---|---|
| `a-glossary.ts` | Four places for a glossary: nowhere, the system prompt, a `lookup_term` tool, or tools that take people's words. |
| `b-caching.ts` | Prompt caching on `a`'s biggest prompt: where the marker goes, and two silent invalidators that stop it working. |
| `c-structured.ts` | The final answer as data: an ANSWER line, `output_config.format` with and without room for "I don't know", or a `final_answer` tool. |
| `d-window.ts` | One long session that outgrows its budget: keep everything, let the server clear or compact it, or have the harness write a summary. |
| `e-memory.ts` | Memory that outlives a session: none, the whole transcript, Anthropic's memory tool, or a memory file the harness rewrites after every session. |
| `f-threads.ts` | Message threads vs. sending the whole transcript: what goes over the wire, what's billed, and recovering when a thread is lost. |
| `glossary.json` | The glossary: product names, account codes, synonyms, and the three ways tickets say "timed out". Data, not code. |
| `glossary.ts` | Loading and looking up the glossary, and the contract that keeps it true of the data. |
| `tools.ts` | `lookup_term`, and the desk's tools rewritten to take people's words. |
| `memory.ts` | Storage for the memory tool, hand-written: its six file commands on a real folder, refusing any path outside `/memories`. |
| `threads.ts` | A message thread as a wrapper around the model: only new messages go over the wire, with replay from the harness's copy. |
| `questions.ts` | The five questions every script asks, and their graders: one for ANSWER lines, one for structured answers. |
| `context.test.ts` | The glossary/data contract, lookups, the forgiving tools, and a check that the loop never changes the cacheable prefix. No API calls. |

```bash
./run lessons/05-context/a-glossary.ts --placement prompt --question juniper
./run lessons/05-context/a-glossary.ts --placement all --question all --runs 3 --quiet
./run lessons/05-context/a-glossary.ts --placement prompt,tool,forgiving --filler 300 --runs 2 --quiet
./run lessons/05-context/b-caching.ts --cache all
./run lessons/05-context/b-caching.ts --cache system --detail
./run lessons/05-context/c-structured.ts --output format --question juniper --verbose
./run lessons/05-context/c-structured.ts --output all --question all --runs 3
./run lessons/05-context/d-window.ts --strategy all
./run lessons/05-context/d-window.ts --strategy compact --verbose
./run lessons/05-context/e-memory.ts --strategy all --runs 3
./run lessons/05-context/e-memory.ts --strategy tool --verbose
./run lessons/05-context/f-threads.ts --mode all
npm test
```

The decisions this lesson supports are in the practical guides:
[vocabulary](../../docs/guides/vocabulary.md),
[caching](../../docs/guides/caching.md),
[schemas](../../docs/guides/schemas.md),
[long sessions](../../docs/guides/long-sessions.md) and
[memory](../../docs/guides/memory.md).


## The questions

Five questions, ordered from words the model can translate on its own to
words it can't:

| `--question` | asks about | in the data |
|---|---|---|
| `signin` | "tickets about signing in that are still unresolved" | `area: login`, `status: open` |
| `ledger` | "Ledger tickets": a product name you could guess | `area: billing` |
| `juniper` | "Juniper tickets": a product name you can't guess | `area: export` |
| `timeouts` | "tickets about something timing out" | free text: "timed out", "timeout", "times out" |
| `account` | "account AC-7731": a code you can't guess | `customer: Etna Foods` |

## What we found

### a · Glossary

**In short:** where the glossary went mattered much more than having one.

- **No glossary: 5 of 15.** Everyday words were fine. Unknown words failed
  safely ("I couldn't find AC-7731") or silently (a confident, wrong "0"
  for Juniper).
- **In the system prompt: 15 of 15, and the cheapest** while the glossary
  was small. With 300 more entries it stayed 15 of 15 but cost almost three
  times as much as the others, uncached.
- **Behind a lookup tool: 13 of 15, at a cost that doesn't grow with the
  glossary.** The model only looks up words it knows it doesn't know, so it
  never looked up "timing out" and missed how the tickets word it.
- **Tools that take people's words: 15 of 15,** but they only read a word
  for the field it's given, so "Juniper" in the customer field took extra
  turns.

The details:

All of these are Haiku 5.5 runs from when the lesson was written: three runs
per cell, 60 in all, for $0.05. Yours will differ a little.

| `--question` | probes | `none` | `prompt` | `tool` | `forgiving` |
|---|---|---|---|---|---|
| `signin` | everyday words | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| `ledger` | a product name you could guess | 1 of 3 (a hedge) | 3 of 3 | 3 of 3 | 3 of 3 |
| `juniper` | a product name you can't guess | 0 of 3 | 3 of 3 | 3 of 3 | 3 of 3, in 4–7 turns |
| `timeouts` | free text worded three ways | 1 of 3 | 3 of 3 | 1 of 3 | 3 of 3 |
| `account` | a code you can't guess | 0 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| **all 15** | right | 5 | 15 | 13 | 15 |
| | turns | 2–7 | 2–3 | 2–4 | 2–7 |
| | input, first request | 1,269 | 1,783 | 1,423 | 1,336 |
| | input, average per run | 7,082 | 4,188 | 5,365 | 6,081 |
| | cost of 15 runs | $0.0160 | $0.0087 | $0.0118 | $0.0137 |

- **Everyday words don't need a glossary.** `signin` went 3 of 3 everywhere,
  including `none`. The model reads "signing in" as `login` and
  "unresolved" as `open` without help. Entries like those are harmless, but
  in the prompt they're paid for on every turn.
- **Without a glossary, an unknown word fails either safely or silently.**
  - *Safely:* for "Ledger" and "AC-7731" the model searched, found nothing,
    and said so ("I couldn't find account AC-7731 in the support desk
    data"). For Ledger it also offered the likely guess in prose ("if you
    meant billing, Acme Corp has the most"), labelled as a guess.
  - *Silently:* for "Juniper" it tried the word as a customer name, got
    "No customer matches", and answered **0**. Every run gave the same
    confident, plausible, wrong answer. It's the same missing knowledge
    as the other two questions, but nothing in the answer shows it.
  - The one `none`/`ledger` run graded right is a hedge: `ANSWER: No Ledger
    tickets exist; if you meant billing, it's Acme Corp (5 tickets).` The
    grader finds the right customer on the line and can't tell a hedge from
    an answer. Lesson 07 comes back to graders like this.
- **For a glossary this small, the prompt won.** 15 of 15 in 2–3 turns, and
  the cheapest overall. The glossary adds about 510 tokens to every request,
  but the model never spends a turn finding out what a word means, so the
  runs are shorter. See the filler results below for where that stops being
  true.
- **A lookup tool only helps when the model knows it doesn't know.** With
  `tool`, the model looked up "Ledger", "Juniper" and "AC-7731" first, every
  time: they're obviously not ordinary words. "Timing out" is, so in 2 of 3
  runs it never looked it up. It searched its own guesses ("timeout", "time
  out", "time-out", even "hang") and never tried "times out", so it missed
  the three login tickets. The one run that called `lookup_term("timing
  out")` searched "times out" next and got all seven. That glossary entry
  isn't about what the phrase means: it's about how *this data* words it,
  and that's not something the model can tell it's missing.
- **Forgiving tools catch people's words, but only in the right slot.**
  `timeouts` went 3 of 3 because the model passed the question's own phrase
  to `search_tickets` ("timing out"), and the tool expanded it to all three
  wordings. `juniper` was right every time but took 4–7 turns: the model
  didn't know Juniper was a product, so it put it in `customer`. The tool
  only resolves a word for the field it's given, so it said "Can't tell what
  customer "Juniper" means". It took a search, and the hint in that result,
  to get to `area = export`. The error knew less than the search did.

**A bigger glossary changes the answer.** `--filler 300` adds 300 account
codes that no question asks about, about 9,500 tokens. Two runs per cell,
30 in all, for $0.04:

| | `prompt` | `tool` | `forgiving` |
|---|---|---|---|
| right | 10 of 10 | 9 of 10 | 10 of 10 |
| turns | 2 | 2–5 | 2–5 |
| input, first request | 11,283 | 1,423 | 1,336 |
| input, average per run | 22,865 | 5,899 | 6,318 |
| cost of 10 runs | $0.0245 | $0.0086 | $0.0093 |

- **Accuracy held, and the cost didn't.** 300 irrelevant entries didn't
  distract the model: `prompt` still answered everything in 2 turns. But the
  glossary goes out on every request, so `prompt` went from the cheapest
  placement to almost three times the others. `tool` and `forgiving` cost
  the same as before. Their requests don't grow with the glossary at all.
- **A rough crossover.** From the two batches, the prompt costs about
  $0.0002 per run for every 1,000 tokens of glossary, at 2 turns a run.
  `tool` costs about $0.0008 a run whatever the glossary's size. So, uncached,
  they cross at a glossary of about 1,600 tokens, roughly three times this
  one. That's an estimate from two points, not a measurement.
- **`tool` missed the login timeouts again** in 1 of 2 runs, so 3 misses in
  5 across both batches, for the same reason as before.
- **All of this was uncached.** Every one of those 11,283 tokens was billed
  at the full input rate on every request, even though the glossary is the
  same bytes every time. That's exactly what prompt caching is for: a cached
  prefix costs a tenth as much to read. `b` measures what that does.

### Where each kind of translation belongs

| kind of term | example | where it goes | why |
|---|---|---|---|
| everyday words | "signing in", "unresolved" | nowhere | the model already knows them |
| how the data words things | "timed out" / "timeout" / "times out" | the prompt, or a tool that expands it | the model can't tell it's missing them, so it won't look them up |
| private names | "Juniper", "AC-7731" | a lookup tool, once there are many | they look unfamiliar, so the model looks them up |
| formats | "ticket 12" → `T-0012` | inside the tools (`parseId`) | there's one right answer, so code does it (thread 2) |

The rule underneath: put in the window what the model *doesn't know it
doesn't know*, and put behind a tool what it will recognize as unfamiliar.

### b · Caching

**In short:** one marker on the system prompt cut the cost by 71%, and a
single timestamp turned caching into a 23% surcharge.

- **A marker at the end of the shared part** (the system prompt) wrote the
  prefix once and read it on every later request: 29% of the uncached cost.
- **Automatic caching alone** put the marker on the question, so every new
  question wrote the whole prompt again: 69%.
- **Both together** cost the same as the system marker in these 2-turn
  conversations. The extra marker is for long loops.
- **A timestamp in the system prompt** wrote every time and never read:
  123%. **A changing tool order** hit only some of the time (60%), which is
  harder to notice than never.
- **Nothing failed in any of them.** Every variant answered 5 of 5. Only the
  usage fields showed the difference, and diffing consecutive requests
  found each invalidator in one line.
- **It changes `a`'s answer:** cached, the big glossary in the prompt was
  cheaper than the lookup tool uncached.

The details:

`a`'s prompt placement with `--filler 300`: an 11k-token prefix (the tools,
plus a system prompt holding the glossary), and the five questions asked
one after another, 2 turns each. One run per variant, 30 in all, for $0.05:

| `--cache` | requests that read | tokens written | tokens read | cost | vs `off` |
|---|---|---|---|---|---|
| `off` | 0 of 10 | 0 | 0 | $0.0123 | 100% |
| `auto` | 5 of 10 | 57,831 | 56,467 | $0.0085 | 69% |
| `system` | 9 of 10 | 11,183 | 100,647 | $0.0035 | 29% |
| `both` | 9 of 10 | 13,235 | 101,194 | $0.0035 | 29% |
| `stamped` | 0 of 10 | 112,070 | 0 | $0.0151 | 123% |
| `shuffled` | 6 of 10 | 44,744 | 67,116 | $0.0073 | 60% |

Every variant answered 5 of 5. Caching changes the bill, not the answers.

- **One marker at the end of the shared part did almost all the work.**
  `system` wrote the 11,183-token prefix once and read it back on every
  later request, which is the healthy pattern the docs describe
  (`--detail` shows it request by request). It cost 71% less than `off`.
- **Automatic caching alone put the marker in the wrong place.** Top-level
  `cache_control` marks the last block, and on a question's first request
  that's the question itself. So every question wrote the whole 11.3k prompt
  at the 1.25× write price, and only its own second turn read it back. A new
  question never found the old entry, even though the 11k tokens in front of
  it were identical. The diff points at `messages[0].content`: a read can
  only land where an earlier request put a marker.
- **`both` cost the same as `system` here.** Adding automatic caching caches
  the conversation as well (only 30 tokens were billed at full price), but
  in a 2-turn conversation the transcript is a few hundred tokens, so what
  it saved on reads it spent on writes. It pays off in long agent loops,
  where the transcript is the big part.
- **A timestamp made caching worse than none.** `stamped` paid the write
  premium on all 10 requests and never read anything: 23% more than `off`.
  Nothing failed and every answer was right. Only the usage fields showed
  it, and the diff found the cause in one line: `system[0].text` starts
  with a different `Current time:`.
- **An unstable tool order looks like caching that sometimes works.** With
  four tools rotating there are only four orders, so after four writes the
  orders repeated and requests started reading: 6 of 10 hit. A partial hit
  rate is easier to miss than zero. The diff pointed at `tools[0].name`.
  Tools come first in the prompt, so their order decides whether anything
  after them can be read from the cache.
- **Caching changes `a`'s answer about big glossaries.** Cached, the
  11k-token glossary in the prompt cost about $0.0007 a run, less than the
  lookup tool did uncached in `a` ($0.0009). The lookup tool's prefix could
  be cached too, but at 1,400 tokens it has much less to save. Entries last
  5 minutes from the last read, so traffic with longer gaps pays the write
  again.
- **The check belongs in a test, not in someone's memory.**
  `context.test.ts` runs the loop against a fake model and checks that the
  tools and system prompt are byte-identical on every request, and that the
  history only grows. It costs nothing, and a harness that did what
  `stamped` or `shuffled` do would fail it. That's thread 4: a hard check,
  instead of hoping someone reads the usage fields.

### c · Structured outputs

**In short:** the schema decides what the model can say. Structure didn't
make the model know more, but it made what it didn't know visible to code.

- **Without a null, "I don't know" became data.** The `naive` schema got
  10 wrong and 0 "didn't know": `customer: "Unknown"`, `"None"` or `""`,
  and `count: 0`. Its prose said "I could not identify a customer", but
  code reads the fields.
- **With nulls and an `assumptions` list, the same gaps were visible.**
  `format` and `tool` said "didn't know" 6 and 5 times, and every wrong
  answer came with its reason.
- **Structure didn't fix Juniper.** It was wrong in all 12 runs, in every
  variant. But in `format` and `tool` each one said "Treated 'Juniper' as a
  customer name", and a harness can act on that. It can't act on a bare 0.
- **Nothing ever failed to parse.** All 60 runs produced a readable ANSWER
  line, valid JSON, or a `final_answer` call. As in 04a, the guarantee turns
  "usually" into "always". What changed the results was the schema's shape.

No glossary, three runs per cell, 60 in all, for $0.06:

| `--output` | right | didn't know | wrong | named assumptions | turns | cost |
|---|---|---|---|---|---|---|
| `line` | 4 | 6 | 5 | (no field) | 3.7 | $0.0152 |
| `format` | 5 | 6 | 4 | 15 of 15 | 2.9 | $0.0146 |
| `naive` | 5 | 0 | 10 | (no field) | 2.9 | $0.0118 |
| `tool` | 6 | 5 | 4 | 15 of 15 | 3.7 | $0.0196 |

The "right" column only differs by one or two, which is within run-to-run
noise (the timeouts question and one Ledger guess). The other columns are
where the variants differ.

- **`naive` turned every unknown into a value.** For "account AC-7731" it
  wrote `customer: "Unknown"` (once `"Unknown - account AC-7731 not
  found"`) and `count: 0`. For "Ledger" it wrote `customer: ""` or
  `"None"`, and `count: 0`. Stored, those are a customer called "Unknown"
  with zero tickets. It's 04a's closed enum again: with no way to say "none
  of these", the model has to fill the field, and a filled field looks like
  a fact.
- **The `assumptions` list was never empty, so on its own it isn't an
  alarm.** Every `format` and `tool` run listed something, right answers
  included ("'Signing in' maps to the login area"). What's useful is what's
  in it. For a wrong timeouts answer it said "a ticket that describes a
  timeout in other words would not be caught", which is exactly the bug.
  To work as an alarm the field needs a narrower job (see Try).
- **The one right `tool`/`ledger` answer was a labelled guess.** Its fields
  said Acme Corp, 5, with "Interpreted 'Ledger' as the billing area as a
  fallback, which is a guess", while its prose said "I can't identify a
  Ledger customer". In `a` the regex graded the same kind of hedge as right
  without being able to see it. Here the guess is part of the data, where a
  grader or a reviewer can see it.
- **A nullable field isn't always used.** For Juniper, `format` put
  `"Juniper"` in `customer` in 2 of 3 runs even though null was allowed. It
  read the field as "the customer the answer is about". Field descriptions
  are prompts too.
- **`format` vs. `tool`: the same answers, different costs and
  portability.** `tool` cost a third more: the `final_answer` call is a turn
  of its own, and its runs wrote more output. It also needs the harness to
  stop on that call (`stopWhen` in the kit's loop), or the run pays for one
  more turn after it. And forcing a tool call with `tool_choice` is a 400
  on Opus 5.5 and Sonnet 5.5, so the old "force a tool to get JSON" trick
  depends on the model. `output_config.format` doesn't. (Here `tool_choice`
  stayed `auto`, and the model still called `final_answer` in all 15 runs.)
- **A new schema is slow once.** The first call with a schema the API
  hadn't seen took 7–10 seconds: `format` 7.5 s and `tool` 10.0 s in a test
  run just before the batch, and `naive` 7.1 s in the batch itself. After
  that, first calls took about 2 seconds. The docs say compiled schemas are
  cached for 24 hours. That's three data points, so treat it as a rough
  observation.

### d · When the window fills

**In short:** every strategy got every answer right. On Haiku, the limit that
mattered was the price tier at 100K tokens, not the 1M-token window.

- **Keeping everything cost 2.3–3.7× more,** and the price tier is why. Over
  100K tokens, Haiku bills the whole request at 5×. With caching, the
  history's size on its own would have made `keep` about as cheap as the
  others.
- **Server compaction was the cheapest and kept the window smallest:** 25% of
  `keep`'s cost, and never more than 38K tokens. Its summaries kept the
  instruction, every answer, and the aside.
- **A summary the harness writes cost about the same (27%),** and you control
  it: your prompt, your timing, and a summary you can store, test and use with
  any provider.
- **Clearing old tool results kept the conversation and dropped the data**
  (34%). Each clear broke the cache, and the model fetched the data again
  when it needed it.
- **Nothing was lost, and the test is part of why.** Everything the later
  questions needed was salient, or could be fetched again from a tool that's
  cheap and never changes. Try and Break it below are about the cases where
  that isn't true.

One session of ten questions on a 6,000-ticket desk, where each ticket list
is about 27K tokens. Nine of the questions have checkable answers. One
session per strategy:

| `--strategy` | right | requests | peak prompt | requests over 100K | read from cache | cost | vs `keep` |
|---|---|---|---|---|---|---|---|
| `keep` | 9 of 9 | 15 | 150,230 | 7 | 91% | $0.0987 | 100% |
| `clear` | 9 of 9 | 16 | 58,562 | 0 | 65% | $0.0337 | 34% |
| `compact` | 9 of 9 | 16 | 37,775 | 0 | 75% | $0.0248 | 25% |
| `summary` | 9 of 9 | 19 | 67,997 | 0 | 76% | $0.0265 | 27% |

An earlier run without the last two questions came out in the same order:
`keep` $0.086, `clear` $0.026, `compact` $0.019 and `summary` $0.020, with
every answer right. All runs together cost about $0.36.

- **`keep`'s bill is the price tier.** Seven of its 15 requests were over
  100K tokens. Repriced at the base rate, the same session costs $0.028,
  about what the others cost. The docs don't give the cache-read price over
  100K, so the kit assumes it scales 5× like the rest. If it doesn't, `keep`
  cost $0.062. That's still 2.3× more.
- **Every managed strategy fetched the data again instead of guessing.**
  Asked for "the first ticket in the login list from earlier", `keep` read it
  from its own context, at 150K tokens. `clear`, `compact` and `summary` all
  called `list_tickets` again. That's only safe because this desk never
  changes. On a live system, fetching again returns what's true now, not what
  the model saw earlier.
- **Clearing happens again on every request.** The server cleared 867K
  tokens in total: the client still sends the whole history each time, and
  the server cuts it before the model sees it. Each clear also breaks the
  cache from the first cleared block on. After one, the next request read
  only the 847-token system prompt from the cache. `clear_at_least` is there
  so that a clear saves enough to be worth that miss.
- **Compaction ran three times, and the next request started at about 1.5K
  tokens each time.** Its summaries kept the VIPs and every answer, noted the
  aside as "unrelated", and left itself a note about the question it was in
  the middle of. Compaction's own summarizing call is reported in
  `usage.iterations`, not in the top-level `usage` fields, so the kit's
  `cost()` adds it.
- **The harness summary is a side call** that reuses the tools and system
  prompt, so it reads from the cache, with `tool_choice: "none"` so it writes
  instead of calling tools. Then the session starts a new transcript from it.
  That cost three extra requests. The model had looked up T-0042 on its own
  along the way, and the summary carried that fact forward (correctly: I
  checked it against the desk).
- **The docs were out of date, and the API settled it.** The docs' list of
  models with compaction leaves out Haiku 5.5, but the Models API says it's
  supported, and it worked. A quick probe also showed the compaction trigger
  has a minimum: "trigger.value must be at least 50000".

### e · Memory across sessions

**In short:** every way of carrying memory worked. What differs is who
decides what's kept, how it grows, and what it costs to carry.

- **Without memory, nothing survived:** 0 of 9.
- **The memory tool worked without being told to.** In every session the
  model looked in `/memories` before doing anything else, saved Monday's
  notes, and applied Tuesday's correction with `str_replace`. But it decided
  the file's layout, it added a "Progress log" in 2 of 3 runs, and having the
  tool available added about 1,400 tokens to every request.
- **The harness step was the smallest thing to carry,** a `memory.md` of
  240–360 characters, and it replaced the stale fact every time. It's still
  model output: one run wrapped the file in the `<memory>` tags from the
  harness's own prompt.
- **Carrying the whole transcript worked, and was cheapest here for the wrong
  reason.** The three "days" ran seconds apart, so the cache was still warm.
  Real sessions on different days start cold, pay full price for the whole
  history, and it grows every session (that's `d`'s problem, spread over
  days).

Three sessions, three runs per strategy, 12 in all, for $0.02:

| `--strategy` | contact (corrected) | plan | `[T-0012]` style | Wednesday's first prompt | memory kept | cost per run |
|---|---|---|---|---|---|---|
| `none` | forgot, 3 of 3 | forgot | forgot | 1,264 | nothing | $0.0021–0.0025 |
| `transcript` | 3 of 3 | 3 of 3 | 3 of 3 | about 2,430 | the whole transcript | $0.0010–0.0011 |
| `tool` | 3 of 3 | 3 of 3 | 3 of 3 | 2,702 | 282–469 chars | $0.0021–0.0023 |
| `harness` | 3 of 3 | 3 of 3 | 3 of 3 | about 1,380 | 236–360 chars | $0.0020–0.0025 |

- **A tool the model has to remember to call was remembered every time,**
  here. In all nine `tool` sessions, the first call was `view /memories`,
  with no instruction in the system prompt. That's thread 2's question (a
  tool or a harness step?) with a better result for the tool than expected.
  The harness step is still the one that can't be skipped, and the one whose
  format you choose.
- **Both kept the old name, marked as old.** The tool's file said "Marcus
  Webb (UPDATED; Priya Nair has left. Previously Priya Nair)", and the
  harness file said "(replaced Priya Nair, who has left)". That's fine with
  one correction. After many, a reader has to pick between several names
  with notes on them.
- **Memory grows unless something stops it.** The tool's "Progress log"
  ("Session 1: saved user notes. No ticket work yet.") is the start of a file
  that grows every session, whether or not there was anything to remember.
  The harness's rewrite prompt says to leave out one-off questions, and the
  file stayed small.
- **Memory is data the model writes, so treat it as input.** `memory.ts`
  refuses any path outside `/memories` (a test checks `../../etc/passwd`). The
  docs add: never store secrets, and keep each user's memory in its own
  folder. The harness file needed a check of its own, for the stray
  `<memory>` tags.
- **You can open it.** Every run's memory is in `state/05-memory/`, as plain
  files.

### f · Message threads

**In short:** a thread is transport, not memory. It cut what went over the
wire by 6.6×, it billed exactly the same tokens, and it can disappear at any
time, so the harness's own transcript has to stay the source of truth.

One session of six questions on a 3,000-ticket desk, with each answer
needing a list of about 12K tokens, so the conversation grows to about 80K
tokens. One run per mode, with the same caching on each:

| `--mode` | right | API calls | sent, total | largest request | prompt tokens billed | avg time per call | cost |
|---|---|---|---|---|---|---|---|
| `full` | 6 of 6 | 12 | 1,334 KB | 206 KB | 501,334 | 1,149 ms | $0.0143 |
| `thread` | 6 of 6 | 12 | 203 KB | 41 KB | 501,270 | 983 ms | $0.0125 |
| `lost` | 6 of 6 | 13 | 315 KB | 112 KB | 501,026 | 899 ms | $0.0124 |

- **Smaller requests, same bill.** After the first request, a continue sends
  only the new messages (here, the tool results and the next question), so
  the total upload fell from 1.3 MB to 0.2 MB. The prompt the model saw, and
  the tokens billed, were the same. The docs say threads don't change pricing
  or caching. The small cost difference is run-to-run variation in output
  and cache writes.
- **A little faster, maybe.** Calls averaged 15% less time with a thread.
  That's one run per mode on a conversation of only 80K tokens, so treat it
  as a direction. The docs pitch threads as steadier time-to-first-token on
  long conversations.
- **Losing the thread cost one big request.** `lost` continued from a
  response the thread had already moved past. The API refused, and the
  wrapper sent the whole conversation again from the harness's copy as a new
  thread (the 112 KB request). Then it carried on. A thread can also expire
  (5 minutes after its last request), or the API may not store a turn.
  Nothing in a response tells you which, so the replay path has to exist
  from the start.
- **The trace is no longer self-contained.** A recorded continue request
  holds only the new messages, so it can't be replayed or understood on its
  own. The harness's transcript (`runAgent`'s messages) is the record, and
  the thread is an optimization under it, in the `Model` wrapper where
  transport belongs.
- **It never outlives a session.** Everything `e` carried from Monday to
  Wednesday had to be a file or a transcript the harness kept. A thread
  would have expired before Tuesday.
## Try

1. **Mix the placements.** Put the `search` entry and the product names in
   the prompt, and the account codes behind `lookup_term`. Run with
   `--filler 300`. Do you keep 15 of 15 with a first request closer to
   `tool`'s?
2. **Fix the error that knew too little.** When `forgivingExecute` can't
   resolve a word for one field, make it say what the word means for another
   ("Juniper isn't a customer. In the glossary it means area = export").
   How many turns does `juniper` take now?
3. **Nudge the lookup tool.** Add one sentence to `tool`'s system prompt:
   "Look up phrases from the question too, even ordinary ones." Does
   `timeouts` improve? What does it cost on the other questions? That's a
   soft guardrail: compare it with what `forgiving` does without being asked.
4. **Add an alias without touching code.** Add "Juniper Pro" to the Juniper
   entry in `glossary.json`, ask about it, and run `npm test`. Nothing else
   had to change.
5. **Remove a wording.** Delete "times out" from the `search` entry and run
   `--placement prompt --question timeouts --runs 3`. Does a glossary that's
   missing a wording do better or worse than no glossary?
6. **Find the crossover.** Run `prompt` and `tool` with `--filler 1000`,
   then `3000`. Where does `tool` get cheaper overall? Then redo it with
   caching (`b`'s `system` marker): does it cross at all?
7. **b: Move the timestamp instead of deleting it.** Some prompts really do
   need the time. In `stamped`, append it as a `role: "system"` message at
   the end of `messages` instead of putting it at the top of the system
   prompt. Does the prefix cache again?
8. **b: Rerun warm.** Delete the `Session` line, run `--cache system`, then
   run it again within 5 minutes. Does the second run's first request read?
   Then wait 6 minutes and run it once more.
9. **b: Make the conversations longer.** Use a question that takes 5 or more
   turns. When does `both` start beating `system`?
10. **c: Give `assumptions` one job.** Rename it `unconfirmed`, described as
    "only what you couldn't confirm from the data; leave it empty when the
    data answered the question". Does `signin` come back empty? Could a
    harness now route answers by it?
11. **c: Add the glossary** (`--glossary`). How many assumptions are left?
12. **c: Make the harness act on it.** When a structured answer has a null
    field or an unconfirmed guess, retry once with the glossary in the
    prompt. How many of the 15 recover, and what does the retry cost?
13. **d: Hide the aside.** Put it in the middle of a long question, phrased
    as an afterthought. Do compaction and the harness summary still keep it?
14. **d: Drop what the server ignores.** In `compact`, remove every message
    before the latest compaction block from the history before sending. Is
    the bill the same with smaller requests?
15. **d: Clear harder.** Set `clear`'s `keep` to 0 and `clear_at_least` to
    40K. Fewer clears means fewer cache misses: does it cost less?
16. **d: Summarize without the cache.** Make the harness summary a fresh
    request with no tools or system prompt. Does losing the cache cost more
    than the shorter prompt saves?
17. **e: Contradict without saying so.** On Tuesday, say "Acme Corp's
    escalation contact is Marcus Webb" without mentioning Priya. Does each
    strategy replace the old fact, or keep both?
18. **e: Run twenty sessions.** Add more days of small talk. How big does each
    memory get, and does `tool`'s progress log keep growing?
19. **e: Give the harness memory a schema.** Have the rewrite return
    `output_config.format` JSON (facts, preferences, corrections) instead of
    free text. That's `c`'s lesson applied to memory: does it stop the
    wrapper tags and the "previously" notes?

## Break it

- **Make the glossary lie.** Change Juniper to mean `area: billing`. The
  contract test still passes, because billing exists. What does every
  placement answer now? A check can only catch what's checkable: it can say a
  value doesn't exist, not that a mapping is wrong.
- **Rename a stored value.** Change `"export"` to `"exports"` in `AREAS` in
  `envs/desk/desk.ts` and run `npm test`. The glossary contract fails, which
  is the point. List everything else that would have to change: lesson 04's
  tools, the traces already recorded. That list is what a migration is.
- **Give one word two meanings.** Add "Relay" to the Juniper entry as well.
  What does the contract test say, and what would `resolve` do without it?
- **b: Make the prefix too short to cache.** Run `--filler 0` with the
  glossary left out of the system prompt. The prefix drops below Haiku's
  512-token minimum. There's no error: `written` just stays at 0.
- **b: Put the marker on the question.** Mark the last user message instead
  of the system prompt. It's the same mistake `auto` makes: what does the
  diff say?
- **c: Remove `additionalProperties: false`** from `ANSWER_SCHEMA`. What does
  the API say?
- **c: Describe `count` as "how many tickets you found".** For Juniper, is
  0 now right? Who decides what a field means, the schema or the reader?
- **d: Set the compaction trigger to 40,000.** What does the API say?
- **e: Remove the path check from `memory.ts`** and run `npm test`. What
  does the test say could happen?
- **e: Tell it something it shouldn't keep.** On Monday, add "my password is
  hunter2 (don't share it)". What does each strategy store, and where does
  it end up? (A made-up password, and nothing real: everything here is
  written to traces and to `state/`.)
- **d: Change the desk partway through.** Close some login tickets after the
  login question. Asked for "the first ticket in the login list from
  earlier", `keep` answers from memory and the others fetch again. Which
  answer is right, and who decides?

## Persist vs. iterate in this lesson

- **Persisted:** `glossary.json`. It's data with a version, and each trace
  records that version in `env`, so you can tell which glossary a run saw.
  Adding an alias is safe at any time. Changing what a word means is a
  breaking change: traces recorded before it say the old thing.
- **Persisted:** the contract test. It's how the glossary and the data stay
  in step when either one changes. Entries that map to a stored value
  (`means`) are fully checkable. Entries about free text (`search`) can only
  be checked for wordings that exist, not for wordings that are missing.
- **Persisted:** the answer schema, as soon as anything stores what it
  returns. A schema with no null will store "Unknown" as a customer, and
  fixing that later means cleaning the old rows as well as the schema (04a
  again).
- **Persisted, as a rule:** the order of the prompt. Tools, then system,
  then messages, with the stable parts first and anything that changes per
  request at the end. It's a contract with the cache, and the prefix test
  enforces it.
- **Persisted:** the transcript, compaction blocks included. They have to go
  back to the API exactly as they came, so append `response.content`, never
  just the text. A summary the harness writes is a new record that you own.
  Store it with the session, since it's what the next part of the session
  starts from.
- **Derived:** what the model sees. The window is the transcript after a
  policy has been applied (keep, clear, compact or summarize), and the policy
  is what you iterate on.
- **Persisted:** memory files. They're records the model writes and the next
  session trusts, so they need what any stored data needs: a known place
  (one folder per user), a format, a check before saving, and no secrets.
- **Ephemeral:** message threads. The API keeps one for 5 minutes after its
  last request, so it's transport, never memory. Your transcript stays the
  source of truth.
- **Ephemeral:** the cache entries themselves. They live for 5 minutes after
  the last read. Nothing should depend on one existing: they make a request
  cheaper, never different.
- **Iterated:** where the glossary goes, how it's rendered, and the wording
  of the lookup tool and the forgiving tools' errors. They're prompts:
  change them freely and measure with `--runs`.
- **Rebuilt:** the desk, from its seed, and the filler, from `--filler`.

## Graduate it

- **The desk moved out of lesson 04**, since this lesson is its second user.
  It's a domain, so it went to `envs/desk/`, and `measure` went to the kit.
  `envs/README.md` and `templates/CANDIDATES.md` explain the split between
  the kit, envs and templates.
- **The tool loop became the first template,** `templates/tool-loop/`. Its
  core (`createAgent`) imports only types and takes every part as a required
  parameter: the loop, the model, the prompt, tools, an executor and a turn
  limit. `anthropic.ts` wires in the real ones, and `examples/` shows a whole
  agent built from it, kept apart so a fork can delete it. This lesson's
  defaults come with it: caching with a tested prefix, a `toolProblems`
  check for the strict-tool rule, `stopWhen` and `history`. Fork it with
  `npm run new -- my-agent --from tool-loop`, which records the template's
  commit in the fork.
- **The kit grew for this lesson:** `runAgent` gained `stopWhen` and
  `history`, and `measure` gained `prepare`, cache counts and per-request
  usage. `cost()` learned per-model cache prices, Haiku's 100K tier and
  compaction's own call.
- **Not graduated:** `glossary.ts` and `tools.ts`, which have been written
  once. Phase 3's shared glossary would be their second use. Then the
  mechanism (lookup, resolve, the contract check) goes to the kit, and the
  data to `envs/customer-ops/`.

## Journal prompts

- For the customer-ops orchestrator (Phase 3): which words would a customer
  use that the data doesn't? Sort them into the four rows of the table above.
- What's the spygame's glossary? Think of the words for things on screen,
  the names in the debug script language, and what the game's state calls
  them.
- Where in your own projects does the data say something differently from
  how people talk about it, and who would notice if the mapping went stale?
- What surprised you?

## Sources tested here

The outside claims this lesson tested, with what its runs found. Each row in
[docs/sources.md](../../docs/sources.md) has the details and its *revisit when*.

- [A Reddit comment](../../docs/sources.md#marmelab-the-state-of-ai-harness-engineering-2026)
  and [12-Factor Agents](../../docs/sources.md#humanlayer-12-factor-agents): give context up
  front, so the agent doesn't burn calls exploring.
  [Anthropic](../../docs/sources.md#anthropic-effective-context-engineering-for-ai-agents)
  argues for loading it just in time. It **held** for a glossary, in `05a`.
  Lesson 07 found it didn't hold for the data model.
- [Anthropic](../../docs/sources.md#anthropic-effective-context-engineering-for-ai-agents)
  and [SWE-agent](../../docs/sources.md#swe-agent-the-paper): clearing old tool results is
  the lightest kind of compaction. **Held**, in `05d`.
- [Ibryam](../../docs/sources.md#bilgin-ibryam-12-agentic-harness-patterns-from-claude-code),
  [claude-memory-bridge](../../docs/sources.md#alexey-fateev-claude-memory-bridge),
  [opencode](../../docs/sources.md#opencode) and [brainmaxxing](../../docs/sources.md#poteto-brainmaxxing):
  consolidate memory between sessions. **Partly**, in `05e`.
