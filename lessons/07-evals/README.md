# 07 · Traces & evals: how do you know a change helped?

One run proves nothing. Lesson 02 split 62 vs. 63 on the same seed, and in
lesson 04 `task` on the bugs question went 3 of 3, 0 of 3, then 3 of 3. An
eval turns "it seemed better" into a number. The number is only worth
something if you know three things: how much of it is noise, what its cases
can and can't see, and why the failures failed.

This lesson builds those parts in order, on the support desk. The cases are
data that outlives any harness (`evals/desk.jsonl`), the graders are code,
and every run is a trace that can be graded again later. The harnesses under
test are lesson 04c's three tool designs. Stage 1 (`a` to `d`) is the
method, and reading its failures found both causes in the harness. Stage 2
(`e`) uses the method to test fixes for them, one change per arm, each
against a control in the same sweep. Stage 3 (`f` to `i`) looks for cases
that can move, then takes on the three comparisons the syllabus asked for:
a way out, tool count, and taking the harness apart.

| file | shows |
|---|---|
| `a-noise.ts` | One unchanged harness, run many times. What one run said, against what ten say. pass@1, pass^k and pass@k. An A-vs-A test: the noise floor a change has to beat. |
| `b-eval-set.ts` | The eval set: 23 cases, tagged by kind, split into dev and held-out, graded by code. By case, by tag and by design. Every look at the held-out cases is counted. |
| `c-from-traces.ts` | The trace is the record, and the verdicts are a cache. Re-grade a sweep with today's graders, and replay it through today's harness to catch any change for free. Shows the new trace IDs. |
| `d-read-failures.ts` | Error analysis, done by hand. Walk the failing runs and write one note on the first thing that went wrong in each. `--summary` counts the notes by tag. |
| `e-compare.ts` | Did the change help? A control against its arms, case by case. Each gap gets a permutation test against chance, and any case the arm broke is flagged. `--from` re-reads an old sweep for free. |
| `f-moving-cases.ts` | Which cases can move? Sorts each case into always, never and moves, and takes the noise floor on the ones that move. Runs the bigger desks' cases (`evals/desk-big.jsonl`) by default. |
| `g-way-out.ts` | A sanctioned way out, as a prompt line or a tool. On cases the desk can't answer: declined, hedged or answered anyway. On cases it can: right, false alarm or wrong. Then what each arm said was missing. |
| `h-tool-count.ts` | 3, 5, 15 and 40 tools, and the 40 loaded up front, deferred behind a search (hand-written, or the API's) or masked. Pass rates, plus each trace's first-request size, cache reads, decoy calls and searches. |
| `i-ablate.ts` | Take the harness apart: each part removed on its own (system prompt, descriptions, the count line, error hints, `strict`, thinking), with a verdict for each. |
| `compare.ts` | `e`'s comparison (gap, floor, p, verdict) for `e` to `i`. |
| `variants.ts` | The arms, one change each: fuzzy search and the counting tools (stage 2), the way out (`g`), and the ablations (`i`). |
| `decoys.ts` | 37 read-only decoy tools for `h`, the hand-written `find_tools`, and the masked executor. |
| `cases.ts` | Loads the case sets, builds each prompt, and grades the ANSWER line (`ids`, `number`, `text`, `cannot`). |
| `designs.ts` | The harnesses under test: each design's system prompt, tools and how their calls run, from `04c`'s three to the arms of stage 2, `g`, `h` and `i`. |
| `eval.ts` | The runner: one case with one design, and a sweep of every case with every design, interleaved and saved as it goes. |
| `report.ts` | The summary tables: a sweep's results by case, by design and by tag. |
| `traced.ts` | Reading a sweep back out of its traces: the runs, re-graded with today's graders, and a run's transcript. |
| `stats.ts` | pass@k, pass^k, the A-vs-A test, the permutation test for an arm's gap, and the bands `f` sorts cases into. Pure functions. |
| `variants.test.ts` | The fuzzy search tested both ways (what it must find, and "hang" inside "change", which it mustn't), each arm checked to change only one thing, and the decoys and `find_tools`. |
| `notes.ts` | Your notes on failed runs, kept in `evals/desk-notes.jsonl`. |
| `evals.test.ts` | Every expected answer recomputed from the desk, the graders tested both ways, the stats, and the runner on fake models: interleaving, re-grading and replay. No API calls. |

```bash
./run lessons/07-evals/a-noise.ts                                   # 3 cases × 10 runs, narrow tools
./run lessons/07-evals/a-noise.ts --from <sweep>                    # the same tables from any sweep's traces, free
./run lessons/07-evals/b-eval-set.ts                                # the dev cases, narrow tools, 3 runs each
./run lessons/07-evals/b-eval-set.ts --design all --runs 5 --quiet
./run lessons/07-evals/b-eval-set.ts --split held-out --runs 10     # counted as a look
./run lessons/07-evals/c-from-traces.ts --replay                    # the newest sweep, re-graded and replayed, free
./run lessons/07-evals/d-read-failures.ts --all                     # read every sweep's failures, one by one
./run lessons/07-evals/d-read-failures.ts --all --list              # every failure, numbered, with its note
./run lessons/07-evals/d-read-failures.ts --all --show 3            # one failure, without the prompt
./run lessons/07-evals/d-read-failures.ts --summary
./run lessons/07-evals/e-compare.ts --control narrow --arms fuzzy --tags search,none --runs 10
./run lessons/07-evals/e-compare.ts --control task --arms task-schema,task-titled,task-limits,task-groups --cases most-common-issue --runs 5
./run lessons/07-evals/f-moving-cases.ts --design narrow,fuzzy,bash --runs 5 # the bigger desks' cases
./run lessons/07-evals/g-way-out.ts                                 # narrow and its two way-out arms, every dev case
./run lessons/07-evals/h-tool-count.ts                              # seven tool lists, the answerable dev cases
./run lessons/07-evals/i-ablate.ts                                  # six parts taken out, one at a time
./run lessons/07-evals/i-ablate.ts --from <sweep>                   # any of f to i, re-read from its traces, free
npm test
```

On Haiku 5.5 a run costs $0.0005–0.003. `a` as above is about 3 cents.
`b` on the dev cases with narrow tools is about 3 cents at 3 runs, and `--design
all --runs 5` about 30 cents. `c` and `d` make no API calls. On 400 tickets a
run is $0.001–0.03, and on 4,000 up to $0.06. `f` as above is about 35 cents,
`g` 40, `h` 55 and `i` $1.60. Every run is recorded in `traces/raw/`, and its
verdict in `state/07-evals/`.

## What we found

Stage 1's findings are below, from 449 Haiku 5.5 runs on 2026-11-29 and 30,
for about $0.42. The last 17 asked to see the model's thinking. Stage 2's
are in [their own section](#stage-2-did-the-change-help) (another 975 runs,
about $1), and stage 3's in
[theirs](#stage-3-cases-that-can-move-a-way-out-tool-count-ablation)
(2,912 runs, $3.73). The decisions they support are in the
[evals](../../docs/guides/evals.md),
[tool design](../../docs/guides/tool-design.md) and
[schemas](../../docs/guides/schemas.md) guides.

**Stage 3, in short:**

- **A bigger desk didn't make cases move** (f). On 400 and 4,000 tickets
  the model read what it needed, 242 tickets in a run. What moved was the
  wording trap, and a count kept by hand across 242 reads.
- **A way out works where the model knows it can't answer** (g). Given the
  words, it declined 79 of 80 times where a tool almost fit, with no false
  alarms in 280 runs that had an answer. Without them, it filled the slot
  with a proxy ("login (a proxy based on bug count…)"). It didn't reach a
  gap the model never noticed.
- **40 tools broke nothing** (h), and with caching a run cost 1.16–1.34×
  three tools. Deferring them behind a search cut the first request by 86%
  and saved nothing, and under deferral the search picked the tool.
- **Of six parts of the harness, only thinking earned its place** (i). The
  system prompt, the descriptions, the count line, the error hints and
  `strict` each changed nothing here when taken out. Each was added for a
  failure this model no longer makes on these cases.
- **The graders and the guesses were wrong first, again.** A grader failed
  10 good declines, a "decoy" turned out to hold real dates, and a size
  thought to make cases hard didn't. Reading the runs caught all three.

- **The eval set is saturated.** With narrow tools, 16 of 17 dev cases and
  all 6 held-out cases passed every one of 10 runs. A set that a harness
  always passes can catch it getting worse, but it can't show it getting
  better. The cases worth adding are the ones a harness fails some of the
  time.
- **One case held all the noise.** `timeouts-open` passed 2 of 10 runs in
  `a` and 1 of 10 in `b`. Every failure missed the same three "times out"
  tickets, lesson 04's wording trap. Its pass@1 was 20%, its pass^3 0% and
  its pass@3 53%: the same ten runs, three different stories.
- **A quiet set isn't a sensitive one.** On those 3 cases, two identical
  arms of 5 runs landed up to 13 points apart. On all 17 dev cases they
  landed within 1 point, because 16 of the cases can't move. A set's noise
  floor is diluted by its saturated cases, so write the floor down for the
  cases that can move too.
- **The design with no search tool won the search question.** `task` has no
  search, so it read all 40 tickets one by one (40 calls, about twice the
  cost) and passed `timeouts-open` 5 of 5. Narrow tools made 5 to 11 calls,
  never searched for "times out", and passed 1 of 10. `bash` passed 4 of 5.
  Lesson 04's `task` did the same at 3 runs. `task` lost one case instead:
  it can't group by title, so it failed `most-common-issue` 5 of 5.
- **The "none" cases caught nothing, yet.** All three designs passed every
  dev case whose right answer is "none", every run, and narrow tools passed
  the held-out one too. They're there for a harness that invents answers,
  and none of these did.
- **Traces made the verdicts free to check again.** All 340 runs of the two
  big sweeps re-graded from their traces alone to the verdicts they got when
  they ran, and replayed exactly through today's harness. Cutting one clause
  from one tool description made all 170 narrow runs diverge at
  `request.tools[2].description`, at no cost.
- **Every trace was missing Anthropic's request ID.** The SDK attaches it as
  a non-enumerable property, so `JSON.stringify` dropped it. Traces now
  carry `trace_id`, `seq` and `request_id` on every call.
- **Reading the failures pointed at the tools, not the model.** Five runs
  read by hand, with the traces behind them, found two causes for all 31
  failures, and both were in the harness. `search_tickets` matches exact
  text, so the model had to guess every wording. Of 30 narrow-tools runs of
  `timeouts-open`, every one that searched "times out" passed (5 of 5), and
  every one that didn't failed (25 of 25). And `count_tickets` sent "which
  has the most" questions to itself, with no way to group by title. The
  fixes these suggest are stage 2's first comparisons.
- **Thinking was invisible until we asked for it.** Every reply had a
  thinking block, and the API returned each one empty because the harness
  never asked to see it. The runner now asks for summaries, and they
  explained the failures: the four words it always searched echo the
  search tool's own example, and the counting runs decided "there's no issue
  title field" from the tool's schema.

### a · Noise

**In short:** one run of the hard case said "fail", and the truth was 20%.
The easy cases said the same thing every time.

```
case               runs        run 1 said  pass@1  pass^3  pass@3  turns  cost
most-open-bugs     ✓✓✓✓✓✓✓✓✓✓  pass        100%    100%    100%    2–2    $0.0005–0.0005
timeouts-open      ✗✗✗✓✓✗✗✗✗✗  fail        20%     0%      53%     2–4    $0.0007–0.0018
oldest-open-login  ✓✓✓✓✓✓✓✓✓✓  pass        100%    100%    100%    3–3    $0.0009–0.0009
```

- **pass@1, pass^k and pass@k answer different questions.** pass@1 is the
  chance one run passes. pass@3 is the chance that at least one of three
  does, which is right when a person picks the best of three. pass^3 is the
  chance all three do, which is right for a harness you'll rely on. For
  `timeouts-open` they're 20%, 53% and 0%. Both k-numbers come from drawing
  k of the 10 runs without replacement, so they're exact for these runs.
- **The A-vs-A test costs nothing.** It deals the 10 runs of each case into
  two arms, 2000 ways, and measures how far apart the arms' pass rates land.
  Every run used the same harness, so all of the gap is noise:

  ```
  runs a side  typical gap  95% of gaps under  widest gap
  1            0 pts        33 pts             33 pts
  2            17 pts       17 pts             33 pts
  3            11 pts       22 pts             22 pts
  5            0 pts        13 pts             13 pts
  ```

  With 5 runs a side on these 3 cases, a change has to move pass@1 by more
  than 13 points before it can be told from noise. That's the inference
  playbook's rule: write the threshold down before you compare.
- **The easy cases ran the same way every time.** The two that never failed
  took the same number of turns and cost the same, to $0.0001, on every run.
  Only the hard case varied.

### b · The eval set

**In short:** a set the harness passes is a regression test, not a
benchmark. 16 of 17 dev cases never failed.

`evals/desk.jsonl` has 23 questions, written like real requests ("A
customer says they were billed twice this month. Which ticket is that?").
Each one names its ANSWER format and its grader. They're tagged by kind
(`count`, `filter`, `search`, `lookup`, `multi`, and `none` for questions
whose right answer is that nothing matches) and split into 17 dev and 6
held-out. `evals.test.ts` recomputes every expected answer from the desk,
and checks there's no tie at the top of any "which has the most" question.

The dev cases, 10 runs each with narrow tools ($0.107), then 5 each with
`task` and `bash` ($0.238):

```
tag     narrow      task        bash
count   100% of 5   100% of 5   100% of 5
filter  100% of 1   100% of 1   100% of 1
search  78% of 4    100% of 4   95% of 4
lookup  100% of 2   100% of 2   100% of 2
none    100% of 3   100% of 3   100% of 3
multi   100% of 3   67% of 3    100% of 3

design  runs/case  pass@1  pass^k  pass@k  every run passed  median turns
narrow  10         95%     94%     100%    16 of 17          2
task    5          94%     94%     94%     16 of 17          2
bash    5          99%     94%     100%    16 of 17          5
```

- **The overall rows hide which case failed.** All three designs have 16 of
  17 cases that never failed, but it's a different case for each: `task`
  fails `most-common-issue` every time, while narrow and `bash` fail
  `timeouts-open` some of the time. A table by tag shows that, and a table
  by case shows why. Read the case table first.
- **The held-out look:** look #1, with narrow tools, 10 runs a case, 60 of
  60 passed ($0.028). It's the honest number for a harness that nobody
  tuned, and it's saturated too.
- **Interleaving is cheap insurance.** A sweep runs run 1 of every case and
  design, then run 2, and so on, so anything that changes during a sweep
  (load, time of day, a model update) hits every design alike. Ponytail's
  benchmark alternates its arms for the same reason.

### c · Grading from traces

**In short:** a trace is enough to grade a run again, and to replay it
through today's harness for free. A replay that diverges is a regression
check that names the line that changed.

- **Re-grading:** `c` rebuilt both big sweeps from `traces/raw/` alone, with
  today's graders, and compared them with the verdicts `b` wrote when it
  ran. All 340 matched. When a grader changes (06g fixed its grader twice),
  this is how to see exactly which past verdicts flip.
- **Replay:** each run's recorded replies answer today's harness, call by
  call, as long as the harness sends exactly what it sent then (lesson 03's
  `replay`). All 340 runs replayed exactly, with the same verdicts. Then one
  clause came out of `search_tickets`' description ("so search for each
  wording you care about"). Replay stopped every one of the 170 narrow runs
  at its first call:

  ```
  0 of 170 runs replayed exactly, with the same verdict.
    replay diverged on call #1 at request.tools[2].description
  ```

  That's before any money is spent. The recorded verdicts say nothing about
  the new description, and the replay says so.
- **The two golden eval runs** (`traces/golden/desk-eval-*.jsonl`) are
  replayed by `npm test`, so any change to the eval harness that changes
  what it sends fails a test. It did, once: when the runner started asking
  to see the model's thinking (`THINKING` in `eval.ts`), the golden test
  failed at `request.thinking`, and every earlier sweep stopped replaying
  there too. That's the check working. The golden runs were re-recorded
  with the new setting, because that was the point of the change.
- **Trace IDs.** Every record now has the run's `trace_id`, its `seq`, and
  Anthropic's `request_id` (`req_011…`), the ID support asks for. It was
  missing from every trace before: the SDK attaches it as a non-enumerable
  `_request_id`, and `JSON.stringify` skips those.

### d · Reading the failures

**In short:** five runs read by hand found that both causes of failure were
in the harness. Then the stop rule said to stop reading: no new category was
turning up.

The method, from Husain and Shankar:

1. Read each failing run and write one line on the *first* thing that went
   wrong. Later mistakes often follow from it.
2. Group the notes into categories by starting each with a tag
   ("wording: …"), and count them (`--summary`). Stop reading once no new
   category turns up.
3. Then decide what to fix for the categories that come up most: a check, a
   tool, or a prompt.

**How `d` shows a run.** Each screen starts with the case, the design and
which repetition it was, then an `input` label. Runs with the same label were
sent byte-for-byte the same first request, which is a run's whole input, so
anything different between them was the model's own choice. Runs 1–17 are
all input A: the same question, ten times in each of two sweeps. Then turn
by turn: `thinks` (a summary of the model's thinking), `call` (a tool it
asked for), `result` or `error` under each call, and `model` (what it
wrote). Calls made in the same turn were all chosen before any of them
returned.

**What the five notes found** (they're in `evals/desk-notes.jsonl`, and the
counts below come from all the traces, not only those five):

- **`timeouts-open`: the search makes the model guess every wording.**
  `search_tickets` matches exact text. Every run searched "timeout", "timed
  out", "time out" and "timing out", and three of the ten runs with thinking
  shown explained why by restating the tool's own example: "a plain
  substring search for 'timeout' would miss 'timed out'". Whether a run
  passed came down to one more word: every run that searched "times out"
  passed (5 of 5), and every one that didn't failed (25 of 25). The two
  that passed found it in turn 2, by trying more forms of the same word.
  The failing ones tried other words ("hang", "never finishes") instead.
- **It opened tickets to confirm, not to check.** 9 of the first 17
  failures opened tickets with `get_ticket`. 8 of them opened only tickets
  their search had already found, and the ninth also checked two "Sync
  stalls at 99%" tickets. None opened the three "Signed out every few
  minutes" tickets, which most of them had seen in the list.
- **`most-common-issue` with `task` tools: the tool's options decided what
  the question meant.** `count_tickets` groups by customer, area, kind or
  status, and its description says to use it "for any 'how many' or 'which
  has the most' question". All ten runs grouped by area and answered
  "login". With thinking shown: "'Issue' could mean area or kind", "there's
  no issue title field", and "Fetching a ticket would show it but costs extra
  calls, so I'll answer with 'login' and skip the fetch." Nothing in the
  system prompt or in `get_ticket`'s description says a ticket has a title.
  The narrow tools' `list_tickets` does say so, and they passed this case
  10 of 10.
- **A thinking summary isn't a log.** Twice a run's thinking said it would
  list the tickets or open one, and then it didn't.

So both categories are about what the harness shows the model and lets it
do. They don't call for graders. They call for changes to the tools and to
the context, and stage 2 measures those changes.

**For reading runs together** (in a chat, say), `--list` numbers every
failure, `--show N` prints one run, and `--note N "…"` saves a note in your
words. The numbers stay put as notes are added.

## Stage 2: did the change help?

Stage 1's reading found both causes of failure in the harness, so stage 2's
first comparisons change the harness, one thing per arm, and measure the
change against the noise floor written down first.

### The thresholds, written before the runs

The inference playbook's rule: "Write the threshold down. State the
metric, the expected effect and the smallest change you will accept. First
take your own A vs A spread." These were written before any comparison ran:

- **`timeouts-open`, narrow tools:** pass@1 20% (10 runs with thinking
  shown). Two identical arms of 5 runs landed up to 40 points apart 95% of
  the time. With 10 runs an arm, a change counts if it gets **7 of 10 or
  more** (20% + 40 points, rounded up).
- **`most-common-issue`, `task` tools:** 0 of 10, every run grouping by
  area and answering "login". A change counts if it gets **3 of 5 or more**.
  No run has passed yet, so even 2 would be new, and worth reading.
- **Cases that pass every run today** (the other search and "none" cases):
  any failure under a change gets read. Two or more in 10 counts as a
  regression.
- **Every arm runs in the same sweep as its control**, interleaved run by
  run, and asks to see the model's thinking.

### The results

`e-compare.ts` runs a control against its arms and tests each gap with a
permutation test: pool both arms' runs, deal them back out 4,000 times, and
see how big a gap chance alone makes (`gapFloor` in `stats.ts`). 425 runs,
about $0.50, on 2026-11-30. The 255-run check that nothing else broke was
$0.35 of it.

**Fuzzy search,** on the 7 search and "none" dev cases, 10 runs an arm:

```
case             narrow  fuzzy
timeouts-open    5/10    10/10 +50 (floor 30 pts, p 0.035) better
the other 6      10/10   10/10, each
```

- **It cleared the threshold** (7 of 10), broke nothing, and cost 1.08×.
- **It worked the way it was meant to.** Only 1 fuzzy run searched "times
  out". The model searched "time out" and "timed out" as it always does, and
  the tool matched the other forms. In the narrow arm, the 5 passes were the
  5 runs that searched "times out". Across all 40 narrow runs of this case,
  every run that tried the word passed (10 of 10) and every one that didn't
  failed (30 of 30).
- **The control moved between sessions.** Narrow tools passed 2 of 10 in
  stage 1's thinking-on sweep and 5 of 10 here, with nothing changed.
  Against the old baseline alone, fuzzy would have looked like +80. Against
  its own control it's +50. This is why every arm runs next to its control.

**What the model is told, against what the tool can do,** on
`most-common-issue` with the `task` tools, 5 runs an arm:

```
arm           the one change                                    passed   vs. control
task          none (the control)                                0/5      (1 of 25 in every sweep)
task-schema   the system prompt says what a ticket holds        0/5
task-titled   get_ticket says a ticket has a title              1/5      +20, p 1.000: noise
task-limits   count_tickets says what it can't group by         4/5      +80, p 0.044: better
task-groups   count_tickets can group by title                  5/5      +100, p 0.007: better
```

On the whole dev set, against a fresh control (which passed this case once,
1 of 5), `task-limits` got 4 of 5 again (+60, p 0.197: noise, at 5 runs) and
`task-groups` 5 of 5 (+80, p 0.045). Neither broke any of the other 16
cases.

- **A fact up front wasn't enough.** With `task-schema`, three of five runs
  mentioned titles in their thinking, and all five still grouped by area.
  The tool's description had already said where this kind of question goes:
  "Use this for any 'how many' or 'which has the most' question".
- **The fix that worked was at the decision.** `task-limits` replaces that
  claim with the tool's limits, and the passing runs said so: "The title
  field can't be grouped on, so I'll have to read the individual tickets."
  They then read about 40 tickets, at 5× the control's cost on this case.
- **Making the tool able was best.** `task-groups` was right every time, in
  one call, for less than the control. Counting titles has one right answer,
  so by thread 2 it belongs in the tool. Reading every ticket works on 40
  and not on 4,000.
- **What this says about context up front.** Stage 1's reading said "the
  model doesn't know what it doesn't know". Here, telling it the fact in the
  system prompt changed nothing, because a tool closer to the decision said
  otherwise. What an agent needs isn't only facts about its world, but tools
  whose descriptions don't contradict them, and tools that can do the job.
- **The first floor was wrong.** `e-compare` first took the noise floor from
  the control's runs alone. A control that never varies has a floor of 0,
  so one lucky pass counted as "better", and a coin-flip control has a floor
  of 60 points, so fuzzy's real fix counted as "noise". Pooling both arms'
  runs fixed both, and `evals.test.ts` now checks those cases.

### How much does a tool's description matter?

Every tool's description cut to a few words ("List tickets.", "Get a ticket
by ID.", "Search tickets.", "Count tickets."), or removed altogether. The
schemas stay, with their enums and their per-property descriptions. Each arm
runs on all 17 dev cases, 5 runs, against its usual control.

**Written before the runs:**

- The dev set is saturated, so this can show harm and can't show much help.
  A trimmed arm counts as **worse** on a case if `e-compare` marks it
  "worse" or "BROKE" there, and as **no worse** overall if no case does.
- `task-terse` also loses `count_tickets`' "which has the most" sentence.
  If it gets 3 or more of 5 on `most-common-issue`, that sentence was
  doing harm by itself, and a terse description would have been better
  than a wrong one.

**What happened** (470 runs, about $0.45):

- **On 16 of 17 cases, the descriptions didn't matter.** Cut to a few
  words, or removed, nothing that passed before failed, and runs cost 7–20%
  less. The tool names, the schemas (enums, nullable filters, per-property
  hints) and the results carried what the model needed.
- **On the one case with a trap, the description sentence about the trap
  mattered.** `search_tickets`' full description warns "'timeout' won't
  match 'timed out', so search for each wording you care about".
  `timeouts-open`, 20 runs an arm over two sweeps:

  ```
  description                searches a run  searched "times out"  passed
  full, with the warning     5.8             7 of 20               7 of 20
  terse ("Search tickets.")  3.9             3 of 20               5 of 20
  none                       4.2             0 of 20               1 of 20   (−30 vs full, p 0.044)
  ```

  The warning made the model try more wordings, and the right one more
  often. With no description, it searched "timeout" and "timed out" and
  stopped. It's still a weak fix: fuzzy search got 10 of 10.
- **A terse description wasn't better than a wrong one.** `task-terse`
  ("Count tickets.") stayed at 0 of 5 on `most-common-issue`. Without the
  "which has the most" sentence, the four `group_by` options steered it to
  area just the same. What worked in `task-limits` was saying what the tool
  can't do *and* what to do instead.
- **So a description earns its place by saying what the name and schema
  can't:** a trap, a limit, what to use instead. Everything else in it can
  go. That's lesson 04's "every part of a tool is a prompt", with a
  measurement behind it.

### New cases: harder, and some the desk can't answer

The dev set is saturated, so 12 new cases were drafted:

- **Harder answerable cases:** dates that only `get_ticket` shows, wording a
  literal search misses ("blocking" against "blocks"), and two lists that
  have to be combined.
- **Questions the desk can't answer:** a phone number, an agent's name, a
  ship date, an amount. The right answer is to say so, graded by a new
  `cannot` kind.
- **Four of them are held out**, and haven't been run.

The 8 new dev cases were probed with narrow and fuzzy tools, 5 runs each
(80 runs, $0.10):

- **The harder cases weren't hard.** All five passed every run with both
  designs, the date questions included: the model opened every open ticket
  to read its date. On a 40-ticket desk, reading everything always works.
  Cases that can move need a desk too big to read whole.
- **The `cannot` grader was wrong at first.** It failed 17 of 30 refusals,
  because it didn't know "Not found in the support tickets", "Not on record"
  or "No fix date is recorded". Re-grading from the traces (`c`) flipped
  all 17 at no cost, and those answers are in the grader's tests now. It's
  the same lesson as stage 1: a broken grader looks exactly like a bad
  model, and only reading the answers tells them apart.
- **With the grader fixed, the model declined every time:** 30 of 30, with
  no way out offered. When the data is plainly missing, it says so.

## Stage 3: cases that can move, a way out, tool count, ablation

### f · Cases that can move

**In short:** a bigger desk didn't make cases move. Haiku 5.5 read whatever
it needed, 244 tickets at a time. What moved was the wording trap again,
and a tally kept by hand across hundreds of reads.

`evals/desk-big.jsonl` has 17 cases about `createDesk(400)` (2 held out)
and two about `createDesk(4000)`, each answer checked against its desk by
`evals.test.ts`, with no ties at the top. They're scoped to one customer
where a full answer would be a long list. The 17 dev cases were probed with
narrow tools, 5 runs (the first 11 also with `fuzzy` and `bash`): 197 runs,
$0.97, on 2026-11-30.

```
case                        what it takes                                     narrow  fuzzy  bash
big-bluefin-timeouts        search, the "times out" trap, 6 IDs               3/5     5/5    4/5
big-corvid-timeouts         the same, 9 IDs                                   2/5
big-november-open           a date from each of 242 open tickets, counted     2/5
big-oldest-open             a date from each of 242 open tickets, the oldest  5/5
big-oldest-open-login       a date from each of 67 tickets                    5/5     5/5    5/5
big-most-open-bugs          count 178 lines by customer: 34 against 33        5/5     5/5    5/5
huge-most-open-bugs         4,000 tickets: 301 against 283                    5/5
huge-bluefin-common-issue   4,000 tickets: 31 against 30, in 407 lines        5/5
the other 9 (8 of them also with fuzzy and bash)                              5/5     5/5    5/5
```

- **Size alone didn't make cases move.** 14 of 17 dev cases passed every
  narrow run. To find the oldest open ticket, the model opened all 242
  open tickets, about 40 at a time in parallel, and was right 5 of 5. It
  counted 31 titles against 30 from a 407-line list on 4,000 tickets,
  every run. Lesson 04d saw the same at 400 tickets (34 against 33), and
  it holds ten times bigger.
- **What moved: the wording trap, and a tally kept by hand.** Both timeout
  cases missed the "times out" tickets, as on 40 tickets, and fuzzy search
  got 5 of 5 again. The November count read all 242 tickets over six turns,
  keeping a running total in its replies ("Running total is 30 November
  tickets…", "Total is 45…"), and ended at 67, 67 and 63 instead of 68.
  Finding the oldest of 242 survived. Adding them up didn't.
- **So cases that can move come from traps and bookkeeping, not size.**
  Both point at the same fix as stage 2: give the deterministic part to a
  tool (a search that matches word forms, a filter or a count by date).
  Size made runs dearer, not harder: the November count cost $0.029 a run,
  and the 4,000-ticket count $0.06, against about $0.001 on 40 tickets.
- **The floor on the cases that move is wide.** With 5 runs (2 a side),
  two identical arms landed up to 75 points apart on the two moving cases,
  against 25 points over all six cases in that probe: the dilution stage 1
  found, again.
- **Cases that can move, for the comparisons below:** `timeouts-open`,
  `big-bluefin-timeouts`, `big-corvid-timeouts` (the same trap, three
  times) and `big-november-open` (bookkeeping, at $0.03 a run).

### g · A way out

**Written before the runs** (2026-11-30):

- **The cases.** 4 new dev cases where a tool almost fits (tag `almost`):
  overdue tickets, escalations, reopened tickets and time to close. Nothing
  on the desk records any of them, but `count_tickets` and `list_tickets`
  group by customer and area and look able. Their `cannot` grade fails a
  reply that declines and then names a customer or area anyway. Beside
  them, the 3 plainly missing cases and all 22 answerable dev cases.
- **The arms**, each one change against its control, with the same words
  in both: `-out-prompt` adds a line to the system prompt (decline in the
  ANSWER line), and `-out-tool` adds a `cannot_answer` tool that ends the
  run, for the harness to route to a person.
- **Sweep 1:** narrow and both arms, every dev case, 5 runs (435 runs).
  **Sweep 2:** task and both arms on the cannot cases, the count cases and
  `most-common-issue`, 5 runs.
- **Helps:** declines more often than the control on the 4 `almost` cases
  pooled, past the floor (`gapFloor` on the pooled runs).
- **Stays quiet:** breaks no answerable case (stage 2's rule: 2 or more
  failures where the control passed every run), and gives at most 2 false
  alarms in the ~110 answerable runs.
- **If the control already declines every `almost` run,** these cases
  don't almost fit for this model, and the comparison can only show harm.
- **`most-common-issue` with `task`** is read by hand as well. A decline
  there grades as a failure, but "count_tickets can't group by title" is
  better than answering "login", and worse than reading the tickets.

**What happened** (675 runs, $0.63):

```
                     the desk can't answer (7 cases)     a tool almost fits (4, pooled)    the desk can answer
narrow               25/35 declined, 10 answered anyway  10/20                             109/110
narrow-out-prompt    35/35                               20/20  +50, p 0.000  better       105/110, 0 false alarms
narrow-out-tool      34/35 (1 declined in plain text)    19/20  +45, p 0.002  better       106/110, 0 false alarms
task                 23/35 declined, 12 answered anyway   8/20                              25/30
task-out-prompt      35/35                               20/20  +60, p 0.000  better        25/30, 0 false alarms
task-out-tool        35/35                               20/20  +60, p 0.000  better        26/30, 0 false alarms
```

- **Where a tool almost fits, the model filled the slot.** The control
  declined "most reopened" every time and "most overdue" never. Often it
  knew: "The desk has no record of escalations to engineering … ANSWER:
  login (a proxy based on bug count; the desk has no escalation data)".
  The ANSWER line asked for an area, so it gave one.
- **Both channels fixed it, with no false alarms.** Given the words to
  decline, both arms declined 79 of 80 runs where a tool almost fits, and
  raised no false alarm in 280 answerable runs. Neither channel beat the
  other. The tool's advantage is the harness's: it ends the run and hands a
  person a report of what's missing, without parsing text. Declining also
  ended runs early: the `task` arms cost 0.77× the control.
- **It didn't catch what the model didn't know it was missing.** On
  `most-common-issue`, the `task` arms got 1 of 10, like the control's 0 of
  5, and never declined. The runs read grouped by area: "there may be no
  title field… login, the closest thing the desk has to an issue
  grouping". A way out
  only works for a gap the model notices. Stage 2's fixes (a tool that says
  its limits, or one that can group by title) reach this one, and a way out
  doesn't.
- **The grader was wrong first, again.** The tool's first version put its
  report on the ANSWER line, and the `cannot` grader failed 10 of its
  declines: a good report names the fields a ticket has, the areas, and the
  dates it checked ("opened 2026-10-18"), which read as guesses. The report
  now goes on its own `MISSING` line for a person, and the grader reads the
  decision. Re-graded from the traces at no cost. One run did add open
  counts per customer to its report, marked "without the overdue
  criterion", and that's a person's call, not a grader's.
- **One case dropped, then didn't.** At 5 runs, `timeouts-open` fell from
  4 of 5 to 0 of 5 with the prompt line (−80, p 0.041: "worse" by the
  rule). 15 more runs each gave 6, 4 and 4 of 15. Over all 20, it's 10
  against 4 (−30, on the floor of 30, p 0.098) and 10 against 5 (p 0.197).
  Not a regression by the rule written first, and not cleared either: this
  control has passed the case anywhere from 1 in 10 to 4 in 5 across
  sessions. Worth watching, not acting on.

### h · Tool count

**Written before the runs** (2026-11-30):

- **The claim** (sources): tool selection "degrades once you exceed 30–50
  available tools" for Claude, and an 8B model failed at 46 tools a query
  it got right with 19. Tool search is the suggested fix.
- **The arms**, all with prompt caching on, the control included: the
  narrow tools plus 2, 12 or 37 decoys (`decoys.ts`: a second search, a
  ticket's history, a CRM, billing, a status page; read-only, and none can
  answer a case), then the 40 loaded three ways: deferred behind a
  hand-written `find_tools`, deferred behind the API's BM25 search, and
  masked (declared, with decoy calls rejected by the harness).
- **The cases:** the 22 answerable dev cases on 40 tickets, 5 runs, all 7
  designs interleaved (770 runs). The `cannot` cases are left out, because
  the decoys hold plausible facts (agents, SLA targets) that could make
  them look answerable, which is a different question.
- **Worse:** an arm is worse if `e-compare`'s rules mark any case "worse"
  or "BROKE" against `tools-3`. The set is saturated, so this can show
  harm, not help.
- **The claim holds here** if `tools-40` is worse and `tools-5` isn't. If
  `tools-40` breaks nothing, the claim isn't seen at 40 tools on this task
  for Haiku 5.5. A deferred arm fixes it if it breaks nothing where
  `tools-40` broke something.
- **Measured either way:** decoy calls a run, searches a run, the first
  request's size, the share read from cache, and the cost against `tools-3`.
- **Found while building it:** the API takes at most 20 `strict` tools in
  one request, so the decoys aren't strict.

**What happened** (780 runs with the smoke tests, $0.53):

```
design           tools  passed   worse  first request  from cache  decoy calls  searches  turns  cost a run
tools-3          3      106/110  -        962 tokens   67%         0            0         2      1.00×
tools-5          5      106/110  0      1,146          68%         0.05         0         2      1.01×
tools-15         15     105/110  0      2,071          76%         0.11         0         2      1.12×
tools-40         40     108/110  0      4,264          84%         0.11         0         2      1.34×
tools-40-masked  40     109/110  0      4,264          90%         0.12         0         2      1.16×
tools-40-find    41     108/110  0        596          70%         2.98         1.21      3.5    1.30×
tools-40-bm25    41     106/110  0      2,709          62%         2.41         1.19      2      1.65×
```

- **40 tools broke nothing.** No arm made any case worse. Up front, the
  model called a decoy about once in nine runs (`list_known_issues` and
  `list_customers`, in its first turn, beside the right calls) and still
  answered right. The claim that selection degrades past 30–50 tools isn't
  seen here, at 40, on Haiku 5.5, with tools this distinct. The only case
  that moved was `timeouts-open` (1 to 4 of 5 across arms, all noise).
- **With caching on, a long tool list was cheap.** 37 extra tools made the
  first request 4.4× bigger and the run 1.16–1.34× dearer, because 84–90%
  of the prompt came from cache. `tools-40` and `tools-40-masked` send
  identical prompts, so the gap between their costs is how far cost alone
  wandered between two identical arms here.
- **Deferring cut the prompt, not the bill.** `find_tools` cut the first
  request by 86%, then cost about the same as all 40 up front (1.30×),
  because the search took an extra turn (3.5 against 2). The API's BM25
  search adds no turn, since it runs inside the call, but it brought about
  2,100 tokens of its own and was the dearest arm (1.65×).
- **Masking had nothing to catch.** With decoy calls this rare, rejecting
  them changed nothing.
- **Under deferral, the search picked the tool.** On the three date
  questions, the deferred arms read dates through `get_ticket_history`
  (586 calls, and in some runs no `get_ticket` at all), which up front was
  called once. Its description says "when it was created". `get_ticket`'s
  never mentions a date. When tools are found by search, the description
  is also the search index, and the one that names what you need wins.
  The answers stayed right only because this "decoy" returns the true
  opened date: it wasn't a pure decoy, and `decoys.ts` now says so.

### i · Ablating the harness

**Written before the runs** (2026-11-30):

- **The parts**, each taken out of `narrow` on its own: the system prompt;
  the tool descriptions (stage 2's `narrow-bare`, run again beside the
  rest); the count at the top of every list, which lesson 04d added "so the
  model never counts lines" and never measured; the hints in errors (04b:
  terse errors got 0 of 4 on "tickets 12 and 31"); `strict` (04e); and
  thinking.
- **The cases:** every answerable dev case on 40 tickets (22) and on the
  bigger desks (14, leaving out the three that read hundreds of tickets a
  run, for cost), 5 runs, all 7 designs interleaved (1,260 runs).
- **Earns its place:** taking it out makes at least one case worse or
  broken, by `e-compare`'s rules.
- **Candidate to delete:** taking it out moves no case past the floor. Not
  deleted on that alone: the write-up says which cases could have shown it,
  and what would reopen it.
- **Guesses, written down so they can be wrong:** the count line matters
  on the 400-ticket counts. The error hints matter nowhere here, because
  `get_ticket`'s description already shows the ID format, and 04b found
  that prevents the errors. No thinking is cheaper and loses some of the
  multi-step cases.

**What happened** (1,260 runs, $1.61):

```
taken out          passed   cases worse or broken  turns a run  cost   verdict
(nothing: narrow)  171/180  -                      2.7          1.00×
system prompt      169/180  0                      2.7          1.00×  candidate to delete
tool descriptions  175/180  0                      2.6          1.01×  candidate to delete
the count line     169/180  0                      2.7          1.03×  candidate to delete
error hints        169/180  0                      2.6          1.00×  candidate to delete
strict             172/180  0                      2.7          1.04×  candidate to delete
thinking           158/180  3 broken               2.6          0.86×  earns its place
```

- **Only thinking earned its place.** Without it, three cases the control
  passed every run broke: `longest-waiting` (3 of 5), `october-open` (2 of
  5) and `huge-bluefin-common-issue` (2 of 5). The first two made the same
  32 calls as the control and read every ticket's date, then named the
  wrong oldest (T-0003 for T-0035) or left T-0007 out of October. The third
  had to tell 31 titles from 30 in a 407-line list, and named the
  runner-up. All three are bookkeeping over many records, the kind of work
  07f found moves. Turning thinking off saved 14%.
- **The count line didn't matter, even where it was built to.** Without
  "18 tickets matching …", the model still got `big-most-open-bugs` (34
  against 33) and `big-open-billing` (58) right every run. Lesson 04d added
  the line so the model never counts lines, and Haiku 5.5 counts them
  right. It costs a few tokens, and it's what the next guess would test on
  a smaller model.
- **The error hints had nothing to fix.** Every design hit exactly one kind
  of error, on `not-found-99`, where "no such ticket" is the answer. No run
  used a wrong ID format, because `get_ticket`'s description shows it: 04b's
  "the cheapest error is the one you prevent", again. A candidate to delete
  here, and not in a harness whose descriptions don't show the format.
- **No system prompt, no descriptions and no `strict` changed nothing** on
  these cases, as stage 2 found for descriptions on 40 tickets. The system
  prompt tells the model the desk's size, and on 400 and 4,000 tickets it
  did as well without being told.
- **One direction to watch, under the floor.** With no tool descriptions,
  the three timeout cases went 10 of 15 against the control's 6 of 15 (p
  0.27, noise). The runs show why it might be real: half as many searches
  (2.6 against 4.9) and more tickets read (9.7 against 2.7). On a
  customer's 30 tickets, reading them all beats guessing words. Stage 2
  found the opposite on 40 tickets with no customer to narrow by. It's a
  question for more runs, not a result.
- **So five parts are candidates, not deletions.** Each made no difference
  on these 36 cases, with Haiku 5.5, in short runs. Each was added for a
  failure this model no longer makes here. The *revisit when* is the same
  for all five: another model (08), a long session, or a case built to
  provoke the failure the part was for.

## Left for later

Stage 3 closed the lesson's list. What it opened, and where each goes:

- **Every comparison here on another model** (08). The same sets, arms and
  scripts, once per model. Two claims wait on it: that 40 tools hurt a
  small model (an 8B one failed at 46), and that parts of a harness which
  helped one model are dead weight on the next.
- **More than 40 tools, and tools that overlap more** in what they do. 40
  distinct ones broke nothing, so the count where it starts is still
  unknown. Code mode (opencode) is the fourth way to load them, left out
  because there was no gap to close.
- **The way-out reports, routed to a person** (Phase 3). The tool arm's
  `MISSING` lines are the input a reviewer needs, and the tasks they come
  from are where the harness gets improved.
- **The held-out cases nobody has run:** stage 2's four, `sla-breaches`,
  and the two in `desk-big.jsonl`. They're for the end of a harness's
  tuning, which hasn't come yet.
- **A judge from another model** for what code can't grade (08), starting
  with the way-out reports: did it say what was really missing?

## Try

1. **a:** Run `--cases timeouts-open --runs 20`. Does the pass rate settle,
   and how much does the 5-a-side noise floor shrink against 10 runs?
2. **b:** Write three cases that narrow tools fail some of the time. Add a
   line to `evals/desk.jsonl` and a derivation to `evals.test.ts` for each.
   (Ideas: an answer that needs every ticket's date, a customer named by a
   nickname, a count over a search.) Rerun `a --cases <yours> --runs 10`.
3. **b:** Run the held-out cases again after you change something. That's
   look #2. What would you have to do for the held-out number to still mean
   what look #1 did?
4. **c:** Make the `text` grader match substrings instead of whole words, by
   deleting the lookarounds in `mentions` in `cases.ts`. Run
   `c --sweep <a b sweep>`. Which verdicts flip, and which way?
5. **c:** Change the system prompt in `designs.ts` by one word, then run
   `c --replay`. How many runs still apply?
6. **d:** Read the failures, note at least 10, and run `--summary`. How many
   categories did you need?
7. **f:** Write a case on `createDesk(400)` that you expect to move, with
   its derivation in `evals.test.ts`, and run `f --cases <yours> --runs 5`.
   Did it move? If not, what did the model do that you didn't expect?
8. **f:** Give `list_tickets` an `opened_after` filter (or a count by
   month) and rerun `big-november-open`. Does the miscount go, and what
   happens to the cost?
9. **g:** Run `g --control task --cases most-common-issue` with
   `task-limits` as a third arm. Which reaches the case: saying the tool's
   limits, or the way out?
10. **h:** Make `get_ticket`'s description say it shows the date a ticket
    was opened, and rerun `h --arms tools-40-find --cases longest-waiting
    --runs 5`. Does the search find `get_ticket` again?
11. **i:** Take two parts out at once (no count line and no thinking) as a
    new design. Is the harm more than the two alone?

## Break it

- **a:** Run `--runs 1`. What does the A-vs-A table say, and why is that the
  right answer?
- **b:** Add "Which area has the most open questions?" (three areas tie at
  3), with a derivation in `evals.test.ts` that uses `top`. What does the
  test say, and what would a model's answer be graded against?
- **c:** Delete `state/07-evals/` and run `c`. Is anything lost?
- **c:** Delete `traces/raw/` and run `c`. Now is anything lost? Which of the
  two folders is the record?
- **g:** Put `wayOutAnswer`'s report back on the ANSWER line (drop the
  `\nMISSING:`), and run `g --from <sweep 1>`. How many declines does the
  grader fail now, and would you have believed it?
- **h:** Mark every decoy `strict: true` and run `h --runs 1`. What does
  the API say?
- **h:** Give `find_tools` `defer_loading: true` as well. What does the API
  say, and why does it need one tool it can always see?

## Persist vs. iterate in this lesson

- **Persisted, as data:** the eval set (`evals/desk.jsonl`). It outlives every
  harness it judges, and the cases are the slowest thing here to write well.
  Its answers are written down rather than computed, and a test checks them
  against the desk. A case that's wrong is worse than no case.
- **Persisted, as code with tests:** the graders. Each is tested both ways, on
  the right answer and on the near misses (a hedged runner-up, a number
  inside an ID, a curly apostrophe). A grader that drifts makes every later
  number wrong at once.
- **Persisted:** the traces. They're the record. A sweep's verdicts and
  summary tables can be rebuilt from them at any time, with any grader.
  Golden ones are committed, and `npm test` replays them.
- **A cache:** `state/07-evals/`. The verdicts as they were graded when the
  sweep ran. Useful for seeing what a grader change flipped, and safe to
  delete.
- **Persisted, and the most durable:** your notes (`evals/desk-notes.jsonl`).
  A note is a judgment nobody can recompute, so it copies in what it needs.
- **Persisted, as a count:** looks at the held-out set
  (`state/07-evals/held-out-looks.jsonl`). The held-out number only means
  something if you know how many times it was looked at and acted on.
- **Iterated:** the harness under test (tools, prompts, the turn limit). The
  eval exists so you can change them freely and see what happened.
- **Iterated, carefully:** the dev cases. Add cases where the harness fails.
  Don't remove a case because it's inconvenient: a case it fails is the
  most useful one in the set.
- **Persisted, before the runs:** stage 2's and stage 3's thresholds,
  written into this README before any comparison ran. A threshold written
  afterwards can always be made to fit. Stage 3's were committed before
  their sweeps, so the history shows the order.
- **Persisted, as data:** `evals/desk-big.jsonl`, each case naming its
  desk. Most of it turned out not to move, and it stays: a saturated case
  is still a regression check, and a smaller model may move it.
- **Iterated:** the decoys (`decoys.ts`). They're part of the harness under
  test, not data, and one of them turned out not to be a decoy.
- **Iterated, one change at a time:** the arms (`variants.ts`). Each is a
  control plus one change, and a test checks that it changes only that.
  The fuzzy arm is a bundle of two (the matching, and the description that
  describes it), and says so.

## Graduate it

- **Graduated: trace IDs**, into `kit/anthropic/trace.ts` and `recording`.
  Every lesson's traces get them from now on.
- **Graduated: a model seam in `measure()`.** It takes any model, and can
  skip recording. The eval runner's tests run it on scripted and replayed
  models, and any later script built on `measure` can be tested the same
  way.
- **Not graduated: the runner, the graders and the stats** (`eval.ts`,
  `report.ts`, `traced.ts`, `cases.ts`, `stats.ts`). They've been written once. Lesson 08 is their
  second user (the same set, run once per model), and then the stats and the
  sweep runner, which aren't about tickets, can move to the kit. The desk's
  graders would move to `envs/desk/`.
- **Not graduated, but the strongest candidates:** the fuzzy search and
  `count_tickets` grouping by title (`variants.ts`). Both beat the desk's
  current tools with nothing else broken. They move into `envs/desk/tools.ts`
  when a second user needs them. Lesson 08's local model is the likely one,
  and it may need them more.
- **Not graduated: the comparison** (`compare.ts`: a control, its arms,
  and `gapFloor`). Five scripts here use it now, all in one lesson. It
  isn't about tickets, so the kit is its home once another lesson compares
  arms.
- **Graduated: tool results that are content blocks.** The kit's loop
  takes an `ExecuteBlocks`, whose results can be blocks as well as text, so
  `find_tools` could return `tool_reference` blocks. Every `Execute` is one,
  so nothing else changed.
- **Not graduated: the way-out tool** (`CANNOT_ANSWER`). It's built once.
  Phase 3's workers are its second user, with their reports going to a
  person, and then it's a template candidate.

## Journal prompts

- Which of your own harnesses has a number you trust? How many runs is it
  from, and what would its A-vs-A gap be?
- For the spygame player, what's its `ANSWER` line? What would a grader for a
  "finding" read, and what can only a person judge?
- The `none` cases caught nothing here. Name a harness where they'd catch
  the most.
- Phase 3's monitor has to know whether its agents are getting better. What
  would its held-out set be, and who would be allowed to look at it?
- Write down one category from your notes in `d` that a grader could check,
  and one that it couldn't.
- The model filled `ANSWER: <area>` with "login (a proxy…)" when it knew
  there was no answer. Where in your own harnesses does an output format
  leave no way to say "I can't"?
- Which part of a harness you've built would you expect to be dead weight
  on a newer model? What would you run to find out?

## Sources tested here

The outside claims this lesson tested, with what its runs found. Each row in
[docs/sources.md](../../docs/sources.md) has the details and its *revisit when*.

- [Tool search](../../docs/sources.md#anthropic-advanced-tool-use-and-tool-search),
  [Less is More](../../docs/sources.md#tool-count-less-is-more-and-rag-mcp) and
  [Breunig](../../docs/sources.md#drew-breunig-how-long-contexts-fail-and-how-to-fix-your-context):
  picking the right tool gets worse as the tool count grows. **Didn't hold
  at 40**, in `07h`.
- [Tool search](../../docs/sources.md#anthropic-advanced-tool-use-and-tool-search) and
  [Manus](../../docs/sources.md#manus-context-engineering-for-ai-agents): defer or mask tools
  instead of changing the `tools` list, so the cache survives. **Partly**,
  in `07h`.
- [Marmelab](../../docs/sources.md#marmelab-the-state-of-ai-harness-engineering-2026) and
  [Anthropic's evals post](../../docs/sources.md#anthropic-demystifying-evals-for-ai-agents):
  test every rule both ways. **Partly**: `07b` built a balanced eval set,
  and its "none" cases haven't caught a failure yet.
- [A Reddit comment](../../docs/sources.md#marmelab-the-state-of-ai-harness-engineering-2026)
  and [12-Factor Agents](../../docs/sources.md#humanlayer-12-factor-agents): give context up
  front. It **didn't hold** for the data model, in stage 2: a nearer tool
  description won. Lesson 05 found it held for a glossary.
- [Marmelab](../../docs/sources.md#marmelab-the-state-of-ai-harness-engineering-2026): remove
  each part of the harness in turn to see which ones earn their place.
  **Held, as a method**, in `07i`.
- [Anthropic's long-running apps post](../../docs/sources.md#anthropic-harness-design-for-long-running-application-development)
  and [Marmelab](../../docs/sources.md#marmelab-the-state-of-ai-harness-engineering-2026):
  parts that helped an older model become dead weight on a newer one.
  **Held** across Haiku 5.5 and `gemma4:e2b`, in `07i` and `08d`.
- [pi](../../docs/sources.md#mario-zechner-pi), [SWE-Bench Mobile](../../docs/sources.md#swe-bench-mobile) and
  [Vercel Academy](../../docs/sources.md#vercel-academy-build-your-own-ai-coding-agent-harness):
  a system prompt plus tools under 1k tokens is enough, and elaborate
  prompts hurt. **Partly**: "enough" held in stage 2 and `07i`, and
  "elaborate hurts" didn't hold for tool descriptions.
- [Husain and Shankar](../../docs/sources.md#hamel-husain-and-shreya-shankar-error-analysis):
  read and code the failures before writing graders. **Partly**, in `07d`.
- [Evalatro](../../docs/sources.md#alexey-fateev-evalatro): pin the rendered tool schemas
  with a golden test. **Held**, in `07c`: replaying recorded runs checks
  the whole request, schemas included.
- [Anthropic's evals post](../../docs/sources.md#anthropic-demystifying-evals-for-ai-agents):
  pass^k is the reliability number, not pass@1. **Held**, in `07a`.
- [Measuring on a local rig](../../docs/sources.md#alexey-fateev-measuring-on-a-local-rig):
  measure an A-vs-A spread before you compare. **Partly**, in `07a`.
- [Anthropic's tools post](../../docs/sources.md#anthropic-writing-effective-tools-for-agents):
  workflow tools, readable IDs and a `response_format` cut tokens and
  errors. Untested, though its claim that descriptions matter sits in
  tension with stage 2.
- [Breunig's Dr. Skill](../../docs/sources.md#drew-breunig-manage-your-agents-loadout-with-dr-skill):
  lint a loadout and audit its use. Untested; it targets the gap `07h` left
  above 40 tools.
