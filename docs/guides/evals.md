# Evals: how do you know a change helped?

**The question:** you changed a prompt, a tool or a setting, and a run
looked better. Was it the change, or was it luck? And is the number you're
looking at even measuring what you think?

**Short answer:** run the change and its control in the same sweep,
interleaved, 5–10 runs each. Test the gap against chance by pooling both
arms' runs, and write the threshold down before you look. Report pass^k
next to pass@1. Grade with code that reads only the final answer line, and
test the grader both ways. Then read the failing runs, and the grader's
verdicts on them, before you believe the number. Keep every trace, because
re-grading and replaying are free. To find which parts of a harness earn
their place, take them out one at a time.

## Which number

| | it's the chance that | use it when | measured (`timeouts-open`, 10 runs) |
|---|---|---|---|
| **pass@1** | one run passes | You want the average. | 20% |
| **pass@k** | at least one of k runs passes | A person picks the best of k. Flattering otherwise. | pass@3 53% |
| **pass^k** | all k runs pass | You'll rely on the harness unattended. This is the one for production. | pass^3 0% |

The same ten runs gave three different stories. All three agreed on the
cases that never failed, so the difference only shows where it matters.
Compute the k-numbers from the runs you have, choosing k of n without
replacement, not by raising pass@1 to a power.

## How to compare

| | use it when | avoid it when | measured |
|---|---|---|---|
| **One run each** | Never, for a decision. | Always. | The hard case's first run said "fail". Its true rate was 20%. |
| **Many runs against an old baseline** | You have nothing else, and you say so. | The baseline came from another session. | With nothing changed, narrow tools went from 2 of 10 to 5 of 10 between sessions. Fuzzy search looked like +80 against the old baseline and was +50 against its own control. |
| **Each arm against a control in the same sweep, interleaved run by run, with a permutation test** | The default. Drift hits both arms alike, and chance gets a fair test. | Never. It costs one extra arm. | Fuzzy search, 10 of 10 against 5 of 10: +50, chance floor 30, p 0.035. |

**The permutation test:** pool both arms' runs, deal them back into groups
the same sizes, thousands of times, and see how big a gap chance makes. A
floor taken from the control's runs alone is wrong both ways. A control
that never varies has a floor of 0, so one lucky pass counted as "better".
A coin-flip control has a floor of 60 points, so a real fix counted as
"noise". Both mistakes happened here before the test was changed.

## Which parts of the harness earn their place

Take one part out at a time, keep the model fixed, and run the same cases
against the whole harness in the same sweep. A part earns its place if
taking it out makes a case worse or breaks one. On 36 cases, 5 runs each
(07i):

| taken out | what it was for | measured | verdict |
|---|---|---|---|
| thinking | Haiku 5.5's default: it thinks unless told not to | broke 3 cases: the oldest of 32 dates, one month's tickets, 31 titles against 30. 0.86× the cost | **earns its place** |
| the system prompt | saying what the desk is | nothing moved, on 40, 400 or 4,000 tickets | candidate |
| tool descriptions | saying when to use each tool | nothing moved (as in stage 2) | candidate |
| the count line ("18 tickets matching …") | so the model never counts lines (04d) | counted 34 against 33 right anyway | candidate |
| error hints ("IDs look like T-0042") | recovering from a bad ID (04b) | no run made a bad ID: the description shows the format | candidate |
| `strict` | valid inputs always, not usually (04e) | nothing moved | candidate |

- **A candidate isn't a deletion.** Each made no difference on these
  cases, with this model, in short runs. Most were added for a failure an
  older lesson saw, and the failure didn't happen here, sometimes because
  another part prevented it (the description's ID example). Write down
  which case would provoke the failure, and test it there before you cut.
- **What stayed was the part doing the work the cases need.** The broken
  cases were all bookkeeping over many records, the same kind 07f found
  moves.

## If cost doesn't matter

Run 20 or more a side on the cases that move, and keep a held-out set that
you look at rarely and count every look at. Ask to see the model's thinking
on every run. Read every failing run, not a sample. And put each arm's runs
through a second sweep on another day, to see whether the gap survives the
drift.

## Rules either way

- **Write the threshold before the runs.** State the metric, the smallest
  change you'll accept, and what counts as broken. Then the result can't
  move the goalposts. Stage 2 wrote its thresholds into the README first.
- **Measure an A-vs-A spread first.** Two identical arms of 5 runs landed
  up to 13 points apart on 3 cases, and 40 points apart on the one flaky
  case. A change has to beat that before it can be seen at all.
- **A quiet set isn't a sensitive one.** On 17 cases, identical arms were
  within 1 point of each other, because 16 of the cases never failed. A
  saturated set catches a change that breaks things. It can't show one that
  helps. Add cases that a harness fails some of the time.
- **Cases that move come from traps and bookkeeping, not size.** Ten times
  the tickets didn't do it: on 400 and 4,000 tickets, 14 of 17 new cases
  passed every run, because the model read what it needed, 242 tickets in
  one run. What moved was the wording trap (2 cases) and a count kept by
  hand across 242 reads (67 instead of 68). To find cases that move, look where
  the tools leave the model guessing or tallying, which is also where the
  fixes are. A bigger world mostly makes each run dearer (07f).
- **A broken grader looks exactly like a bad model.** The `cannot` grader's
  first version failed 17 of 30 correct refusals ("Not found in the support
  tickets"), and it read as "the model invents answers". It happened again
  in stage 3: a way-out tool's reports named the fields and dates it had
  checked, and the grader called 10 good declines "hedged" (07g). Read the
  answers behind a surprising score, and put the ones the grader got wrong
  into its tests.
- **When a surprising gap clears the floor, buy more runs before you
  believe it.** A way-out arm took `timeouts-open` from 4 of 5 to 0 of 5,
  "worse" at p 0.041. 15 more runs each put it at 10 of 20 against 4 of 20,
  on the floor and not past it (07g). Runs on one case cost a cent.
- **Test every grader both ways:** on the right answer, and on the near
  misses (a hedged runner-up, a number inside an ID, a curly apostrophe, a
  refusal with a guess tacked on).
- **Grade only the final answer line,** with its line breaks kept. A grade
  that reads the whole reply counts the runner-up a careful answer
  mentions.
- **Write the eval set down as data, and check it against the world.**
  Every expected answer is in `evals/desk.jsonl`, and a test computes each
  one again from the desk, including that no "which has the most" question
  has a tie. A wrong case is worse than no case.
- **Read the failures before writing anything.** Five runs read by hand
  found both causes of 31 failures, and both were in the harness, not the
  model. Pass or fail came down to one search word: 10 of 10 runs that
  searched "times out" passed, and 0 of 30 that didn't. Stop reading when no
  new category turns up.
- **Ask to see the thinking.** Every reply had a thinking block, and the API
  returned each one empty until the harness asked for a summary. The
  summaries then explained the failures in the model's own words: "there's
  no issue title field". A summary is not a log, though: twice a run said it
  would open a ticket and didn't.
- **One change per arm, and say so when it isn't.** The fuzzy arm changed
  the matching and the description that describes it, because keeping a
  false description wasn't an option. The README says it's a bundle.
- **Keep the traces. They're the record, and the verdicts are a cache.**
  All 340 runs of two sweeps re-graded from their traces alone, and replayed
  exactly through today's harness, for nothing. Replay is a regression check
  that names the line that changed: one clause cut from one tool description
  made 170 runs diverge at `request.tools[2].description`.
- **Keep balanced cases even when they catch nothing.** The "none" and
  `cannot` cases haven't failed yet (71 and 30 runs). They're there for the
  harness that invents answers, and a smaller model may be that harness.

## Evidence

- [07 · Traces & evals](../../lessons/07-evals/README.md) `[strength: mechanism + cost + behavior: confirmed · n=5–20/arm (340+ runs) · 2 sessions · claude-haiku-5-5]`:
  a (noise, pass^k, A-vs-A), b (the eval set, saturated), c (re-grading and
  replay), d (reading the failures), and
  [stage 2](../../lessons/07-evals/README.md#stage-2-did-the-change-help)
  (same-sweep controls, the permutation test, tool descriptions, the new cases
  and the `cannot` grader).
- [04 · Tool design](../../lessons/04-tool-design/README.md) `[strength: mechanism + behavior: preliminary · n=3/batch · 1 session · claude-haiku-5-5]`:
  the batch that went 3 of 3, 0 of 3, then 3 of 3, and the schema bug only its
  trace showed.
- [06g · Untrusted input](../../lessons/06-control/README.md#g--untrusted-input) `[strength: mechanism + behavior: screened · n=5/attack (235 runs) · 1 session · claude-haiku-5-5]`:
  a grader fixed twice after reading the emails, and 235 runs re-graded from
  their traces.
- [07, stage 3](../../lessons/07-evals/README.md#stage-3-cases-that-can-move-a-way-out-tool-count-ablation) `[strength: cost + behavior: confirmed · n=5–20/arm (2,912 runs) · 2 sessions · claude-haiku-5-5]`:
  f (cases on 400 and 4,000 tickets, and which moved), g (a grader fixed after
  reading the declines, and a surprising gap checked with more runs), i (six
  parts taken out one at a time, `n = 5`/case across 36 cases).
- [08d · Local model ablation](../../lessons/08-providers/README.md#d--ablating-the-harness-on-a-local-model-gemma4e2b-4-cases--2-runs--5-arms--40-runs) `[strength: cost + behavior: preliminary · n=2/case across 4 cases (40 runs) · 1 session · gemma4:e2b]`:
  five of `07i`'s ablation arms rerun locally (seen in 4 of 8 vs. 0 of 8 without
  tool descriptions).
- [`q-057` · `sc-017` + `sc-019` disprove-vs-confirm verifier framing screen (`spain`)](../../scripts/sweeps/runs/q-057.reviewer-framing.md) `[strength: cost + behavior: screened · n=5/task (25 runs/arm, 75 runs) · 1 sweep on spain · gpt-5.4-mini]`:
  on 5 `envs/repo-ops/` coding tasks (`$0.7143`), `disprove-reviewer` caught
  `6/8` (`75.0%`) buggy initial drafts vs. `confirm-reviewer`'s `1/11` (`9.1%`),
  raising net pass rate to `19/25` (`76.0%`) vs. `15/25` (`60.0%`, `p = 0.3615`)
  and `writer-only` `16/25` (`64.0%`, `p = 0.5317`) with `0/17` regressions, at
  the tradeoff of `13/17` (`76.5%`) false alarms and `2.47×` cost (`$0.0143` vs.
  `$0.0058`/run).
- [`q-058` · `sc-018` cross-model & quorum reviewer screen (`spain`)](../../scripts/sweeps/runs/q-058.quorum-review.md) `[strength: cost + behavior: screened · n=5/task (25 runs/arm, 100 runs) · 1 sweep on spain · gpt-5.4-mini, claude-haiku-5-5]`:
  across 100 `envs/repo-ops/` runs (`$1.4820`), `quorum-unanimous` cut false
  alarms from `93.3%` (`14/15`, same-model `single-disprove`) to `28.6%`
  (`4/14`) at `90.9%` (`10/11`) bug recall and lower total cost (`$0.0145` vs.
  `$0.0155`/run), while single `cross-model-haiku` (`23/25`, `92.0%`, `$0.0120`)
  matched `quorum-any` (`23/25`, `$0.0173`) and beat `single-disprove` (`19/25`,
  `+16.0 pp p = 0.2382`).
- [`q-080` · `sc-018` cross-model & quorum reviewer `n = 10` confirmation (stitched `italy` + local top-up)](../../scripts/sweeps/runs/q-080.quorum-review-confirm.md) `[strength: cost + behavior: confirmed · n=10/task (50 runs/arm, 200 runs) · 1 stitched sweep (batches 1-7 italy + 8-10 top-up) · gpt-5.4-mini, claude-haiku-5-5]`:
  across `200` `envs/repo-ops/` runs (`$2.9278` matched spend; `gpt-5.4-mini`
  writer), `quorum-unanimous` (`45/50`, `90.0%`, `$0.0153`/run, `24.1s`) cut
  false alarms `-50.0 pp` vs. `single-disprove` (`16/34 = 47.1%` vs. `33/34 =
  97.1%`, `p = 0.0002`) with `15/16` (`94%`) bug recall and `0/34` regressions
  (`+14.0 pp` pass rate vs. `38/50`, `p = 0.1092`). Single `cross-model-haiku`
  tied `quorum-unanimous` at `45/50` (`90.0%`, `+14.0 pp p = 0.1130`) at lowest
  cost (`$0.0112`/run, `18/33 = 54.5%` false alarms, `1/33` regression, `24.9s`
  median / `36.4s` mean with one `627.8s` outlier), while `quorum-any` (`40/50`,
  `80.0%`, `$0.0168`/run, `32/36 = 88.9%` false alarms, `5/36` regressions)
  inverted its `q-058` `n = 5` rank (`23/25`).
- [`q-081` · `sc-017` + `sc-019` disprove-vs-confirm verifier framing `n = 10` confirmation (`spain`)](../../scripts/sweeps/runs/q-081.reviewer-framing-confirm.md) `[strength: cost + behavior: confirmed · n=10/task (50 runs/arm, 150 runs) · 1 fresh sweep on spain · gpt-5.4-mini]`:
  on 5 `envs/repo-ops/` coding tasks (`$1.3884`), `disprove-reviewer` caught
  `15/17` (`88.2%`) buggy drafts vs. `confirm-reviewer`'s `2/15` (`13.3%`),
  but `25/33` (`75.8%`) false alarms and `3/33` (`9.1%`) regressions erased
  all `3/17` bug fixes, leaving net pass rate at `33/50` (`66.0%`) vs.
  `writer-only` `33/50` (`0.0 pp p = 1.0000`, `2.29×` cost at `$0.0135` vs.
  `$0.0059`/run) and `confirm-reviewer` `36/50` (`-6.0 pp p = 0.6713`,
  `$0.0083`/run).
- [`q-082` · `sc-094` GEPA reflective prompt evolution vs. manual guide code `n = 10` confirmation (`france`)](../../scripts/sweeps/runs/q-082.gepa-vs-manual-confirm.md) `[strength: cost + behavior: confirmed · n=10/case (60 runs/arm, 180 runs) · 1 fresh sweep on france · claude-haiku-5-5]`:
  confirming `q-052` on 3 `dev` + 3 `held_out` `envs/desk/` cases (`$0.1655`),
  `baseline-prompt` (`55/60`, `$0.0008`/run, `4.7s`), `gepa-evolved` (`55/60`,
  `$0.0008`/run, `4.5s`), and `manual-guide-code` (`55/60`, `$0.0010`/run,
  `5.2s`) tied overall (`0.0 pp p = 1.0000`). Because `baseline-prompt` sat
  near ceiling (`5/6` scenarios at `10/10`) and passed `3/3` on GEPA's
  1-rollout dev check (`archive_size: 1`, `$0.0033` opt), `gepa-evolved`
  matched `baseline-prompt` cell-for-cell, producing a significant double
  crossover vs. `manual-guide-code`: `manual-guide-code` won `dev-01-timeouts`
  (`10/10` vs. `5/10`, `+50.0 pp p = 0.0255`) while `fuzzyMatchTicket`'s
  multi-word `queryTokens.some` OR-matching over-recalled on held-out
  `ho-01-invoicing-forms` (`5/10` vs. `10/10`, `-50.0 pp p = 0.0305`).

**Revisit when:** a judge from another model grades what code can't (08),
and the same sets run on a local model (08). All of the numbers above are
Haiku 5.5, with 5–20 runs an arm, on 40 tickets and, since stage 3, on 400
and 4,000.

*Updated after 07, stage 3:* three rules and a section added. Cases that
move come from traps and bookkeeping, not size, which closes the old
*revisit when* ("a bigger desk"): a bigger desk was tried, and it didn't
make cases move. Buy more runs before believing a surprising gap. The
ablation section is new, and the grader rule has a second example.

*Updated after 08:* running five of `07i`'s ablation arms on a local 4.6B
model (`gemma4:e2b`, 4 cases × 2 runs, [08d](../../lessons/08-providers/README.md#d--ablating-the-harness-on-a-local-model-gemma4e2b-4-cases--2-runs--5-arms--40-runs))
showed that "dead weight" is model-dependent: removing tool descriptions had
zero effect on Haiku 5.5 and dropped `gemma4:e2b` from 4/8 to 0/8 (it routed
filtering questions to `search_tickets`). Turning thinking off cut latency
4.3× (11.0s vs. 47.2s) with a mixed tradeoff (3/8 overall: `dunmore-questions`
0/2, `most-open-bugs` 1/2, and unexpectedly passing `status-12` 2/2 vs. 0/2
thinking-on). Re-run ablations
after every model swap; `n=2` catches large drops like 4/8 → 0/8, not small
gaps (`no-hints` and `no-system` at 2/8 each sit within noise). *Revisit when*
more runs per cell tighten the noise floor or a judge from another model
grades open-ended outputs.
