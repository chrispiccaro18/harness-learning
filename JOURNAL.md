# Journal

The most durable file in the repo. Code gets deleted, and the lesson goes here
first. `npm run retire` appends an entry for you. Add your own any time.

A good entry answers: what did I expect, what happened, and what would I do
differently in the next harness?

## 2026-11-30 · Lesson 07 (traces & evals), and new sources

*Drafted by Claude from the session, at my request. Edit it into my own
words.*

**What I expected.** That an eval set would tell us which harness was
better, and that the failures would be the model's: it would search badly,
or stop too early.

**What happened.**

- **The eval set was saturated.** Haiku 5.5 with narrow tools passed 16 of
  17 dev cases and every held-out case on every run. The harder cases I
  drafted later passed every run too: on 40 tickets, it just reads them all.
  A set the harness always passes catches regressions and can't show
  improvements.
- **Every failure we read was the harness's fault.** Reading five runs by
  hand found two causes for all 31 failures. A search that matched exact
  text made the model guess every wording: every run that searched "times
  out" passed, and every one that didn't failed. And a counting tool whose
  description claimed "which has the most" questions, and whose options had
  no title, bent "which issue" into "which area".
- **The model doesn't know what it doesn't know.** It treats what its tools
  show as the whole world. Nothing said tickets have titles, so for it they
  didn't exist: "there's no issue title field". But telling it the fact in
  the system prompt changed nothing (0 of 5), because the tool's own
  description pointed elsewhere. What worked was the tool saying what it
  can't do and what to use instead (8 of 10), and best of all a tool that
  could do the job (10 of 10, for less). Fuzzy search fixed the wording
  case outright (10 of 10 against 5 of 10).
- **Tool descriptions mostly didn't matter.** Cut to a few words, or
  removed, nothing broke, and runs got cheaper. The one sentence that earned
  its place warned about a trap (7 of 20 with it, 1 of 20 with no
  description).
- **The measuring kept being wrong before the model was.** The first noise
  floor called one lucky pass "better" and a real fix "noise". A grader
  failed 17 correct refusals. The model's thinking was invisible until we
  asked for it. Re-grading from traces and replaying them caught most of
  it for free.
- **The model already says "I can't tell" when data is plainly missing**
  (30 of 30). It answers wrongly when a tool *looks* able to answer.

**What I'd do differently in the next harness.**

- Decide what each agent needs to know about its world, put it in the first
  request, and make sure no tool description contradicts it. For a subagent
  with one job, that's the slice of the world the job touches. For an
  orchestrator, it's what each worker can see and do.
- Give each tool the capability its job needs before giving it more words.
  Spend a description on traps, limits and what to use instead.
- Give agents a sanctioned way out ("I can't answer this with what I have",
  "something here looks broken"), aimed at the cases where a tool almost
  fits, and surface what they report. That's where the harness improves.
- Write the threshold down before the runs, run every change next to its
  control, and read the failing runs and the grader's verdicts before
  believing a number.

**Also this session:** sources from alesha-pro's repos, opencode's code, and
Ponytail and Coder's Balatro stack, with "revisit when" on every tested
claim. And a check of Ollama's Anthropic endpoint for lesson 08: it keeps
mid-conversation system messages, then each model's renderer keeps, moves
or drops them. See `docs/sources.md`, and the evals and tool-design guides.
