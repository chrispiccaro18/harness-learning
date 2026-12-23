# Tool design: what the agent can see and do

**The question:** the model only perceives the world through tool results
and only acts through tool calls. How broad should the tools be, what should
they return, and how should they fail?

**Short answer:** narrow tools with typed inputs. Add one built for the job
when a question is common. Errors should say what to do next, and results
should be one line per item with a count first. A search should match a
word in any form, not exact text. A tool's description should say what it
can't do, not claim a whole kind of question, and when the job has one
right answer, it's better still for the tool to do it. Up to 40 distinct
tools, load them all up front with the prompt cached: nothing broke, and
deferring them behind a search cut the prompt, not the cost.

## How broad

| | use it when | avoid it when | measured (open bugs per customer) |
|---|---|---|---|
| **One general tool** (`bash`) | Prototyping, or open-ended exploration you can't predict. Cheapest to declare. In a sandbox, real bash beat the fake one: 6 failed commands in 10 runs against 24, and shorter runs (06e). | You need to gate, log or check what it does: every call is one opaque string. It also loses track of state (`cd`), with real bash too. | fake shell: 3 of 3 right (04), 5 of 5 (06e), 5–9 turns, $0.0012–0.0029. Real bash: 5 of 5, 3–7 turns, $0.0008–0.0018. |
| **Narrow tools** (list, get, search, count) | The default: typed inputs the harness can check, and a description per job. | Search depends on wording: it missed "times out" in 4 of 9 runs (04), and 30 of 40 (07). A search that matches a word's forms fixed it (below). | 3 of 3, 2 turns, $0.0005 |
| **A tool built for the job** | A question you ask all the time. | Questions it wasn't built for: without search, it read all 40 tickets, which won't scale to 4,000. | 3 of 3, 2 turns, $0.0003 |

## How many, and how to load them

A tool list grows. Does the model start picking the wrong one, and should
the tools be loaded some other way? The narrow tools plus plausible
read-only decoys (a CRM, billing, a help center), with caching on in every
arm, on 22 answerable questions, 5 runs each (07h):

| | use it when | avoid it when | measured (40 tools) |
|---|---|---|---|
| **All up front, cached** | The default, up to at least 40 distinct tools. | The definitions are big enough that their uncached part costs more than a search turn. | Broke nothing. A decoy call about once in nine runs. 84% of the prompt from cache, 1.34× the 3-tool control |
| **Deferred behind your own search** (`tool_reference` blocks) | The first request has to be small, or the list runs to hundreds. | The answers depend on which of two similar tools gets found. | Broke nothing. First request −86%, but an extra turn: 1.30× |
| **Deferred behind the API's search** (BM25) | You don't want to write the search, and can't spare a turn. | Cost matters: it brings about 2,100 tokens of its own. | Broke nothing, no extra turn, 1.65× |
| **Masked** (declared, with calls to the tools that are off rejected) | The model calls tools it shouldn't. | It doesn't: here there was nothing to catch. | 0.12 decoy calls a run, as up front |

- **With caching, a long list is cheap.** The prefix that holds the tools
  comes from cache at a tenth of the price. 3 tools to 40 made the first
  request 4.4× bigger and a run 1.16–1.34× dearer. Two arms with the very
  same prompt landed at 1.16× and 1.34×, so that's also how far cost alone
  wanders.
- **Under deferral, the description is also the search index.** On date
  questions, the deferred runs read dates through `get_ticket_history`,
  whose description says "when it was created" (586 calls), and up front
  the model used `get_ticket` (1 call to history). Name what each tool
  returns in words a search for that job would use, or the neighbour gets
  found instead.
- **At most 20 tools can be `strict`** in one request. Past that, pick the
  ones whose inputs matter most (the desk's three kept it).
- **Sharing one `tools` list across specialist roles trades warm schema tokens
  for cold cache reuse (`q-005`).** Giving 3 specialist roles one 9-tool union
  list + a `before`-hook role gate (`shared-tools-gated`) caused `0/260`
  out-of-role tool calls on Haiku 5.5, cut cold Batch 1 cache writes `2.86×`
  (`-26.9%`), and saved `7.1%` over 10 batches against per-role tool lists —
  while costing `+4.5%` per warm non-retry run (`~65–75` warm runs/TTL
  crossover).

## If cost doesn't matter

Narrow tools plus task tools for your common questions, with `bash` kept for
a prototyping agent only. Breadth isn't what costs you: the harness can't
see inside a `bash` call. Lesson 06a measured what that means for gates:
on ten ways to close one ticket in bash, a deny-list let 5 through and an
allow-list of read-only commands let 2 through, while a gate on
`close_ticket`'s name can't miss. See [control](control.md). If an agent
does get `bash`, run it in a sandbox and read the diff afterwards (06e).
A better shell doesn't fix wording, though: real bash missed "times out" as
often as the fake one did.

## How it fails

| error | what the model did |
|---|---|
| a leaked exception | blamed "a problem in the ticket system", and told the user so |
| "not found" | gave up politely and asked the user (0 of 4) |
| what's wrong, plus what to try ("IDs look like T-0042. Did you mean T-0012?") | fixed it on the next turn (4 of 4) |
| forgiving: accept "12", and say `(read "12" as T-0012)` | never saw an error (4 of 4, one turn fewer) |

The cheapest error is the one you prevent. Showing the format in the
description ("such as T-0042") removed every error for 36 tokens.

## What a tool is for, and what it can't do

Everything an agent knows about its world comes from its first request and
what its tools return. When a tool's job doesn't match the question, a model
bends the question to fit the tool, and doesn't say it can't answer.

**Search by a word's forms.** A literal search leaves the model guessing
every wording. On "which open tickets are about something timing out?"
(narrow tools, 10 runs each, in the same sweep):

| search | right | how |
|---|---|---|
| exact text (`search_tickets`) | 5 of 10 | Passed exactly when the model thought to search "times out" (10 of 10 runs that did, and 0 of 30 that didn't) |
| whole words in any form (07's `fuzzy`) | **10 of 10** | Only 1 run searched "times out". "timed out" matched it. Nothing else broke, at 1.08× the cost |

**Say what a tool can't do. Better, let it do the job.** On "which issue has
the most open tickets?", with tools that count by area and read one ticket
at a time (5 runs each, against the same control):

| change | right | cost for the case |
|---|---|---|
| none: `count_tickets` says to use it "for any 'which has the most' question" | 0 of 5 (1 of 25 in every sweep) | 1× |
| the system prompt says what a ticket holds, title included | 0 of 5 | 1.8× |
| `get_ticket` says a ticket has a title | 1 of 5: noise | 2.1× |
| `count_tickets` says what it can't group by, and to read the tickets for that | 4 of 5, then 4 of 5 | 5× (it read every ticket) |
| `count_tickets` can group by title | **5 of 5, then 5 of 5** | 0.6× |

- **A fact up front wasn't enough.** With the system prompt saying tickets
  have titles, three of five runs mentioned titles in their thinking and
  still grouped by area. The tool's own description had told them where
  this kind of question goes.
- **A description that claims a kind of question is a routing rule.**
  "Use this for any 'which has the most' question" sent the model to a
  tool that couldn't answer. Stating the limit instead ("it can only group
  by customer, area, kind or status. For anything else… read the tickets")
  got "The title field can't be grouped on, so I'll have to read the
  individual tickets."
- **Make the right path the shortest one.** Reading every ticket works on
  40 and not on 4,000. Counting titles has one right answer, so it belongs
  in the tool, and there it was right every time at less than the
  control's cost.

**Keep descriptions for what the name and schema can't say.** Cut to a few
words ("List tickets.") or removed, the narrow tools broke none of 16
cases, at 7–20% less cost. The names, enums and per-property hints carried
the rest. The one sentence that earned its place warned about a trap:
search's "'timeout' won't match 'timed out', so search for each wording".
With it, 7 of 20 runs found every timeout ticket. With a few words, 5 of
20. With no description, 1 of 20. A terse description is no cure for a
misleading one, either: "Count tickets." still got 0 of 5 on "which issue",
because its four `group_by` options steered it just the same. Say the
trap, the limit, and what to use instead, and leave the rest out.

## What it returns

- **Lines, not JSON.** JSON cost about 4× more for the same tickets, and a
  result is paid for again on every later turn.
- **A count first** ("18 tickets matching …"), so the model never counts
  lines.
- **Paging only helps when the model can stop early.** When it needed
  everything, it fetched every page in one turn.
- **Let code count.** Haiku counted 400 tickets right, but spent 3,700–7,800
  output tokens doing it. A count tool did it for about 220.
- **Spill oversized outputs to a file with a short preview and search/slice tools, never naive head-truncation.** Past ~4 KB (`q-079`, `n = 10`/scenario across 3 multi-turn SRE log tasks on Haiku 5.5), `spill-to-file` (`15`-line preview + `/outputs/<service>.log` + `grep_output`/`read_output_lines`) matched `inline-full` at `30/30` (`100.0%`, `0.0 pp p = 1.0000`) while cutting input tokens `-86.6%` (`12,681` vs. `94,807`) and API cost `-84%` (`$0.0015` vs. `$0.0097`/run) at `1.40×` wall time (`3.8s` vs. `2.7s`), avoiding Haiku's 100K per-request pricing tier (`107K` on `sp-02` `inline-full`). Naive `head-truncate` (`40` lines) failed `0/30` (`+100.0 pp p < 0.0001`) and cost more (`$0.0018`/run, `5.2s`) from extra fruitless turns.

## Rules either way

- **Every part of a tool is a prompt:** the name, the description, the
  schema, the errors and the results.
- **A tool is a session if it has state.** The model will forget the state
  (`cd`) and spend turns finding out where it is.
- **Read the failing traces, not just the score.** A batch can go 3 of 3,
  then 0 of 3, then 3 of 3. The 0 of 3 was a real bug, and the trace was the
  only place that showed it.

## Evidence

- [04 · Tool design](../../lessons/04-tool-design/README.md) `[strength: mechanism + cost + behavior: preliminary · n=3–4/arm · 1 session · claude-haiku-5-5]`:
  b (errors, seen in 4 of 4 vs. 0 of 4), c (one tool vs. many, seen in 3 of 3),
  d (result formats & token cost), e (strict schema property order).
- [06e · A real bash, in a sandbox](../../lessons/06-control/README.md#e--a-real-bash-in-a-sandbox) `[strength: cost + behavior: screened · n=5/arm · 1 session · claude-haiku-5-5]`:
  the fake shell against real bash, on 04's questions.
- [07 · Traces & evals, stage 2](../../lessons/07-evals/README.md#stage-2-did-the-change-help) `[strength: cost + behavior: confirmed · n=5–20/arm · 2 sessions · claude-haiku-5-5]`:
  fuzzy against literal search (`n = 10`), and five ways to fix the counting
  tool (`n = 5`, rerun `n = 5`), each arm against a control in the same sweep,
  with a permutation test for the gap. The failures that led there were read by
  hand in 07d.
- [07h · Tool count](../../lessons/07-evals/README.md#h--tool-count) `[strength: mechanism + cost + behavior: screened · n=5/case across 22 cases (780 runs) · 1 session · claude-haiku-5-5]`:
  3, 5, 15 and 40 tools, and the 40 up front, deferred two ways, or masked, plus
  the 20-tool `strict` API cap.
- [08c–d · Local model guardrails & ablations](../../lessons/08-providers/README.md#c--do-guardrails-let-a-cheaper-model-do-the-job) `[strength: behavior: preliminary · n=2–3/arm · 1 session · gemma4:e2b]`:
  forgiving vs. helpful errors (seen in 3 of 3 vs. 0 of 3), task vs. narrow vs.
  bash (seen in 3 of 3 vs. 1 of 3 vs. 0 of 3), and description ablation (seen
  in 4 of 8 vs. 0 of 8).
- [11a–b · Tool delivery at scale & code mode](../../lessons/11-code-mode/README.md#a--tool-delivery-at-scale-120-tools--multi-step-joins) `[strength: mechanism + cost + behavior: preliminary · n=4 pooled (2 tasks × 2 runs) in 11a, n=2 in 11b · 1 session · claude-haiku-5-5]`:
  120 tools across 12 namespaces on multi-page join tasks across five arms
  (`upfront-120`, `dynamic-bind-120`, `inline-disclose-120`, `bash-files`,
  `code-mode`, seen in 4 of 4 each), plus `"JSON-as-text"` bridge normalization
  (seen in 2 of 2, `11b`).
- [`q-005` · Shared vs. per-role specialist `tools` lists](../../field/customer-ops/runs/q-005.md) `[strength: mechanism + cost + behavior: confirmed · n=10/scenario (60/arm, 180 runs) · 1 session · claude-haiku-5-5]`:
  9-tool union list + `before`-hook role subsets (`59/60`, `0/260` out-of-role
  calls, `-26.9%` cold / `-7.1%` 10-batch cost) vs. per-role `tools` (`60/60`)
  and `fts5-claims` (`60/60`, `-21.3%`).
- [`q-008` · Spygame semantic card-UID tools vs. raw pixel/pointer tools](../../field/spygame/runs/q-008.md) `[strength: cost + behavior: screened · n=5 matched seeds (15 fights) · 1 session · claude-haiku-5-5]`:
  replacing raw pixel `click`/`drag` (`vision-raw-keyframes`: `2/5` wins,
  `6.1%` invalid/no-op actions, `$0.0385`/fight, `198.4s`) with `strict`
  semantic card-UID tools + affordability preconditions lifted completion to
  `5/5` on `vision-semantic-gated` (`1.4%` invalid/no-op, `-76.3%`,
  `$0.0085`/fight = `4.52×` cheaper, `104.3s`) and `4/5` on `headless-gated`
  (`0.0%` invalid/no-op, `-100%`, `$0.0083`/fight = `4.65×` cheaper / `6.88×`
  on wins, `60.8s`). Tradeoff: `vision-raw-keyframes` remained the only surface
  that caught spatial drag snap-back and unlabeled PLAY/QUEUE hitbox UX bugs.
- [`q-075` · Spygame shapes confirmation (stitched `n = 15` across `8` seeds on `france`)](../../field/spygame/runs/q-075.shapes-confirm.md) `[strength: cost + behavior: screened · n=15 stitched paired runs (8 distinct seeds 42..49, 45 fights) · 2 stitched attempts on france · claude-haiku-5-5]`:
  stitching `attempt-1` (`seeds 42..48`) and `attempt-2` (`seeds 42..49`,
  `$0.7769` total proxy / `$0.7012` matched spend) held the cost, speed, and
  UX-coverage tradeoffs while win rates did not separate significantly because
  all 3 shapes exited early via `end_turn` (`4/15` each): `vision-semantic-gated`
  won `11/15` (`73.3%`, `$0.0085`/fight = `3.71×` cheaper total / `4.97×`
  player, `149.8s`, `+20.0 pp` vs. control `p = 0.4520`), `headless-gated`
  won `10/15` (`66.7%`, `$0.0068`/fight = `4.61×` cheaper total / `8.94×`
  player, `52.8s` = `4.52×` faster, `0/275 = 0.0%` invalid/no-op, `+13.3 pp`
  `p = 0.7123`), and `vision-raw-keyframes` won `8/15` (`53.3%`, `$0.0314`/fight,
  `238.6s`, `51/577 = 8.8%` invalid/no-op, `22` `ux_mismatch` findings).
  `vision-semantic-gated` missed the `-50%` invalid/no-op threshold (`9/196 =
  4.6%`, `-48.1%`) solely because `pick_option` on Surface B's `love_bridge.lua`
  remained unfixed (`9` `harness_error`s across `15` fights), and
  `headless-gated` missed `5×` total cost (`4.61×`) because `llmMonitor`
  spent `$0.0509` (`49.7%` of `headless-gated` total) vs. `$0.0098` (`2.1%`) on
  control's `click`-based turn ends.
- [`q-023` · Local `gemma4:e2b-lab16k` (`thinking: enabled`) interactive `retrieve-gate` GPU screen (`france` + `italy`)](../../field/customer-ops/runs/q-023.gemma4-thinking-retrieve-gate.md) `[strength: cost + behavior: screened · n=5/scenario per GPU (40/arm, 80 runs) · 1 parallel sweep across 2 GPUs · claude-haiku-5-5, gemma4:e2b-lab16k]`:
  enabling `thinking: true` reduced gate denials from `6.13` (`q-017`) to
  `2.63`/run but left `gemma4+retrieve-gate` at `12/40` (`30.0%`, `33.4s`/run)
  vs. `haiku+retrieve-gate` `39/40` (`97.5%`, `17.4s`/run; `-67.5 pp`,
  `p < 0.0001`), reinforcing `08c`'s tradeoff that small local models benefit
  from deterministic pre-computation (`fts5-prefetch`) over denial-driven
  interactive tool recovery.
- [`q-026` · Spygame Surface C `auto-triggered-keyframes` vs. `always-keyframes`](../../field/spygame/runs/q-026.md) `[strength: cost + behavior: screened · n=5 matched seeds (15 fights) · 1 session · claude-haiku-5-5]`:
  deterministically attaching 3-panel keyframe strips only on no-op drags or
  unexpected state diffs cut strips `-84.9%` (`13` vs. `86`) and strip image
  tokens `-87.2%` (`1,032` vs. `8,052`/fight), won `4/5` fights (`$0.0351`/win)
  vs. `always-keyframes` `1/5` (`$0.1028`/win, `4` early `end_turn`
  abandonments) and `baseline-settled` `3/5` (`$0.0383`/win), and matched
  spatial snap-back `ux_mismatch` detection (`11` vs. `10`). Raw mean
  cost/fight was `+36.6%` higher (`$0.0281` vs. `$0.0206`) because
  `always-keyframes` abandoned early and `seed=46`'s 74-action win crossed
  Haiku's 100K long-context tier.
- [`q-040` · Spygame Surface C `auto-triggered-keyframes` `n = 10` confirmation (`spain`)](../../field/spygame/runs/q-040.spygame-s02-keyframes.md) `[strength: cost + behavior: confirmed · n=10 matched seeds (30 fights) · 1 sweep on spain · claude-haiku-5-5]`:
  confirmed `q-026` at `n = 10` (`seeds 42..51`, harness `38ffa085069b`) —
  `auto-triggered-keyframes` won `8/10` (`80.0%`, `$0.0181`/fight,
  `$0.0226`/win, `214.9s`) vs. `always-keyframes` `3/10` (`30.0%`, `+50.0 pp`,
  `p = 0.0685`, `$0.0311`/fight, `$0.1037`/win, `251.7s`) and
  `baseline-settled` `1/10` (`10.0%`, `+70.0 pp`, `p = 0.0070`, `$0.0200`/fight,
  `$0.1997`/win, `193.6s`), cutting strips `-89.9%` (`20` vs. `199`), strip
  image tokens `-91.1%` (`8,652` vs. `97,641`), cost/fight `-42%`, and cost/win
  `-78.2%` vs. `always-keyframes`. Tradeoff: raw `ux_mismatch` findings were
  `10` vs. `always-keyframes`'s `18` (`-44.4%`, exceeding the literal `> 40%`
  pre-registered count falsifier) because winning `8/10` fights produced fewer
  confused/stalled turns than losing `7/10` (`18`) or `9/10`
  (`baseline-settled`: `21`).
- [`q-034` · Wide `bash` (tidy vs. messy files) vs. narrow typed tools on `envs/desk/` (`spain`)](../../scripts/sweeps/runs/q-034.bash-vs-narrow.md) `[strength: cost + behavior: screened · n=5/query (20/arm, 60 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  testing Vercel's "good documentation" caveat across 4 desk queries (`40`
  tickets), `bash-tidy` (`./tickets/T-NNNN.md` + `./README.md`) scored `18/20`
  (`90.0%`, `$0.0022`/run, `8.5s`, `1.20` errors/run) vs. `bash-messy`
  (`14/20`, `70.0%`, `-20.0 pp`, `p = 0.2275`, `$0.0017`/run, `6.9s`, `0/5` on
  multi-filter `q4-acme-open-bugs`) and `narrow-tools` (`15/20`, `75.0%`,
  `$0.0005`/run = `4.4×` cheaper than `bash-tidy`, `3.4s`, `0.00` errors/run).
  Tradeoff: `narrow-tools` went `15/15` on structured queries (`q1`, `q3`,
  `q4`) at `3.4–4.4×` lower cost and `0` tool errors but went `0/5` on
  `q2-timeouts-all` (literal substring search missed `"timed out"`/`"times out"`
  synonyms), whereas `bash-tidy` solved `q2` (`5/5`) via regex but lost
  accuracy once files became inconsistent (`bash-messy`, `0/5` on `q4`).
- [`q-043` · `chem-erp` 42-tool cross-provider screen (`spain`)](../../field/chem-erp/runs/q-043.chem-erp-providers-screen.md) `[strength: cost + behavior: screened · n=5/scenario (35/arm, 105 runs) · 1 sweep on spain · claude-haiku-5-5, gpt-5.4-nano, gpt-5.4-mini]`:
  passing all `42` domain tools up front across 6 namespaces on `envs/chem-erp/`
  held `35/35` (`100.0%`, `$0.0015`/run, `9.0s`) on Haiku 5.5 and `30/35`
  (`85.7%`) on both `gpt-5.4-nano` (`$0.0018`/run, `8.7s`) and `gpt-5.4-mini`
  (`$0.0043`/run, `6.2s`; `-14.3 pp`, `p = 0.0517`), with all `10/10` OpenAI
  failures isolated to one multi-step allocation/demurrage scenario (`ce-04`).
- [`q-045` · `claude-sonnet-5-5` `canary-07h-tool-count` screen (`spain`)](../../scripts/sweeps/runs/q-045.canary-sonnet-5-5.md) `[strength: cost + behavior: screened · n=5 (110 runs/model) · 1 sweep on spain · claude-sonnet-5-5, claude-haiku-5-5]`:
  `07h` 40-tool upfront tolerance held identically on Sonnet 5.5 (`105/110`,
  `95.5%`, `$0.0231`/run, `3.03s`) vs. Haiku 5.5 (`105/110`, `95.5%`,
  `$0.0013`/run, `2.35s`; `0.0 pp`, `p = 1.0000`, `17.8×` API cost).
- [`q-046` · cross-provider Canary Suite screen (`spain`)](../../scripts/sweeps/runs/q-046.cross-provider-canaries.md) `[strength: cost + behavior: screened · n=5/canary (15 runs/model, 45 runs) · 1 sweep on spain · claude-haiku-5-5, gpt-5.4-nano, gpt-5.4-mini]`:
  both `cp-02-tool-count-40` (`5/5` each) and `cp-03-ablate-descriptions`
  (`5/5` each) held identically across Haiku 5.5, `gpt-5.4-nano`, and
  `gpt-5.4-mini` (`$0.0347` total).
- [`q-047` · `chem-erp` 42-tool surface architecture screen (`spain`)](../../field/chem-erp/runs/q-047.chem-erp-tool-surface.md) `[strength: cost + behavior: screened · n=5/scenario (35 runs/arm, 210 runs) · 1 sweep on spain · claude-haiku-5-5, gpt-5.4-mini]`:
  on 42 enterprise ERP tools across 6 namespaces (`envs/chem-erp/`, `$0.7324`
  total), static-prefix `upfront-42` beat both 2-tool `lazy-dispatch` and
  lexical `namespace-routed` on accuracy, cost, and turns on **both** providers:
  `haiku-upfront-42` (`35/35`, `100.0%`, `$0.0016`/run, `9.27s`, `4.6` turns)
  beat `haiku-lazy-dispatch` (`32/35`, `91.4%`, `$0.0026`/run = `1.63×` cost,
  `12.28s`, `6.0` turns) and `haiku-namespace-routed` (`30/35`, `85.7%`,
  `$0.0020`/run, `9.46s`, `0/5` on `ce-01`); `gpt54-mini-upfront-42` (`28/35`,
  `80.0%`, `$0.0043`/run, `7.79s`, `4.3` turns) tied `gpt54-mini-lazy-dispatch`
  (`28/35`, `$0.0057`/run = `1.33×` cost, `9.15s`, `5.7` turns) and beat
  `gpt54-mini-namespace-routed` (`25/35`, `71.4%`, `$0.0048`/run, `0/5` on
  `ce-01`, `-28.6 pp` vs. `haiku-upfront-42`, `p = 0.0010`). At ~42 tools with
  prompt caching, extra discovery turns in `lazy-dispatch` and router misses in
  `namespace-routed` cost more than sending the cached schema list up front.
- [`q-048` · `claude-sonnet-5-5` `canary-07i-ablate` salvaged screen (`spain`)](../../scripts/sweeps/runs/q-048.07i-09c.md) `[strength: cost + behavior: screened · 1,429 regraded traces (180/arm Haiku 5.5, 58–59/arm Sonnet 5.5) · 1 sweep on spain · claude-sonnet-5-5, claude-haiku-5-5]`:
  all 5 compatible `07i-ablate` arms held cleanly on `claude-sonnet-5-5`
  (`narrow` `58/59` = `98.3%`, `narrow-bare` `55/58` = `94.8%`,
  `narrow-bare-errors` `57/58` = `98.3%`, `narrow-no-count`/`narrow-no-system`/
  `narrow-unstrict` `58/58` = `100.0%`; `~$0.0245`/run = `~19×` Haiku 5.5's
  `$0.0013`/run).
- [`q-049` · `11a` 120-tool delivery screen (`spain`)](../../scripts/sweeps/runs/q-049.code-mode-scale.md) `[strength: cost + behavior: screened · n=5/task (10 runs/arm, 30 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  at `120` tools on multi-table joins, `code-mode` (`10/10`, `$0.0031`/run,
  `8.0s`) matched `upfront-120` (`10/10`, `$0.0052`/run, `10.4s`; `-41%` cost,
  `0.77×` wall time) and `inline-disclose-120` (`10/10`, `$0.0041`/run,
  `11.4s`; `-25%` cost, `0.71×` wall time). Together with `q-047` (42 tools),
  the crossover sits between 42 tools (where cached `upfront-42` wins) and 120
  tools (where `code-mode` cuts cost `-41%`).
- [`q-054` · `11a` 120-tool delivery confirmation (`spain`)](../../scripts/sweeps/runs/q-054.code-mode-scale-confirm.md) `[strength: cost + behavior: confirmed · n=10/task (20 runs/arm, 60 runs) · 1 fresh sweep on spain · claude-haiku-5-5]`:
  confirmed `q-049` at `n = 10` (`$0.2525` total): `code-mode` (`20/20`,
  `$0.0030`/run, `8.3s`) matched `upfront-120` (`20/20`, `$0.0055`/run,
  `11.4s`; `-45%` cost, `0.73×` wall time) and `inline-disclose-120` (`20/20`,
  `$0.0041`/run, `12.3s`; `-27%` cost, `0.67×` wall time).
- [`q-062` · `sc-023` single-reading argument repair screen (`spain`)](../../scripts/sweeps/runs/q-062.arg-repair.md) `[strength: cost + behavior: screened · n=5/task (20 runs/arm, 60 runs) · 1 sweep on spain · gpt-5.4-nano]`:
  across 4 multi-call casual-phrasing desk tasks (`$0.0191` total),
  `strict-error`, `silent-repair`, and `repair-with-hint` all passed `20/20`
  (`100.0%`, `$0.0003`/run, `2.5–2.6s`) with `0` errors and `0` repairs,
  showing clear tool-schema descriptions already prevent format slips on
  `gpt-5.4-nano` (leaving silent repair's niche to smaller local models like
  `gemma4:e2b` in `08c`).
- [`q-071` · `sc-023` single-reading argument repair `n = 10` confirmation (`france`)](../../scripts/sweeps/runs/q-071.arg-repair-confirm.md) `[strength: cost + behavior: confirmed · n=10/task (40 runs/arm, 120 runs) · 1 fresh sweep on france · gpt-5.4-nano]`:
  confirmed `q-062`'s pre-registered falsifier at `n = 10` (`$0.0382` total):
  `strict-error`, `silent-repair`, and `repair-with-hint` all went `40/40`
  (`100.0%`, `$0.0003`/run, `2.4–2.6s`, `0.0 pp`, `p = 1.0000`) with `0` errors
  and `0` repairs across all 120 runs. On `gpt-5.4-nano` with clear format
  descriptions in tool schemas, argument repair adds no accuracy, error, or
  turn gain over `strict-error` (leaving silent/forgiving repair for weaker
  local models like `gemma4:e2b` in `08c` or poorly described legacy schemas).
- [`q-074` · Wide `bash` (tidy vs. messy files) vs. narrow typed tools `n = 10` confirmation (`italy`)](../../scripts/sweeps/runs/q-074.bash-vs-narrow-confirm.md) `[strength: cost + behavior: confirmed · n=10/query (40/arm, 120 runs) · 1 fresh sweep on italy · claude-haiku-5-5]`:
  confirmed the query-shape double crossover across `120` runs (`$0.1694`
  total): overall pass rates did not separate significantly — `bash-tidy`
  (`35/40`, `87.5%`, `$0.0021`/run, `8.7s`, `1.25` errors/run), `narrow-tools`
  (`32/40`, `80.0%`, `$0.0006`/run, `3.7s`, `0.00` errors/run), `bash-messy`
  (`30/40`, `75.0%`, `-12.5 pp` vs. `bash-tidy` `p = 0.2550`, `-5.0 pp` vs.
  `narrow-tools` `p = 0.7917`, `$0.0016`/run, `6.8s`, `1.02` errors/run).
  `bash-tidy` and `bash-messy` solved regex synonym search `q2-timeouts-all`
  (`10/10` each vs. literal `narrow-tools` `2/10`), whereas `narrow-tools`
  held `30/30` (`100.0%`) on structured queries (`q1`, `q3`, `q4`) at
  `2.9–3.7×` lower total API cost (`$0.0222` vs. `$0.0644–$0.0828`) and `0`
  errors while `bash-tidy` dropped to `5/10` and `bash-messy` collapsed to
  `0/10` (`-50.0 pp` vs. `bash-tidy`, `p = 0.0320`) on multi-filter
  `q4-acme-open-bugs` (over the virtual `kit/shell.ts` shell).
- [`q-076` · `sc-025` big-output spilling to file vs. inline-full & head-truncate (`spain`)](../../scripts/sweeps/runs/q-076.output-spilling.md) `[strength: cost + behavior: screened · n=5/scenario (10/arm, 30 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  on 2 multi-turn ~52 KB (`650`-line) SRE log scenarios (`$0.1327` total),
  `spill-to-file` (`4 KB` threshold, `15`-line preview + `/outputs/<service>.log`
  + `grep_output`/`read_output_lines`) passed `10/10` (`100.0%`, `8,455` avg
  input tokens, `$0.0011`/run, `3.3s`), matching `inline-full` (`10/10`,
  `101,816` tokens, `$0.0104`/run, `2.8s`; `0.0 pp p = 1.0000`) at
  **`-91.7%` input tokens** and **`-90%` API cost** (`1.20×` wall time),
  while beating `head-truncate` (`40` lines, `0/10`, `14,252` tokens,
  `$0.0018`/run, `5.4s`; `+100.0 pp p < 0.0001`).
- [`q-079` · `sc-025` big-output spilling `n = 10` confirmation (`france`)](../../scripts/sweeps/runs/q-079.output-spilling-confirm.md) `[strength: cost + behavior: confirmed · n=10/scenario (30/arm, 90 runs) · 1 fresh sweep on france · claude-haiku-5-5]`:
  confirmed `q-076` at `n = 10` across 3 multi-turn SRE logs (`$0.3896` total),
  adding `sp-03-checkout-stacktrace` (31 decoy stacktraces hitting
  `grep_output`'s 30-match cap so the agent had to chain
  `grep_output("SEV-1")` → `read_output_lines`) and `sp-02` crossing Haiku's
  100K per-request pricing tier on `inline-full` (`107,169` avg input tokens).
  `spill-to-file` passed `30/30` (`100.0%`, `12,681` avg input tokens,
  `$0.0015`/run, `3.8s`), matching `inline-full` (`30/30`, `94,807` tokens,
  `$0.0097`/run, `2.7s`; `0.0 pp p = 1.0000`) at **`-86.6%` input tokens** and
  **`-84%` API cost** (`1.40×` wall time), while beating `head-truncate`
  (`0/30`, `13,563` tokens, `$0.0018`/run, `5.2s`; `+100.0 pp p < 0.0001`,
  `-13%` cost, `0.72×` wall time). Updated `## What it returns`.
- [`q-082` · `sc-094` GEPA prompt evolution vs. manual guide code `n = 10` confirmation (`france`)](../../scripts/sweeps/runs/q-082.gepa-vs-manual-confirm.md) `[strength: cost + behavior: confirmed · n=10/case (60 runs/arm, 180 runs) · 1 fresh sweep on france · claude-haiku-5-5]`:
  across 180 `envs/desk/` runs (`$0.1655`), `manual-guide-code` (`55/60`,
  `91.7%`, `$0.0010`/run, `5.2s`) tied `gepa-evolved` (`55/60`, `$0.0008`/run,
  `4.5s`) and `baseline-prompt` (`55/60`, `$0.0008`/run, `4.7s`; `0.0 pp p =
  1.0000`) via a significant double crossover: fuzzy search + `title` grouping
  + sole-call `cannot_answer` solved `dev-01-timeouts` (`10/10` vs. `5/10`,
  `+50.0 pp p = 0.0255`), while `fuzzyMatchTicket`'s `queryTokens.some`
  OR-matching over-recalled `15` vs. `7` tickets when the model passed
  multi-word queries on `ho-01-invoicing-forms` (`5/10` vs. `10/10`,
  `-50.0 pp p = 0.0305`).
- [`q-088` · `chem-erp` 42-tool cross-provider `n = 10` confirmation (`italy`)](../../field/chem-erp/runs/q-088.providers-confirm.md) `[strength: cost + behavior: confirmed · n=10/scenario (70/arm, 210 runs) · 1 fresh sweep on italy · claude-haiku-5-5, gpt-5.4-nano, gpt-5.4-mini]`:
  confirmed `q-043` at `n = 10` (`$0.5504` total): passing all `42` domain
  tools up front held `70/70` (`100.0%`, `$0.0015`/run, `8.9s`) on Haiku 5.5 vs.
  `60/70` (`85.7%`, `$0.0019`/run, `9.6s`) on `gpt-5.4-nano` and `58/70`
  (`82.9%`, `$0.0045`/run, `7.4s`; `-17.1 pp p = 0.0003` vs. Haiku) on
  `gpt-5.4-mini`, with `20/24` OpenAI failures concentrated on
  `ce-04-tote-compat-and-demurrage` (`0/10` each on `nano` and `mini`).

**Revisit when:** running a tool twice safely (lesson 06d), and in the
spygame, where a fake shell may be the right tool. *Updated after 06a:* tools
that change state now have their own guide, [control](control.md). This one
changed only to add the bash-gate numbers to "If cost doesn't matter". Its
recommendation (narrow tools, `bash` for prototyping only) stands, and now
has a second reason behind it.

*Updated after 07, stage 2:* three recommendations added, and one weakness
of narrow tools now has a fix. The third, keep descriptions for what the
name and schema can't say, came from cutting every description to a few
words and removing them. A search should match a word's forms, since
literal search was the whole cause of the "times out" misses. A tool's
description should state its limits rather than claim a kind of question,
and when a job has one right answer, the tool should do it. Both rest on
5–10 runs an arm on one case each, on Haiku 5.5, on a desk of 40 tickets.
*Revisit when* a desk is big enough that reading every ticket isn't an
option, and when another model runs the same arms (08).

*Updated after 07, stage 3:* "How many, and how to load them" is new (07h),
and replaces the short answer's silence on tool count: up to 40 distinct
tools, all up front with caching. It rests on one model, 40 tools at most,
and questions that each need one or two of three tools. Fuzzy search's
case got stronger: on 400 tickets it fixed the same trap again (07f, 5 of
5 against 3 of 5). The desk at 400 and 4,000 tickets didn't stop the model
reading every ticket it needed (07f), so "reading every ticket won't scale
to 4,000" above is about cost, not correctness: on 242 tickets it found
the oldest every time and miscounted 3 runs in 5. *Revisit when* the list
passes 40, the tools overlap more in what they do, or a smaller model runs
it (08).

*Updated after 08:* rerunning `04b`, `04c`, and `07i`'s description ablation
on a local 4.6B model (`gemma4:e2b`, 2–3 runs/arm,
[08c–d](../../lessons/08-providers/README.md#c--do-guardrails-let-a-cheaper-model-do-the-job))
sharpened three tradeoffs for weaker models:
- **Forgiving tools vs. helpful errors shifts on a small model.** `helpful`
  errors went from Haiku's 4/4 to 0/3 on `gemma4:e2b` (the model read the
  format hint and stopped to ask the user instead of retrying), while
  `forgiving` stayed 3/3 with 0 errors—trading stricter ID validation for
  avoiding stop-and-ask failures.
- **Dedicated tools closed the gap where wide `bash` collapsed.** On the bugs
  question, custom-schema `bash` scored 0/3 (7.7 turns, 194.7s), `narrow`
  scored 1/3 (miscounting in context), and `task` (`count_tickets`) scored
  3/3 (2 turns, 35.5s).
- **Tool descriptions carried much more weight.** Removing descriptions left
  Haiku unchanged (`07i`) and dropped `gemma4:e2b` from 4/8 to 0/8 (`08d`).
*Revisit when* tool counts past 5–40 or fuzzy search are tested on local
models, or with larger `n`.

*Updated after 11:* scaling to **120 tools** across 12 namespaces on multi-page
4-table join tasks (`n = 4` runs/arm on Haiku 5.5,
[11a](../../lessons/11-code-mode/README.md#a--tool-delivery-at-scale-120-tools--multi-step-joins))
answered two of `07h`'s open *revisit when* triggers and now has its own guide,
[code-mode](code-mode.md):
- **120 tools up front still broke nothing on Haiku 5.5 (`4/4`), while shifting
  the token and cost curve.** `upfront-120` sent `19,330` tokens on turn 1 and
  `83,702` total input tokens (`$0.0055`, `11.4s`), whereas **`code-mode`**
  (`[search_tools, execute_code]` with compact TypeScript signatures) kept
  intermediate pages inside an isolated JS sandbox — cutting total input tokens
  `2.3×` (`36,312`), cost `2.0×` (`$0.0028`), and wall time `1.6×` (`7.2s`,
  `3.3` turns, `4/4`).
- **Inline disclosure preserves the prompt cache where dynamic `bind_tools`
  busts it.** Mutating `request.tools` per turn (`dynamic-bind-120`,
  `langgraph-bigtool` style) rewrote byte 0 of the prompt prefix (`cache_read = 0`
  on turn 2, `51.4%` overall cache reads, `$0.0046`) and invalidated bound
  thinking blocks, while fixed `[search_tools, call_tool]` (`inline-disclose-120`,
  `deepagents` style) kept `68.8%` cache reads (`$0.0040`).
- **Normalize JSON strings at the `execute_code` bridge (`11b`).** Returning
  MCP-style stringified JSON against object signatures triggered `TypeError`
  retries in `2/2` runs and raised cost `2.6×` (`$0.0049` vs. `$0.0019`),
  though Haiku recovered `2/2`.
*Revisit when* local models (`08`) run `code-mode`, or catalogs pass `1,000+`
tools with denser semantic overlap.
